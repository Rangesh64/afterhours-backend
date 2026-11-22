const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('./db');

const { JWT_SECRET } = require('./request-auth');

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
  const webhookSecret = process.env.MAIL_WEBHOOK_SECRET || 'afterhours_mail_bridge_2026';

  if (!webhookUrl) {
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

router.post('/login', async (req, res) => {
  if (!JWT_SECRET) return res.status(503).json({ error: 'Authentication is temporarily unavailable.' });
  const { email, password } = req.body;

  if (!email || !password) {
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

    const token = jwt.sign(
      {
        userId: user.id,
        email: user.email,
        companyName: user.company_name,
        tier: user.subscription_tier,
        role: user.role
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.cookie('token', token, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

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

router.post('/forgot-password', async (req, res) => {
  if (!JWT_SECRET) return res.status(503).json({ error: 'Authentication is temporarily unavailable.' });
  const { email } = req.body;

  if (!email) {
    return res.status(400).json({ error: 'Please enter your registered email address.' });
  }

  try {
    const cleanEmail = email.trim().toLowerCase();
    const userQuery = await db.query(
      'SELECT id, company_name, email FROM clients WHERE LOWER(email) = LOWER($1)',
      [cleanEmail]
    );

    if (userQuery.rows.length === 0) {
      return res.status(404).json({ error: 'No client account found with that email address.' });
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

    if (!emailSent) {
      return res.status(500).json({ error: 'Unable to send verification email. Please verify MAIL_WEBHOOK_URL in Render.' });
    }

    return res.status(200).json({
      success: true,
      message: `A 6-digit verification code has been sent to ${user.email}.`
    });
  } catch (error) {
    console.error('[FORGOT PASSWORD ERROR]', error);
    return res.status(500).json({ error: 'Failed to process password reset request.' });
  }
});

router.post('/reset-password', async (req, res) => {
  if (!JWT_SECRET) return res.status(503).json({ error: 'Authentication is temporarily unavailable.' });
  const { email, otp, newPassword } = req.body;

  if (!email || !otp || !newPassword) {
    return res.status(400).json({ error: 'Email, 6-digit code, and new password are required.' });
  }

  if (String(newPassword).trim().length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
  }

  try {
    const cleanEmail = email.trim().toLowerCase();
    const userQuery = await db.query(
      'SELECT id, company_name, email, subscription_tier, COALESCE(role, \'client\') AS role, otp_hash, otp_expires_at FROM clients WHERE LOWER(email) = LOWER($1)',
      [cleanEmail]
    );

    if (userQuery.rows.length === 0) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    const user = userQuery.rows[0];

    if (!user.otp_hash || !user.otp_expires_at) {
      return res.status(400).json({ error: 'No active verification code found. Please request a new code.' });
    }

    if (new Date() > new Date(user.otp_expires_at)) {
      return res.status(400).json({ error: 'Verification code has expired. Please request a new code.' });
    }

    const incomingOtpHash = hashOTP(otp);
    const bufA = Buffer.from(user.otp_hash, 'hex');
    const bufB = Buffer.from(incomingOtpHash, 'hex');

    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return res.status(401).json({ error: 'Invalid 6-digit verification code.' });
    }

    const hashedNewPassword = hashPassword(newPassword.trim());

    await db.query(
      'UPDATE clients SET password_hash = $1, otp_hash = NULL, otp_expires_at = NULL WHERE id = $2',
      [hashedNewPassword, user.id]
    );

    const token = jwt.sign(
      {
        userId: user.id,
        email: user.email,
        companyName: user.company_name,
        tier: user.subscription_tier,
        role: user.role
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.cookie('token', token, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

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

router.post('/logout', (req, res) => {
  res.clearCookie('token', {
    httpOnly: true,
    secure: true,
    sameSite: 'none'
  });
  return res.status(200).json({ message: 'Logged out successfully' });
});

router.sendTransactionalEmail = sendTransactionalEmail;

module.exports = router;

