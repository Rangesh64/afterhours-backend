const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('./db');
const { deductClientCredits } = require('./credits');

const { validateWebhookSignature } = require('razorpay/dist/utils/razorpay-utils');
const { fulfillCapturedOrder } = require('./payment');

router.post('/razorpay', async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  const signature = req.headers['x-razorpay-signature'];
  if (!secret || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature) ||
      !req.razorpayBody || !validateWebhookSignature(req.razorpayBody.toString('utf8'), signature, secret)) {
    return res.status(400).json({ error: 'Invalid payment notification.' });
  }
  if (req.body?.event !== 'payment.captured') return res.status(200).json({ status: 'ignored' });
  const outcome = await fulfillCapturedOrder(req.body?.payload?.payment?.entity);
  if (outcome === 'mismatch') return res.status(422).json({ status: 'unmatched_payment' });
  return res.status(200).json({ status: outcome });
});

function verifyVapiWebhook(req) {
  const secret = process.env.VAPI_WEBHOOK_SECRET;
  if (!secret) {
    return true;
  }

  const headerSecret =
    req.headers['x-vapi-secret'] ||
    (req.headers['authorization'] && req.headers['authorization'].startsWith('Bearer ')
      ? req.headers['authorization'].slice(7).trim()
      : null);

  if (headerSecret) {
    const secretBuf = Buffer.from(secret, 'utf8');
    const headerBuf = Buffer.from(String(headerSecret), 'utf8');
    if (secretBuf.length === headerBuf.length && crypto.timingSafeEqual(secretBuf, headerBuf)) {
      return true;
    }
  }

  const signature = req.headers['x-vapi-signature'];
  if (signature) {
    const rawBody = JSON.stringify(req.body);
    const expectedSig = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');

    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    const receivedBuf = Buffer.from(String(signature), 'utf8');
    if (expectedBuf.length === receivedBuf.length && crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
      return true;
    }
  }

  return false;
}

router.post('/vapi', async (req, res) => {
  try {
    if (!verifyVapiWebhook(req)) {
      console.warn('[VAPI WEBHOOK] Unauthorized webhook attempt blocked.');
      return res.status(401).json({ error: 'Unauthorized webhook signature or secret' });
    }

    const payload = req.body;
    const message = payload.message || payload;

    if (message.type === 'end-of-call-report' || message.status === 'ended') {
      const call = message.call || {};
      const customer = call.customer || {};

      let durationSeconds = 0;
      const raw = message.duration || message.durationSeconds || call.duration || payload.duration || payload.call_length || '0';

      if (typeof raw === 'string' && raw.includes(':')) {
        const parts = raw.split(':');
        durationSeconds = (parseInt(parts[0] || 0, 10) * 60) + parseInt(parts[1] || 0, 10);
      } else if (call.startedAt && call.endedAt) {
        const start = new Date(call.startedAt).getTime();
        const end = new Date(call.endedAt).getTime();
        if (!Number.isNaN(start) && !Number.isNaN(end)) {
          durationSeconds = (end - start) / 1000;
        }
      }

      if (!durationSeconds || Number.isNaN(durationSeconds)) {
        const num = parseFloat(raw) || 0;
        durationSeconds = (num > 0 && num < 20 && String(raw).includes('.')) ? num * 60 : num;
      }

      durationSeconds = Math.max(0, Math.round(Number(durationSeconds) || 0));

      const callerPhone = customer.number || message.customer?.number || 'Unknown Caller';
      const clientEmail = (
        call.assistant?.metadata?.clientEmail ||
        payload.clientEmail ||
        'rangeshmishra9@gmail.com'
      ).toLowerCase().trim();

      const outcome = message.analysis?.summary || 'Call Completed by Voice AI';
      const createdAt = new Date().toISOString();

      if (db.query) {
        await db.query(
          `INSERT INTO activity_logs (user_email, contact, channels, outcome, created_at)
           VALUES ($1, $2, 'Voice AI Inbound', $3, $4);`,
          [clientEmail, callerPhone, outcome, createdAt]
        );
      } else if (db.from) {
        await db.from('activity_logs').insert({
          user_email: clientEmail,
          contact: callerPhone,
          channels: 'Voice AI Inbound',
          outcome: outcome,
          created_at: createdAt
        });
      }

      const deductionResult = await deductClientCredits(clientEmail, 'VOICE_CALL', {
        durationSeconds: durationSeconds,
        phone: callerPhone
      });

      console.log(`[VAPI CALL PROCESSED] Duration: ${durationSeconds}s | Caller: ${callerPhone} | Deduction:`, deductionResult);
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error('[VAPI WEBHOOK ERROR]', err);
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;

