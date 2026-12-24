const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const db = require('./db');

const SESSION_SECONDS = 3600;
const cookieOptions = { httpOnly: true, secure: true, sameSite: 'none', path: '/' };

function enforceAttempts(operation, limit, minutes) {
  return async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    try {
      const key = crypto.createHash('sha256').update(operation + ':' + email).digest('hex');
      const result = await db.query(`
        INSERT INTO portal_attempts (bucket, attempts, expires_at)
        VALUES ($1, 1, NOW() + ($2 * interval '1 minute'))
        ON CONFLICT (bucket) DO UPDATE SET
          attempts = CASE WHEN portal_attempts.expires_at <= NOW() THEN 1 ELSE LEAST(portal_attempts.attempts + 1, $3::integer + 1) END,
          expires_at = CASE WHEN portal_attempts.expires_at <= NOW() THEN EXCLUDED.expires_at ELSE portal_attempts.expires_at END
        RETURNING attempts, expires_at
      `, [key, minutes, limit]);
      if (result.rows[0].attempts > limit) {
        const wait = Math.max(1, Math.ceil((new Date(result.rows[0].expires_at).getTime() - Date.now()) / 1000));
        res.set('Retry-After', String(wait));
        return res.status(429).json({ error: 'Too many attempts. Try again later.' });
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

async function issueSession(user, res, secret) {
  const id = crypto.randomUUID();
  const token = jwt.sign({ userId: user.id, email: user.email }, secret, {
    jwtid: id, expiresIn: SESSION_SECONDS, algorithm: 'HS256',
  });
  await db.query('INSERT INTO portal_sessions (id, client_id, expires_at) VALUES ($1, $2, $3)',
    [id, String(user.id), new Date(Date.now() + SESSION_SECONDS * 1000)]);
  res.cookie('token', token, { ...cookieOptions, maxAge: SESSION_SECONDS * 1000 });
  return token;
}

module.exports = { cookieOptions, enforceAttempts, issueSession };
