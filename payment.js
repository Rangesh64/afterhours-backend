const express = require('express');
const router = express.Router();
const Razorpay = require('razorpay');
const crypto = require('crypto');

function getRazorpayClient() {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!keyId || !keySecret) {
    throw new Error('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be configured in environment variables.');
  }

  return new Razorpay({
    key_id: keyId,
    key_secret: keySecret,
  });
}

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

    const razorpay = getRazorpayClient();
    const order = await razorpay.orders.create({
      amount: totalAmount,
      currency: 'INR',
      receipt: `receipt_${Date.now()}`,
    });

    return res.status(200).json(order);
  } catch (err) {
    console.error('[RAZORPAY CREATE ORDER ERROR]', err.message);
    return res.status(500).json({ error: 'Failed to create order securely' });
  }
});

router.post('/verify', async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, error: 'Missing payment verification parameters.' });
    }

    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret) {
      return res.status(500).json({ success: false, error: 'Payment secret is not configured on the server.' });
    }

    const body = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(body)
      .digest('hex');

    const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
    const receivedBuffer = Buffer.from(String(razorpay_signature), 'utf8');

    const isAuthentic =
      expectedBuffer.length === receivedBuffer.length &&
      crypto.timingSafeEqual(expectedBuffer, receivedBuffer);

    if (isAuthentic) {
      return res.status(200).json({ success: true, message: 'Payment verified mathematically.' });
    }

    return res.status(400).json({ success: false, error: 'Invalid payment signature.' });
  } catch (err) {
    console.error('[RAZORPAY VERIFY ERROR]', err.message);
    return res.status(500).json({ error: 'Payment verification failed' });
  }
});

module.exports = router;
