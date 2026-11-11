const express = require('express');
const router = express.Router();
const https = require('https');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { google } = require('googleapis');
const db = require('./db');
const authRouter = require('./auth');
const { deductClientCredits, hasActiveServiceAccess, MINIMUM_ACTIVE_THRESHOLD } = require('./credits');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_do_not_use_in_prod';

function extractSheetId(inputStr) {
  if (!inputStr) return '';
  const trimmed = String(inputStr).trim();
  const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (match && match[1]) {
    return match[1];
  }
  return trimmed;
}

async function verifyRequestUser(req) {
  let token = req.cookies?.token || null;

  if (!token && req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
    const bearer = req.headers.authorization.slice(7).trim();
    if (bearer && bearer !== 'undefined' && bearer !== 'null') {
      token = bearer;
    }
  }

  let decoded = null;
  if (token) {
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (e) {
      decoded = null;
    }
  }

  const candidateEmail = (
    decoded?.email ||
    req.headers['x-user-email'] ||
    req.query.email ||
    ''
  ).toLowerCase().trim();

  if (!candidateEmail) {
    return { email: '', role: 'client', isFounder: false, companyName: '' };
  }

  try {
    const res = await db.query(
      'SELECT id, email, company_name, subscription_tier, COALESCE(role, \'client\') AS role FROM clients WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [candidateEmail]
    );

    if (res.rows.length > 0) {
      const userRow = res.rows[0];
      const isFounderRole = String(userRow.role).toLowerCase() === 'founder';
      return {
        id: userRow.id,
        email: userRow.email.toLowerCase().trim(),
        companyName: userRow.company_name || 'AfterHours Partner',
        tier: userRow.subscription_tier,
        role: userRow.role,
        isFounder: isFounderRole
      };
    }
  } catch (err) {
    console.warn('[USER VERIFY WARNING]', err.message);
  }

  return { email: candidateEmail, role: 'client', isFounder: false, companyName: 'AfterHours Partner' };
}

function getSheetsClient() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT_KEY) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_KEY is not defined in environment variables');
  }

  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_KEY);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });

  return google.sheets({ version: 'v4', auth });
}

function fetchPublicSheetCSV(sheetId) {
  return new Promise((resolve) => {
    if (!sheetId) return resolve([]);

    const csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&_t=${Date.now()}`;

    const makeRequest = (url) => {
      https.get(url, {
        headers: {
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          'Expires': '0'
        }
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          makeRequest(res.headers.location);
          return;
        }

        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const rows = parseCSVText(data);
            resolve(rows);
          } catch (err) {
            resolve([]);
          }
        });
      }).on('error', () => resolve([]));
    };

    makeRequest(csvUrl);
  });
}

function parseCSVText(text) {
  if (!text || text.includes('<!DOCTYPE html>') || text.includes('<html')) return [];
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) =>
      line
        .split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/)
        .map((val) => val.replace(/^"|"$/g, '').trim())
    );
}

router.get('/status', async (req, res) => {
  try {
    const verifiedUser = await verifyRequestUser(req);
    const userEmail = verifiedUser.email;

    if (!userEmail) {
      return res.status(400).json({ error: 'Client email is required' });
    }

    const isAllowed = await hasActiveServiceAccess(userEmail);

    let currentBalance = 0;
    const result = await db.query(
      'SELECT credits_balance FROM subscriptions WHERE LOWER(user_email) = LOWER($1) LIMIT 1',
      [userEmail]
    );
    currentBalance = result.rows[0]?.credits_balance ?? 0;

    return res.json({
      client_email: userEmail,
      allowService: isAllowed,
      creditsBalance: currentBalance,
      minimumThreshold: MINIMUM_ACTIVE_THRESHOLD,
      status: isAllowed ? 'ACTIVE' : 'SUSPENDED_LOW_BALANCE'
    });
  } catch (err) {
    console.error('[STATUS CHECK ERROR]', err);
    return res.status(500).json({ error: err.message });
  }
});

router.get('/data', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  try {
    const verifiedUser = await verifyRequestUser(req);
    const userEmail = verifiedUser.email;

    if (!userEmail) {
      return res.status(401).json({ error: 'Unauthorized session' });
    }

    let subData = null;
    let logsData = [];
    let integData = [];
    let creditLogs = [];
    const sheetData = { voice: [], email: [], whatsapp: [] };

    try {
      const subRes = await db.query('SELECT * FROM subscriptions WHERE LOWER(user_email) = LOWER($1) LIMIT 1', [userEmail]);
      if (subRes.rows.length > 0) subData = subRes.rows[0];

      const logsRes = await db.query('SELECT * FROM activity_logs WHERE LOWER(user_email) = LOWER($1) ORDER BY created_at DESC LIMIT 10', [userEmail]);
      logsData = logsRes.rows;

      const integRes = await db.query('SELECT * FROM integrations WHERE LOWER(user_email) = LOWER($1)', [userEmail]);
      integData = integRes.rows;

      const transRes = await db.query('SELECT * FROM credit_transactions WHERE LOWER(user_email) = LOWER($1) ORDER BY created_at DESC LIMIT 20', [userEmail]);
      creditLogs = transRes.rows;
    } catch (pgErr) {
      console.warn('[DASHBOARD PG FETCH WARNING]', pgErr.message);
    }

    if (integData.length > 0) {
      let sheetsApi = null;
      if (process.env.GOOGLE_SERVICE_ACCOUNT_KEY) {
        try {
          sheetsApi = getSheetsClient();
        } catch (authErr) {
          console.warn('[GOOGLE AUTH WARNING]', authErr.message);
        }
      }

      for (const integ of integData) {
        if (integ.sheet_id && integ.status === 'ACTIVE') {
          const type = (integ.type || '').toLowerCase();
          let rows = [];

          try {
            rows = await fetchPublicSheetCSV(integ.sheet_id);
          } catch (csvErr) {
            rows = [];
          }

          if ((!rows || rows.length === 0) && sheetsApi) {
            try {
              const sheetRes = await sheetsApi.spreadsheets.values.get({
                spreadsheetId: integ.sheet_id,
                range: 'Sheet1',
              });
              rows = sheetRes.data.values || [];
            } catch (sheetErr) {
              console.warn(`[SHEET FETCH WARNING for ${integ.name}]:`, sheetErr.message);
              rows = [];
            }
          }

          sheetData[type] = rows;
        }
      }
    }

    const voiceRows = Array.isArray(sheetData.voice) && sheetData.voice.length > 1 ? sheetData.voice.slice(1) : [];
    const whatsappRows = Array.isArray(sheetData.whatsapp) && sheetData.whatsapp.length > 1 ? sheetData.whatsapp.slice(1) : [];
    const emailRows = Array.isArray(sheetData.email) && sheetData.email.length > 1 ? sheetData.email.slice(1) : [];

    const computedTotalLeads = logsData.length > 0 ? logsData.length : (voiceRows.length + whatsappRows.length);
    const computedActiveIntercepts = logsData.length > 0 ? logsData.length : voiceRows.length;
    const computedPipelineValue = computedTotalLeads * 250;

    let computedRecentIntercepts = logsData;
    if (computedRecentIntercepts.length === 0 && voiceRows.length > 0) {
      computedRecentIntercepts = voiceRows.slice(0, 10).map((row, idx) => ({
        id: `INT-${idx + 101}`,
        contact: row[0] || 'Unknown Contact',
        intercept_time: row[1] || 'Real-Time',
        channels: 'Voice AI + WhatsApp',
        outcome: row[2] ? 'RECOVERED' : 'RESOLVED',
        created_at: new Date().toISOString()
      }));
    }

    if (!subData) {
      if (verifiedUser.isFounder) {
        subData = {
          plan_name: 'Lifetime Founder Plan',
          billing_cycle: 'Lifetime Access',
          renewal_date: '2099-12-31',
          days_remaining: 9999,
          capacity: 'Unlimited Multi-Channel Routes',
          credits_balance: 50000,
        };
      } else {
        subData = {
          plan_name: 'Enterprise Plan',
          billing_cycle: 'Monthly Recurring',
          renewal_date: new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0],
          days_remaining: 30,
          capacity: 'Unlimited Multi-Channel Routes',
          credits_balance: 0,
        };
      }
    }

    return res.json({
      isFounder: verifiedUser.isFounder,
      role: verifiedUser.role,
      totalLeads: computedTotalLeads,
      activeIntercepts: computedActiveIntercepts,
      pipelineValue: computedPipelineValue,
      inquiriesIntercepted: voiceRows.length,
      whatsappDispatched: whatsappRows.length,
      emailDispatched: emailRows.length,
      creditsBalance: subData.credits_balance ?? 0,
      client: {
        companyName: verifiedUser.companyName,
        email: userEmail,
      },
      subscription: subData,
      recentIntercepts: computedRecentIntercepts,
      creditTransactions: creditLogs,
      sheets: sheetData,
      connectors: integData.length > 0 ? integData : [
        { name: 'Live Voice Listener Gateway', type: 'voice', status: 'ACTIVE' },
        { name: 'WhatsApp Business API', type: 'whatsapp', status: 'ACTIVE' },
        { name: 'Salesforce / HubSpot CRM', type: 'crm', status: 'SYNC ON' },
      ],
    });
  } catch (err) {
    console.error('[DASHBOARD DATA ERROR]', err);
    return res.status(500).json({ error: err.message });
  }
});

router.post('/admin/onboard', async (req, res) => {
  try {
    const verifiedUser = await verifyRequestUser(req);

    if (!verifiedUser.isFounder) {
      return res.status(403).json({ error: 'Forbidden: Founder authorization required.' });
    }

    const {
      clientEmail,
      companyName,
      planName,
      billingCycle,
      creditsBalance,
      daysRemaining,
      voiceSheet,
      whatsappSheet,
      emailSheet
    } = req.body;

    if (!clientEmail || !companyName) {
      return res.status(400).json({ error: 'Client Email and Business Name are required.' });
    }

    const cleanEmail = String(clientEmail).trim().toLowerCase();
    const cleanCompany = String(companyName).trim();
    const cleanPlan = String(planName || 'Growth Plan').trim();
    const cleanCycle = String(billingCycle || 'Monthly Recurring').trim();
    const initialCredits = Math.max(0, parseInt(creditsBalance, 10) || 5000);
    const cycleDays = Math.max(1, parseInt(daysRemaining, 10) || 30);

    const renewalDateObj = new Date();
    renewalDateObj.setDate(renewalDateObj.getDate() + cycleDays);
    const formattedRenewal = renewalDateObj.toISOString().split('T')[0];

    const voiceSheetId = extractSheetId(voiceSheet);
    const whatsappSheetId = extractSheetId(whatsappSheet);
    const emailSheetId = extractSheetId(emailSheet);

    const existingUser = await db.query(
      'SELECT id FROM clients WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [cleanEmail]
    );

    if (existingUser.rows.length > 0) {
      await db.query(
        'UPDATE clients SET company_name = $1, subscription_tier = $2 WHERE LOWER(email) = LOWER($3)',
        [cleanCompany, cleanPlan, cleanEmail]
      );
    } else {
      await db.query(
        `INSERT INTO clients (company_name, email, password_hash, subscription_tier, role)
         VALUES ($1, $2, NULL, $3, 'client')`,
        [cleanCompany, cleanEmail, cleanPlan]
      );
    }

    const existingSub = await db.query(
      'SELECT user_email FROM subscriptions WHERE LOWER(user_email) = LOWER($1) LIMIT 1',
      [cleanEmail]
    );

    if (existingSub.rows.length > 0) {
      await db.query(
        `UPDATE subscriptions
         SET plan_name = $1, billing_cycle = $2, renewal_date = $3, days_remaining = $4, capacity = 'Unlimited Multi-Channel Routes', credits_balance = $5
         WHERE LOWER(user_email) = LOWER($6)`,
        [cleanPlan, cleanCycle, formattedRenewal, cycleDays, initialCredits, cleanEmail]
      );
    } else {
      await db.query(
        `INSERT INTO subscriptions (user_email, plan_name, billing_cycle, renewal_date, days_remaining, capacity, credits_balance)
         VALUES ($1, $2, $3, $4, $5, 'Unlimited Multi-Channel Routes', $6)`,
        [cleanEmail, cleanPlan, cleanCycle, formattedRenewal, cycleDays, initialCredits]
      );
    }

    await db.query('DELETE FROM integrations WHERE LOWER(user_email) = LOWER($1)', [cleanEmail]);

    const sheetsToInsert = [
      { name: '24/7 AI Phone Receptionist', type: 'voice', sheetId: voiceSheetId },
      { name: 'WhatsApp & SMS Confirmation', type: 'whatsapp', sheetId: whatsappSheetId },
      { name: 'Automated Email Follow-Up', type: 'email', sheetId: emailSheetId }
    ];

    for (const item of sheetsToInsert) {
      if (item.sheetId) {
        await db.query(
          `INSERT INTO integrations (user_email, name, type, sheet_id, status)
           VALUES ($1, $2, $3, $4, 'ACTIVE')`,
          [cleanEmail, item.name, item.type, item.sheetId]
        );
      }
    }

    const otpCode = String(crypto.randomInt(100000, 999999));
    const otpHashed = crypto.createHmac('sha256', JWT_SECRET).update(otpCode).digest('hex');
    const otpExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    await db.query(
      'UPDATE clients SET otp_hash = $1, otp_expires_at = $2 WHERE LOWER(email) = LOWER($3)',
      [otpHashed, otpExpiresAt, cleanEmail]
    );

    const welcomeHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 32px; border: 1px solid #e2e8f0; border-radius: 14px; color: #0f172a;">
        <h2 style="margin: 0 0 12px 0; color: #0f172a;">Welcome to AfterHours AI, ${cleanCompany}!</h2>
        <p style="font-size: 15px; line-height: 1.6; color: #334155;">
          Your live Client Portal and 24/7 AI Receptionist account have been provisioned on the <strong>${cleanPlan}</strong> with <strong>${initialCredits.toLocaleString()} Credits</strong>.
        </p>
        <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 10px; padding: 20px; margin: 22px 0;">
          <p style="margin: 0 0 10px 0; font-size: 14px; color: #475569;"><strong>How to Set Your Password &amp; Log In:</strong></p>
          <ol style="margin: 0; padding-left: 18px; font-size: 14px; line-height: 1.7; color: #334155;">
            <li>Visit <a href="https://www.afterhoursautomation.in" style="color: #0284c7; font-weight: 600;">afterhoursautomation.in</a> and click <strong>Client Portal</strong>.</li>
            <li>Click <strong>Forgot / Set Password?</strong> at the bottom of the login window.</li>
            <li>Enter your email (<strong>${cleanEmail}</strong>) and use this 6-digit setup code (or request a fresh code anytime):</li>
          </ol>
          <div style="text-align: center; margin-top: 16px;">
            <span style="font-size: 26px; font-weight: 800; letter-spacing: 5px; color: #0284c7;">${otpCode}</span>
          </div>
        </div>
        <p style="font-size: 13px; color: #64748b;">
          This initial setup code is valid for 24 hours. Once you set your password, you will be logged straight into your live dashboard.
        </p>
      </div>
    `;

    let emailDispatched = false;
    if (typeof authRouter.sendTransactionalEmail === 'function') {
      emailDispatched = await authRouter.sendTransactionalEmail(
        cleanEmail,
        `Welcome to AfterHours AI — Set Up Your Client Portal (${cleanCompany})`,
        welcomeHtml
      );
    }

    return res.status(200).json({
      success: true,
      emailSent: emailDispatched,
      message: `Client ${cleanCompany} (${cleanEmail}) onboarded with ${initialCredits.toLocaleString()} credits${emailDispatched ? ' and welcome email sent!' : '.'}`
    });
  } catch (err) {
    console.error('[ADMIN ONBOARD ERROR]', err);
    return res.status(500).json({ error: err.message || 'Failed to onboard client.' });
  }
});

router.post('/calls/log', async (req, res) => {
  try {
    const {
      client_email,
      caller_phone,
      dispatched_via,
      outcome,
      durationSeconds,
      isDirectWhatsAppBooking,
      isAdvanceVerified
    } = req.body;

    if (!client_email || !caller_phone) {
      return res.status(400).json({ error: 'Missing client_email or caller_phone' });
    }

    const email = client_email.toLowerCase().trim();

    const hasAccess = await hasActiveServiceAccess(email);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        blocked: true,
        error: `Action blocked: Credit balance is below the ${MINIMUM_ACTIVE_THRESHOLD} minimum floor. Please recharge.`
      });
    }

    const channels = dispatched_via || 'Voice AI + WhatsApp';
    const statusOutcome = outcome || 'RECOVERED';
    const createdAt = new Date().toISOString();
    const duration = parseInt(durationSeconds, 10) || 0;
    const eventDescription = `Inbound Voice Call Intercepted (${duration}s) - Status: ${statusOutcome}`;

    const insertQuery = `
      INSERT INTO activity_logs (user_email, contact, channels, outcome, event_text, created_at)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *;
    `;
    const { rows } = await db.query(insertQuery, [email, caller_phone, channels, statusOutcome, eventDescription, createdAt]);
    const savedData = rows[0];

    const voiceDeduction = await deductClientCredits(email, 'VOICE_CALL', {
      durationSeconds: duration,
      phone: caller_phone
    });

    let whatsappDeduction = null;
    if (isDirectWhatsAppBooking) {
      whatsappDeduction = await deductClientCredits(email, 'WHATSAPP_FLOW', {
        phone: caller_phone
      });
    }

    let advanceDeduction = null;
    if (isAdvanceVerified) {
      advanceDeduction = await deductClientCredits(email, 'ADVANCE_CONFIRMATION', {
        phone: caller_phone
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Call log saved and credits processed successfully',
      data: savedData,
      deductions: {
        voice: voiceDeduction,
        whatsapp: whatsappDeduction,
        advance: advanceDeduction
      }
    });
  } catch (err) {
    console.error('[CALL LOG ERROR]', err);
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;
