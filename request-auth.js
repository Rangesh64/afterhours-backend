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
    decoded = jwt.verify(token, JWT_SECRET);
  } catch {
    return null;
  }

  if (!decoded.userId || !decoded.email) return null;

  const result = await db.query(
    "SELECT id, email, company_name, subscription_tier, COALESCE(role, 'client') AS role FROM clients WHERE id = $1 AND LOWER(email) = LOWER($2) LIMIT 1",
    [decoded.userId, decoded.email]
  );
  if (!result.rows.length) return null;

  const user = result.rows[0];
  return {
    id: user.id,
    email: user.email.toLowerCase().trim(),
    companyName: user.company_name || 'AfterHours Partner',
    tier: user.subscription_tier,
    role: user.role,
    isFounder: String(user.role).toLowerCase() === 'founder'
  };
}

module.exports = { verifyRequestUser, JWT_SECRET };
