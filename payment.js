const express = require('express');
const router = express.Router();
const Razorpay = require('razorpay');
const crypto = require('crypto');

const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_live_TnAGzb4Izo5NKS';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'dummy_secret_to_prevent_crashes';

const razorpay = new Razorpay({
  key_id: RAZORPAY_KEY_ID,
  key_secret: RAZORPAY_KEY_SECRET,
});

router.post('/create-order', async (req, res) => {
  try {
    const { sku } = req.body;
    let baseAmount = 0;

    switch (sku) {
      case 'topup_1k': baseAmount = 1000; break;
      case 'topup_2k5': baseAmount = 2500; break;
      case 'topup_5k': baseAmount = 5000; break;
      case 'sub_starter': baseAmount = 8000; break;
      case 'sub_growth': baseAmount = 16000; break;
      case 'sub_enterprise': baseAmount = 28000; break;
      default:
        return res.status(400).json({ error: 'Invalid package selected.' });
    }

    const fee = Math.round(baseAmount * 0.024);
    const totalAmount = (baseAmount + fee) * 100;

    const order = await razorpay.orders.create({
      amount: totalAmount,
      currency: 'INR',
      receipt: `receipt_${Date.now()}`,
    });

    return res.status(200).json({
      ...order,
      key_id: RAZORPAY_KEY_ID
    });
  } catch (err) {
    console.error('[RAZORPAY CREATE ORDER ERROR]', err);
    return res.status(500).json({ error: err.message || 'Failed to create order securely' });
  }
});

router.post('/verify', async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, error: 'Missing payment verification parameters.' });
    }

    const body = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expectedSignature = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(body)
      .digest('hex');

    if (expectedSignature === razorpay_signature) {
      return res.status(200).json({ success: true, message: 'Payment verified mathematically.' });
    }

    return res.status(400).json({ success: false, error: 'Invalid payment signature.' });
  } catch (err) {
    console.error('[RAZORPAY VERIFY ERROR]', err);
    return res.status(500).json({ error: 'Payment verification failed' });
  }
});

module.exports = router;
