const jwt = require('jsonwebtoken');
const db = require('./db');

const JWT_SECRET = process.env.JWT_SECRET;

async function verifyRequestUser(req, { bearerOnly = false } = {}) {
  const bearer = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7).trim()
    : null;
  const token = bearer || (bearerOnly ? null : req.cookies?.token);
  if (!token || !JWT_SECRET) return null;

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return null;
  }

  if (!decoded.userId || !decoded.email || !decoded.jti) return null;

  const result = await db.query(
    "SELECT id, email, company_name, subscription_tier, COALESCE(role, 'client') AS role FROM clients WHERE id = $1 AND LOWER(email) = LOWER($2) AND EXISTS (SELECT 1 FROM portal_sessions WHERE id = $3 AND client_id = $4 AND expires_at > NOW()) LIMIT 1",
    [decoded.userId, decoded.email, decoded.jti, String(decoded.userId)]
  );
  if (!result.rows.length) return null;

  const user = result.rows[0];
  return {
    id: user.id,
    sessionId: decoded.jti,
    email: user.email.toLowerCase().trim(),
    companyName: user.company_name || 'AfterHours Partner',
    tier: user.subscription_tier,
    role: user.role,
    isFounder: String(user.role).toLowerCase() === 'founder'
  };
}

module.exports = { verifyRequestUser, JWT_SECRET };
