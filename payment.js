const express = require('express');
const crypto = require('node:crypto');
const Razorpay = require('razorpay');
const { validatePaymentVerification } = require('razorpay/dist/utils/razorpay-utils');
const db = require('./db');
const { verifyRequestUser } = require('./request-auth');

const router = express.Router();
const products = new Map([
  ['topup_1k', { price: 1000, credits: 1000 }],
  ['topup_2k5', { price: 2500, credits: 2500 }],
  ['topup_5k', { price: 5000, credits: 5500 }],
  ['sub_starter', { price: 8000, credits: 5000, plan: 'Starter Mesh' }],
  ['sub_growth', { price: 16000, credits: 10000, plan: 'Growth Pro' }],
  ['sub_enterprise', { price: 28000, credits: 20000, plan: 'Enterprise Scale' }],
]);

function provider(req, res, next) {
  const id = process.env.RAZORPAY_KEY_ID;
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!id || !secret || (process.env.AFTERHOURS_STAGING === '1' && !id.startsWith('rzp_test_'))) {
    return res.status(503).json({ error: 'Payments are unavailable.' });
  }
  req.paymentKeys = { id, secret };
  next();
}

function amountFor(product) {
  return (product.price + Math.round(product.price * 0.024)) * 100;
}

function capturedForOrder(order, payment) {
  return payment?.status === 'captured' && payment.captured === true &&
    /^pay_[A-Za-z0-9]+$/.test(payment.id ?? '') && payment.order_id === order.order_id &&
    payment.amount === Number(order.amount) && payment.currency === order.currency;
}

router.use(async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  req.portalUser = await verifyRequestUser(req);
  if (!req.portalUser) return res.status(401).json({ error: 'Sign in to continue.' });
  next();
}, provider);

router.post('/create-order', async (req, res) => {
  const product = products.get(req.body?.sku);
  if (!product) return res.status(400).json({ error: 'Invalid package selected.' });
  if (!product.plan) {
    const subscription = await db.query('SELECT 1 FROM subscriptions WHERE LOWER(user_email) = LOWER($1)', [req.portalUser.email]);
    if (!subscription.rowCount) return res.status(409).json({ error: 'Start a subscription before topping up.' });
  }

  const amount = amountFor(product);
  const gateway = new Razorpay({ key_id: req.paymentKeys.id, key_secret: req.paymentKeys.secret });
  const created = await gateway.orders.create({
    amount, currency: 'INR', receipt: crypto.randomUUID(),
  });
  if (!/^order_[A-Za-z0-9]+$/.test(created.id ?? '') || created.amount !== amount || created.currency !== 'INR') {
    return res.status(502).json({ error: 'The payment provider did not confirm the expected order.' });
  }
  await db.query(
    'INSERT INTO portal_payment_orders (order_id, client_id, sku, amount, currency) VALUES ($1, $2, $3, $4, $5)',
    [created.id, String(req.portalUser.id), req.body.sku, amount, 'INR']
  );
  return res.status(200).json({ id: created.id, amount, currency: 'INR', key_id: req.paymentKeys.id });
});

router.post('/verify', async (req, res) => {
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body ?? {};
  if (typeof orderId !== 'string' || typeof paymentId !== 'string' || typeof signature !== 'string' ||
    !/^order_[A-Za-z0-9]+$/.test(orderId) || !/^pay_[A-Za-z0-9]+$/.test(paymentId) || !/^[a-f0-9]{64}$/.test(signature)) {
    return res.status(400).json({ error: 'Invalid payment details.' });
  }

  const { rows } = await db.query('SELECT * FROM portal_payment_orders WHERE order_id = $1 AND client_id = $2',
    [orderId, String(req.portalUser.id)]);
  const order = rows[0];
  if (!order) return res.status(404).json({ error: 'Payment order not found.' });
  if (!validatePaymentVerification({ order_id: order.order_id, payment_id: paymentId }, signature, req.paymentKeys.secret)) {
    return res.status(400).json({ error: 'Invalid payment signature.' });
  }

  const gateway = new Razorpay({ key_id: req.paymentKeys.id, key_secret: req.paymentKeys.secret });
  const payment = await gateway.payments.fetch(paymentId);
  if (payment.id !== paymentId || !capturedForOrder(order, payment)) {
    return res.status(409).json({ error: 'Payment has not been confirmed for this order.' });
  }
  const outcome = await fulfillCapturedOrder(payment);
  if (!['applied', 'already-applied'].includes(outcome)) {
    return res.status(409).json({ error: 'Payment fulfillment could not be confirmed.' });
  }
  return res.status(200).json({ success: true, message: 'Payment verified and credits recorded.' });
});

async function fulfillCapturedOrder(payment) {
  const cx = await db.connect();
  try {
    await cx.query('BEGIN');
    const { rows } = await cx.query('SELECT * FROM portal_payment_orders WHERE order_id = $1 FOR UPDATE',
      [payment?.order_id ?? '']);
    const order = rows[0];
    const product = order && products.get(order.sku);
    if (!order || !product || !capturedForOrder(order, payment)) {
      await cx.query('ROLLBACK');
      return 'mismatch';
    }
    if (order.fulfilled_at) {
      await cx.query('ROLLBACK');
      return order.payment_id === payment.id ? 'already-applied' : 'mismatch';
    }
    const { rows: clients } = await cx.query('SELECT email FROM clients WHERE id::text = $1', [order.client_id]);
    if (!clients[0]) {
      await cx.query('ROLLBACK');
      return 'mismatch';
    }
    const email = clients[0].email;
    await cx.query('UPDATE portal_payment_orders SET payment_id = $1, fulfilled_at = NOW() WHERE order_id = $2',
      [payment.id, order.order_id]);
    if (product.plan) {
      await cx.query(`
        INSERT INTO subscriptions
          (user_email, plan_name, billing_cycle, renewal_date, days_remaining, capacity, credits_balance)
        VALUES ($1, $2, 'Monthly Recurring', CURRENT_DATE + 30, 30, 'Unlimited Multi-Channel Routes', $3)
        ON CONFLICT (user_email) DO UPDATE SET
          plan_name = EXCLUDED.plan_name, billing_cycle = EXCLUDED.billing_cycle,
          renewal_date = EXCLUDED.renewal_date, days_remaining = EXCLUDED.days_remaining,
          credits_balance = COALESCE(subscriptions.credits_balance, 0) + EXCLUDED.credits_balance
      `, [email, product.plan, product.credits]);
    } else {
      const result = await cx.query(
        'UPDATE subscriptions SET credits_balance = COALESCE(credits_balance, 0) + $1 WHERE LOWER(user_email) = LOWER($2)',
        [product.credits, email]
      );
      if (result.rowCount !== 1) {
        await cx.query('ROLLBACK');
        return 'mismatch';
      }
    }
    await cx.query('COMMIT');
    return 'applied';
  } catch (err) {
    await cx.query('ROLLBACK');
    throw err;
  } finally {
    cx.release();
  }
}

module.exports = router;
module.exports.fulfillCapturedOrder = fulfillCapturedOrder;
