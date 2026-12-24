const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('./db');

const { JWT_SECRET, verifyRequestUser } = require('./request-auth');
const { cookieOptions, enforceAttempts, issueSession } = require('./portal-security');

function hashPassword(plainPassword) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(String(plainPassword), salt, 64).toString('hex');
  return `scrypt$${salt}$${derivedKey}`;
}

function verifyPassword(plainPassword, storedHash) {
  if (!storedHash) return false;

  if (storedHash.startsWith('scrypt$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return false;
    const salt = parts[1];
    const originalHash = parts[2];
    const derivedKey = crypto.scryptSync(String(plainPassword), salt, 64).toString('hex');
    const bufA = Buffer.from(originalHash, 'hex');
    const bufB = Buffer.from(derivedKey, 'hex');
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
  }

  return plainPassword === storedHash;
}

function hashOTP(otpCode) {
  return crypto.createHmac('sha256', JWT_SECRET).update(String(otpCode).trim()).digest('hex');
}

async function sendTransactionalEmail(toEmail, subject, htmlBody) {
  const webhookUrl = process.env.MAIL_WEBHOOK_URL;
  const webhookSecret = process.env.MAIL_WEBHOOK_SECRET;

  if (!webhookUrl || !webhookSecret) {
    console.warn('[EMAIL BRIDGE] MAIL_WEBHOOK_URL is not configured in environment variables.');
    return false;
  }

  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: webhookSecret,
      to: toEmail,
      subject: subject,
      html: htmlBody
    })
  });

  const result = await response.json().catch(() => ({}));
  return Boolean(result && result.success);
}

router.post('/login', enforceAttempts('login', 10, 15), async (req, res) => {
  if (!JWT_SECRET) return res.status(503).json({ error: 'Authentication is temporarily unavailable.' });
  const { email, password } = req.body;

  if (typeof password !== 'string' || !password || password.length > 128) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  try {
    const cleanEmail = email.trim().toLowerCase();
    const userQuery = await db.query(
      'SELECT id, company_name, email, password_hash, subscription_tier, COALESCE(role, \'client\') AS role FROM clients WHERE LOWER(email) = LOWER($1)',
      [cleanEmail]
    );

    if (userQuery.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const user = userQuery.rows[0];

    if (!user.password_hash) {
      return res.status(403).json({
        error: 'Your account password has not been set yet. Click "Forgot / Set Password?" below to get a 6-digit code and set your password.'
      });
    }

    const isValid = verifyPassword(password, user.password_hash);
    if (!isValid) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    if (!user.password_hash.startsWith('scrypt$')) {
      const upgradedHash = hashPassword(password);
      await db.query('UPDATE clients SET password_hash = $1 WHERE id = $2', [upgradedHash, user.id]);
    }

    const token = await issueSession(user, res, JWT_SECRET);

    return res.status(200).json({
      message: 'Authentication successful',
      token: token,
      user: {
        id: user.id,
        companyName: user.company_name,
        email: user.email,
        tier: user.subscription_tier,
        role: user.role
      }
    });
  } catch (error) {
    console.error('Login error:', error);
    return res.status(500).json({ error: 'Internal server error during authentication.' });
  }
});

router.post('/forgot-password', enforceAttempts('forgot-password', 3, 30), async (req, res) => {
  if (!JWT_SECRET) return res.status(503).json({ error: 'Authentication is temporarily unavailable.' });
  const { email } = req.body;

  if (!email) {
    return res.status(400).json({ error: 'Please enter your registered email address.' });
  }

  const resetResponse = { success: true, message: 'If the address is registered, a verification code will be sent.' };
  try {
    const cleanEmail = email.trim().toLowerCase();
    const userQuery = await db.query(
      'SELECT id, company_name, email FROM clients WHERE LOWER(email) = LOWER($1)',
      [cleanEmail]
    );

    if (userQuery.rows.length === 0) {
      return res.status(200).json(resetResponse);
    }

    const user = userQuery.rows[0];
    const otpCode = String(crypto.randomInt(100000, 999999));
    const otpHashed = hashOTP(otpCode);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    await db.query(
      'UPDATE clients SET otp_hash = $1, otp_expires_at = $2 WHERE id = $3',
      [otpHashed, expiresAt, user.id]
    );

    const htmlBody = `
      <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 28px; border: 1px solid #e2e8f0; border-radius: 12px; color: #0f172a;">
        <h2 style="margin: 0 0 12px 0; color: #0f172a;">AfterHours AI Verification Code</h2>
        <p style="font-size: 15px; line-height: 1.6; color: #334155;">
          Hello ${user.company_name || 'Partner'},<br><br>
          Use the 6-digit verification code below to set or reset your AfterHours AI client portal password. This code is valid for 10 minutes:
        </p>
        <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 10px; padding: 18px; text-align: center; margin: 22px 0;">
          <span style="font-size: 28px; font-weight: 800; letter-spacing: 6px; color: #0284c7;">${otpCode}</span>
        </div>
        <p style="font-size: 13px; color: #64748b; margin-top: 20px;">
          If you did not request this code, you can safely ignore this email.
        </p>
      </div>
    `;

    const emailSent = await sendTransactionalEmail(
      user.email,
      `${otpCode} is your AfterHours AI verification code`,
      htmlBody
    );

    if (!emailSent) console.warn('[EMAIL BRIDGE] Verification delivery was not accepted.');
    return res.status(200).json(resetResponse);
  } catch (error) {
    console.error('[FORGOT PASSWORD ERROR]', error);
    return res.status(200).json(resetResponse);
  }
});

router.post('/reset-password', enforceAttempts('reset-password', 5, 15), async (req, res) => {
  if (!JWT_SECRET) return res.status(503).json({ error: 'Authentication is temporarily unavailable.' });
  const { email, otp, newPassword } = req.body;

  if (typeof otp !== 'string' || !/^[0-9]{6}$/.test(otp) || typeof newPassword !== 'string') {
    return res.status(400).json({ error: 'Email, 6-digit code, and new password are required.' });
  }

  if (newPassword.trim().length < 12 || newPassword.length > 128) {
    return res.status(400).json({ error: 'Password must be 12 to 128 characters long.' });
  }

  try {
    const cleanEmail = email.trim().toLowerCase();
    const userQuery = await db.query(
      'SELECT id, company_name, email, subscription_tier, COALESCE(role, \'client\') AS role, otp_hash, otp_expires_at FROM clients WHERE LOWER(email) = LOWER($1)',
      [cleanEmail]
    );

    if (userQuery.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid or expired verification code.' });
    }

    const user = userQuery.rows[0];

    if (!user.otp_hash || !user.otp_expires_at) {
      return res.status(401).json({ error: 'Invalid or expired verification code.' });
    }

    if (new Date() > new Date(user.otp_expires_at)) {
      return res.status(401).json({ error: 'Invalid or expired verification code.' });
    }

    const incomingOtpHash = hashOTP(otp);
    const bufA = Buffer.from(user.otp_hash, 'hex');
    const bufB = Buffer.from(incomingOtpHash, 'hex');

    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return res.status(401).json({ error: 'Invalid or expired verification code.' });
    }

    const hashedNewPassword = hashPassword(newPassword.trim());

    const updated = await db.query(
      `WITH changed AS (
         UPDATE clients SET password_hash = $1, otp_hash = NULL, otp_expires_at = NULL
         WHERE id = $2 AND otp_hash = $3 AND otp_expires_at > NOW() RETURNING id
       ), revoked AS (
         DELETE FROM portal_sessions WHERE client_id IN (SELECT id::text FROM changed)
       ) SELECT id FROM changed`,
      [hashedNewPassword, user.id, incomingOtpHash]
    );
    if (!updated.rows.length) return res.status(401).json({ error: 'Invalid or expired verification code.' });

    const token = await issueSession(user, res, JWT_SECRET);

    return res.status(200).json({
      success: true,
      message: 'Password updated successfully.',
      token: token,
      user: {
        id: user.id,
        companyName: user.company_name,
        email: user.email,
        tier: user.subscription_tier,
        role: user.role
      }
    });
  } catch (error) {
    console.error('[RESET PASSWORD ERROR]', error);
    return res.status(500).json({ error: 'Failed to reset password.' });
  }
});

router.post('/logout', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const user = await verifyRequestUser(req);
  if (user) await db.query('DELETE FROM portal_sessions WHERE id = $1', [user.sessionId]);
  res.clearCookie('token', cookieOptions);
  return res.status(200).json({ message: 'Logged out successfully' });
});

router.sendTransactionalEmail = sendTransactionalEmail;

module.exports = router;

