const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
require('dotenv').config();

const db = require('./db');
const authRoutes = require('./auth');
const dashboardRoutes = require('./dashboard');
const webhookRoutes = require('./webhooks');
const paymentRoutes = require('./payment');
const { deductClientCredits } = require('./credits');
const { verifyRequestUser } = require('./request-auth');

const app = express();
const PORT = process.env.PORT || 5000;

const allowedOrigins = new Set([
  'https://www.afterhoursautomation.in',
  'https://afterhoursautomation.in',
  process.env.FRONTEND_ORIGIN
].filter(Boolean));

app.use(cors({
  origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)),
  credentials: true
}));
app.use(['/api/auth', '/api/payment'], (req, res, next) => {
  const origin = req.get('Origin');
  if (origin && !allowedOrigins.has(origin)) return res.status(403).json({ error: 'Origin not allowed.' });
  next();
});
app.use(express.json({
  limit: '100kb',
  verify: (req, _res, bytes) => {
    if (req.originalUrl.split('?')[0].replace(/\/$/, '') === '/api/webhooks/razorpay') {
      req.razorpayBody = Buffer.from(bytes);
    }
  },
}));
app.use(cookieParser());

app.use('/api/auth', authRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/payment', paymentRoutes);

app.post('/api/credits/deduct', async (req, res) => {
  const { userEmail, actionType, meta } = req.body;

  const verifiedUser = await verifyRequestUser(req, { bearerOnly: true });
  if (!verifiedUser) return res.status(401).json({ error: 'Unauthorized session' });

  if (!userEmail || !actionType) {
    return res.status(400).json({
      success: false,
      message: 'userEmail and actionType are required'
    });
  }

  if (String(userEmail).trim().toLowerCase() !== verifiedUser.email) {
    return res.status(403).json({ error: 'Forbidden client account' });
  }

  const result = await deductClientCredits(userEmail, actionType, meta);

  if (!result.success) {
    return res.status(400).json(result);
  }

  return res.status(200).json(result);
});

app.get('/api/health', (req, res) => {
  res.status(200).json({ status: 'OK', message: 'AfterHours Backend Engine Online 🚀' });
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status === 400 || err.status === 413 ? err.status : 500;
  console.error('[API ERROR]', req.method, req.path, err.name);
  return res.status(status).set('Cache-Control', 'no-store').json({ error: 'Request could not be completed.' });
});

if (require.main === module) app.listen(PORT, () => {
  console.log(`Server running smoothly on port ${PORT}`);
});


module.exports = app;
