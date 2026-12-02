require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const { DatabaseSync } = require('node:sqlite');
const mysql = require('mysql2/promise');
const rateLimit = require('express-rate-limit');
const { body, validationResult } = require('express-validator');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const { createAiBusinessData } = require('./aiBusinessData');
const { answerLocalQuestion } = require('./aiLocalAssistant');
const { isSupportedBarcode, lookupBarcode } = require('./barcodeCatalog');
const { getMysqlSslOptions } = require('./mysqlSsl');
const { ensureTenantSchema } = require('./tenantSchema');
const { addDefaultCategories } = require('./shopCategories');
const { createEmailSender, hasEmailDelivery } = require('./emailDelivery');
const { authenticateLogin } = require('./loginAuthentication');
const { buildSampleSales } = require('./demoSales');
const {
  LANGUAGE_CODES: VOICE_LANGUAGES,
  extractVoiceInventory,
  isValidDate,
  matchCatalogItems,
  validateConfirmationItems,
} = require('./voiceInventory');
const {
  PASSWORD_RESET_TOKEN_TTL_MS,
  createPasswordResetToken,
  hashPasswordResetToken,
} = require('./passwordReset');

// ---------- Database ----------
const MYSQL_URL = process.env.MYSQL_URL;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'smartbiz.db');
const useMysql = Boolean(MYSQL_URL);
const passwordResetSecret = process.env.PASSWORD_RESET_SECRET || process.env.JWT_SECRET;
const smtpHost = process.env.SMTP_HOST;
const smtpPort = Number(process.env.SMTP_PORT || 587);
const smtpUser = process.env.SMTP_USER;
const smtpPass = process.env.SMTP_PASS;
const smtpFrom = process.env.SMTP_FROM || smtpUser;
const resendApiKey = process.env.RESEND_API_KEY;
const emailFrom = resendApiKey ? process.env.EMAIL_FROM : smtpFrom;
const mailTransport = smtpHost && smtpPort && smtpUser && smtpPass && smtpFrom
  ? nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: process.env.SMTP_SECURE === 'true' || (smtpPort === 465 && process.env.SMTP_SECURE !== 'false'),
    auth: { user: smtpUser, pass: smtpPass },
  })
  : null;
const mailDeliveryConfigured = hasEmailDelivery({ resendApiKey, from: emailFrom, mailTransport });
const sendEmail = createEmailSender({ resendApiKey, from: emailFrom, mailTransport });
let db = null;
let mysqlPool = null;

if (useMysql) {
  let connectionUrl;
  try {
    connectionUrl = new URL(MYSQL_URL);
  } catch {
    throw new Error('MYSQL_URL must be a valid connection URL.');
  }
  if (!['mysql:', 'mysql2:'].includes(connectionUrl.protocol)) {
    throw new Error('MYSQL_URL must use the mysql:// scheme.');
  }
  if (!connectionUrl.hostname || !connectionUrl.username || !connectionUrl.password || !connectionUrl.pathname.slice(1)) {
    throw new Error('MYSQL_URL must include the database host, username, password, and database name.');
  }
  mysqlPool = mysql.createPool({
    host: connectionUrl.hostname,
    port: Number(connectionUrl.port || 3306),
    user: decodeURIComponent(connectionUrl.username),
    password: decodeURIComponent(connectionUrl.password),
    database: decodeURIComponent(connectionUrl.pathname.replace(/^\//, '')),
    ssl: getMysqlSslOptions(),
    waitForConnections: true,
    connectionLimit: 10,
    charset: 'utf8mb4',
    dateStrings: true,
    decimalNumbers: true,
  });
} else {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('MYSQL_URL must be configured in production; refusing to start with local SQLite.');
  }
  db = new DatabaseSync(DB_PATH);
  db.exec(fs.readFileSync(path.join(__dirname, 'schema.sqlite.sql'), 'utf8'));
}

// Rewrites mysql2 conveniences for the active database:
//  - array params inside IN (?) are expanded to IN (?,?...)
//  - bulk "VALUES ?" with rows of arrays becomes VALUES (...),(...)
//  - values are normalized for SQLite
const expandPlaceholders = (sql, params) => {
  let out = '';
  let rest = sql;
  const flat = [];
  for (const p of params) {
    const idx = rest.indexOf('?');
    if (idx === -1) break;
    if (Array.isArray(p)) {
      if (rest.slice(Math.max(0, idx - 4), idx).toUpperCase().endsWith('IN (') && rest[idx + 1] === ')') {
        out += rest.slice(0, idx) + (p.length ? p.map(() => '?').join(',') : 'NULL');
        flat.push(...p);
      } else { // bulk rows: "VALUES ?"
        const width = p[0] ? p[0].length : 1;
        out += rest.slice(0, idx) + p.map(() => `(${Array(width).fill('?').join(',')})`).join(',');
        for (const row of p) flat.push(...row);
      }
    } else {
      out += rest.slice(0, idx) + '?';
      flat.push(p);
    }
    rest = rest.slice(idx + 1);
  }
  return [out + rest, flat.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v instanceof Date) return fmtTs(v);
    return v;
  })];
};

const runQuery = (sql, params = []) => {
  const [finalSql, flat] = expandPlaceholders(sql, params);
  if (useMysql) {
    const mysqlSql = finalSql.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/gi, 'INSERT IGNORE INTO');
    return mysqlPool.query(mysqlSql, flat).catch((err) => {
      err.sqlMessage = err.sqlMessage || err.message;
      throw err;
    });
  }
  try {
    const stmt = db.prepare(finalSql);
    if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(finalSql)) return [stmt.all(...flat), undefined];
    const info = stmt.run(...flat);
    return [{ insertId: Number(info.lastInsertRowid), affectedRows: Number(info.changes) }, undefined];
  } catch (err) {
    const code = err.errcode;
    if (code === 2067 || code === 1555) err.code = 'ER_DUP_ENTRY'; // UNIQUE constraint
    else if (code === 787) { // FOREIGN KEY constraint
      err.code = /^\s*DELETE\b/i.test(finalSql) ? 'ER_ROW_IS_REFERENCED_2' : 'ER_NO_REFERENCED_ROW_2';
    }
    err.sqlMessage = err.message;
    throw err;
  }
};

const pool = {
  query: async (sql, params) => runQuery(sql, params || []),
  getConnection: async () => {
    if (useMysql) {
      const connection = await mysqlPool.getConnection();
      return {
        query: async (sql, params) => {
          const [finalSql, flat] = expandPlaceholders(sql, params || []);
          return connection.query(
            finalSql.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/gi, 'INSERT IGNORE INTO'),
            flat
          );
        },
        beginTransaction: () => connection.beginTransaction(),
        beginImmediateTransaction: () => connection.beginTransaction(),
        commit: () => connection.commit(),
        rollback: () => connection.rollback(),
        release: () => connection.release(),
      };
    }
    let inTx = false;
    return {
      query: async (sql, params) => runQuery(sql, params || []),
      beginTransaction: async () => { db.exec('BEGIN'); inTx = true; },
      beginImmediateTransaction: async () => { db.exec('BEGIN IMMEDIATE'); inTx = true; },
      commit: async () => { db.exec('COMMIT'); inTx = false; },
      rollback: async () => { if (inTx) db.exec('ROLLBACK'); inTx = false; },
      release: async () => {},
    };
  },
  end: async () => { if (mysqlPool) await mysqlPool.end(); },
};

const TODAY_SQL = useMysql ? 'CURDATE()' : "date('now','localtime')";
const NEXT_30_DAYS_SQL = useMysql ? 'DATE_ADD(CURDATE(), INTERVAL 30 DAY)' : "date('now','localtime','+30 days')";
const SIX_MONTHS_AGO_SQL = useMysql
  ? "DATE_FORMAT(DATE_SUB(CURDATE(), INTERVAL 6 MONTH), '%Y-%m-01')"
  : "date('now','localtime','start of month','-6 months')";
const MONTH_FORMAT_SQL = (column) => (useMysql
  ? `DATE_FORMAT(${column}, '%Y-%m')`
  : `strftime('%Y-%m', ${column})`);
const DAYS_LEFT_SQL = (column) => (useMysql
  ? `DATEDIFF(${column}, CURDATE())`
  : `CAST(julianday(${column}) - julianday(${TODAY_SQL}) AS INTEGER)`);

async function initializeDatabase() {
  if (useMysql) {
    const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    for (const statement of schema.split(';').map((part) => part.trim()).filter(Boolean)) {
      await mysqlPool.query(statement);
    }
  }

}
// ---------- Helpers ----------
const logAction = async (userId, action, entity, entityId, details, ip, shopId = null) => {
  try {
    await pool.query(
      'INSERT INTO audit_logs (shop_id, user_id, action, entity, entity_id, details, ip_address) VALUES (?,?,?,?,?,?,?)',
      [shopId, userId, action, entity, entityId || null, details ? JSON.stringify(details) : null, ip || null]
    );
  } catch (err) {
    console.error('Audit log failed:', err.message); // never break the request
  }
};

const signToken = (user) =>
  jwt.sign({ id: user.id, shopId: user.shop_id }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '8h',
  });

// ---------- Middleware ----------
const validate = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ message: errors.array()[0].msg });
  }
  next();
};

const authenticate = async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ message: 'Please log in to continue.' });
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const [rows] = await pool.query(
      `SELECT u.id, u.name, u.email, u.is_active, sm.shop_id, sm.role,
         s.shop_code, s.shop_name
       FROM users u
       JOIN shop_members sm ON sm.user_id = u.id AND sm.status = 'ACTIVE'
       JOIN shops s ON s.id = sm.shop_id
       WHERE u.id = ? AND (? IS NULL OR sm.shop_id = ?)
       ORDER BY sm.created_at, sm.id LIMIT 1`,
      [payload.id, payload.shopId || null, payload.shopId || null]
    );
    const user = rows[0];
    if (!user || !user.is_active) return res.status(401).json({ message: 'Account not found or disabled.' });
    req.user = user;
    next();
  } catch (err) {
    res.status(401).json({ message: 'Session expired. Please log in again.' });
  }
};

// Usage: authorize('ADMIN', 'MANAGER')
const authorize = (...roles) => (req, res, next) =>
  roles.includes(req.user.role)
    ? next()
    : res.status(403).json({ message: 'You do not have permission to do this.' });

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many login attempts. Please try again in 15 minutes.' },
});

const signupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many account creation attempts. Please try again later.' },
});

const changePasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many password change attempts. Please try again later.' },
});

const aiChatLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => `user:${req.user.id}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.status(429).json({
    message: 'AI chat request limit reached. Please wait a few minutes and try again.',
  }),
});

const voiceInventoryLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => `user:${req.user.id}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Voice extraction limit reached. Please wait a few minutes and try again.' },
});

const passwordResetRequestIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many password reset requests. Please try again later.' },
});
const passwordResetRequestEmailLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  keyGenerator: (req) => `email:${createHash('sha256').update(String(req.body.email || '').trim().toLowerCase()).digest('hex')}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many password reset requests for this email. Please try again later.' },
});
const passwordResetVerifyIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many password reset attempts. Please try again later.' },
});
// ---------- App ----------
const app = express();
app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// Allow the deployed client and localhost ports while developing.
const allowedOrigins = new Set([
  'https://smartbiz-management-system.netlify.app',
  'https://smartbiz-lake.vercel.app',
  ...(process.env.CLIENT_ORIGIN || '').split(',').map((origin) => origin.trim()).filter(Boolean),
]);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    try {
      const hostname = new URL(origin).hostname;
      if (hostname === 'localhost' || hostname === '127.0.0.1') return callback(null, true);
    } catch (_) {
      return callback(null, false);
    }
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

app.use(express.json({ limit: '1mb' }));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

app.get('/api/health', (req, res) => res.json({ status: 'ok', aiAssistant: 'local' }));

// ---------- Auth routes ----------
app.post(
  '/api/auth/login',
  loginLimiter,
  body('email').trim().toLowerCase().isEmail().withMessage('Please enter a valid email.'),
  body('password').notEmpty().withMessage('Password is required.'),
  validate,
  async (req, res, next) => {
    try {
      const { email, password } = req.body;
      const result = await authenticateLogin({
        query: (sql, params) => pool.query(sql, params),
        comparePassword: bcrypt.compare,
        email,
        password,
      });
      if (result.type === 'invalid-credentials') {
        return res.status(401).json({ message: 'Invalid email or password.' });
      }
      if (result.type === 'no-active-shop') {
        return res.status(403).json({
          message: 'Your password is correct, but this account has no active shop access. Contact the shop administrator.',
        });
      }
      const { user } = result;
      await logAction(user.id, 'LOGIN', 'user', user.id, null, req.ip, user.shop_id);
      res.json({
        token: signToken(user),
        user: {
          id: user.id, name: user.name, email: user.email, role: user.role,
          shop_id: user.shop_id, shop_code: user.shop_code, shop_name: user.shop_name,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

app.post(
  '/api/auth/forgot-password',
  passwordResetRequestIpLimiter,
  passwordResetRequestEmailLimiter,
  body('email').trim().toLowerCase().isEmail().isLength({ max: 150 }).withMessage('Please enter a valid email address.'),
  validate,
  async (req, res, next) => {
    if (!mailDeliveryConfigured || !passwordResetSecret) {
      return res.status(503).json({
        message: 'Password reset email is not configured. Please contact the administrator.',
      });
    }

    try {
      const email = req.body.email.trim().toLowerCase();
      const [users] = await pool.query(
        'SELECT id FROM users WHERE email = ? AND is_active = 1',
        [email]
      );
      if (!users[0]) {
        return res.status(202).json({
          message: 'If an active account uses that email, a reset link may arrive shortly. Check your inbox and spam folder.',
        });
      }

      const userId = users[0].id;
      const { token, hash } = createPasswordResetToken(passwordResetSecret);
      const expiresAt = Date.now() + PASSWORD_RESET_TOKEN_TTL_MS;
      const conn = await pool.getConnection();
      try {
        await conn.beginImmediateTransaction();
        await conn.query('DELETE FROM password_reset_tokens WHERE user_id = ?', [userId]);
        await conn.query('DELETE FROM password_reset_codes WHERE user_id = ?', [userId]);
        await conn.query(
          'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (?,?,?)',
          [userId, hash, expiresAt]
        );
        await conn.commit();
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        await conn.release();
      }

      const clientUrl = process.env.CLIENT_URL
        || process.env.CLIENT_ORIGIN?.split(',')[0].trim()
        || (process.env.NODE_ENV === 'production'
          ? 'https://smartbiz-lake.vercel.app'
          : 'http://localhost:5173');
      const resetUrl = new URL('/reset-password', clientUrl);
      resetUrl.hash = new URLSearchParams({ token }).toString();

      try {
        await sendEmail({
          to: email,
          subject: 'Reset your SmartBiz password',
          text: `Use this link to reset your SmartBiz password. It expires in 10 minutes and can only be used once: ${resetUrl}\n\nIf you did not request this, you can ignore this email.`,
          html: `<p>Use the link below to reset your SmartBiz password. It expires in 10 minutes and can only be used once.</p><p><a href="${resetUrl}">Reset your password</a></p><p>If you did not request this, you can ignore this email.</p>`,
        });
      } catch (err) {
        console.error('Password reset email delivery failed:', err.message);
        try {
          await pool.query('DELETE FROM password_reset_tokens WHERE user_id = ? AND token_hash = ?', [userId, hash]);
        } catch (cleanupError) {
          console.error('Failed to remove undelivered password reset token:', cleanupError.message);
        }
        return res.status(202).json({
          message: 'If an active account uses that email, a reset link may arrive shortly. Check your inbox and spam folder.',
        });
      }

      return res.status(202).json({
        message: 'If an active account uses that email, a reset link may arrive shortly. Check your inbox and spam folder.',
      });
    } catch (err) {
      return next(err);
    }
  }
);

app.post(
  '/api/auth/reset-password',
  passwordResetVerifyIpLimiter,
  body('token').isString().matches(/^[A-Za-z0-9_-]{43}$/).withMessage('Open the reset link from your email.'),
  body('password')
    .isStrongPassword({ minLength: 8, minLowercase: 1, minUppercase: 1, minNumbers: 1, minSymbols: 1 })
    .withMessage('Password must be 8+ characters with uppercase, lowercase, number and symbol.'),
  validate,
  async (req, res, next) => {
    if (!passwordResetSecret) {
      return res.status(503).json({
        message: 'Password reset is not configured. Please contact the administrator.',
      });
    }

    let conn;
    let inTransaction = false;
    try {
      const tokenHash = hashPasswordResetToken(req.body.token, passwordResetSecret);
      conn = await pool.getConnection();
      await conn.beginImmediateTransaction();
      inTransaction = true;
      const [rows] = await conn.query(
        `SELECT t.user_id, t.expires_at, u.is_active
         FROM password_reset_tokens t JOIN users u ON u.id = t.user_id
         WHERE t.token_hash = ?${useMysql ? ' FOR UPDATE' : ''}`,
        [tokenHash]
      );
      const reset = rows[0];
      if (!reset || !reset.is_active || Number(reset.expires_at) <= Date.now()) {
        if (reset) {
          await conn.query('DELETE FROM password_reset_tokens WHERE user_id = ?', [reset.user_id]);
        }
        await conn.commit();
        inTransaction = false;
        return res.status(400).json({ message: 'This reset link is invalid or expired. Request a new reset link.' });
      }

      const resetUserId = reset.user_id;
      const passwordHash = await bcrypt.hash(req.body.password, 10);
      await conn.query(
        'UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND is_active = 1',
        [passwordHash, resetUserId]
      );
      await conn.query('DELETE FROM password_reset_tokens WHERE user_id = ?', [resetUserId]);
      await conn.query('DELETE FROM password_reset_codes WHERE user_id = ?', [resetUserId]);
      await conn.commit();
      inTransaction = false;

      const [[membership]] = await pool.query(
        "SELECT shop_id FROM shop_members WHERE user_id = ? AND status = 'ACTIVE' ORDER BY created_at, id LIMIT 1",
        [resetUserId]
      );
      await logAction(resetUserId, 'PASSWORD_RESET', 'user', resetUserId, null, req.ip, membership?.shop_id);
      return res.json({ message: 'Password updated. You can now sign in with your new password.' });
    } catch (err) {
      if (inTransaction) await conn.rollback();
      return next(err);
    } finally {
      if (conn) await conn.release();
    }
  }
);

app.post(
  '/api/auth/signup',
  signupLimiter,
  body('name').trim().notEmpty().isLength({ max: 100 }).withMessage('Name is required and must be 100 characters or fewer.'),
  body('email').trim().toLowerCase().isEmail().isLength({ max: 150 }).withMessage('Please enter a valid email address (maximum 150 characters).'),
  body('phone').trim().matches(/^[+0-9() .-]{7,20}$/).withMessage('Enter a valid phone number.'),
  body('password')
    .isStrongPassword({ minLength: 8, minLowercase: 1, minUppercase: 1, minNumbers: 1, minSymbols: 1 })
    .withMessage('Password must be 8+ characters with uppercase, lowercase, number and symbol.'),
  body('shopName').trim().notEmpty().isLength({ max: 150 }).withMessage('Shop name is required and must be 150 characters or fewer.'),
  body('shopType').isIn(['Grocery', 'Kirana', 'Supermarket', 'Medical', 'Clothing', 'Electronics', 'Other'])
    .withMessage('Choose a valid shop type.'),
  body('address').trim().notEmpty().isLength({ max: 255 }).withMessage('Enter the shop address (maximum 255 characters).'),
  body('country').trim().notEmpty().isLength({ max: 100 }).withMessage('Country is required.'),
  body('state').trim().notEmpty().isLength({ max: 100 }).withMessage('State is required.'),
  body('city').trim().notEmpty().isLength({ max: 100 }).withMessage('City is required.'),
  body('area').trim().notEmpty().isLength({ max: 100 }).withMessage('Area or locality is required.'),
  body('pincode').trim().notEmpty().isLength({ max: 20 }).withMessage('PIN code is required.'),
  body('latitude').optional().isFloat({ min: -90, max: 90 }).withMessage('Latitude must be between -90 and 90.'),
  body('longitude').optional().isFloat({ min: -180, max: 180 }).withMessage('Longitude must be between -180 and 180.'),
  validate,
  async (req, res, next) => {
    let conn;
    let inTransaction = false;
    try {
      const {
        name, email, phone, password, shopName, shopType, address,
        country, state, city, area, pincode, latitude, longitude,
      } = req.body;
      conn = await pool.getConnection();
      const passwordHash = await bcrypt.hash(password, 10);
      await conn.beginImmediateTransaction();
      inTransaction = true;

      const [[roleRow]] = await conn.query("SELECT id FROM roles WHERE name = 'ADMIN'");
      const [existing] = await conn.query('SELECT id FROM users WHERE email = ?', [email]);
      if (existing.length) {
        throw Object.assign(new Error('This email is already registered.'), { status: 409 });
      }

      const [result] = await conn.query(
        'INSERT INTO users (name, email, phone, password_hash, role_id, is_active) VALUES (?,?,?,?,?,1)',
        [name, email, phone, passwordHash, roleRow.id]
      );
      const shopId = randomUUID();
      let shopCode;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = `SBZ-${randomBytes(3).toString('hex').toUpperCase()}`;
        const [matches] = await conn.query('SELECT id FROM shops WHERE shop_code = ?', [candidate]);
        if (!matches.length) {
          shopCode = candidate;
          break;
        }
      }
      if (!shopCode) throw httpError(503, 'Could not generate a unique shop code. Please try again.');
      await conn.query(
        `INSERT INTO shops
          (id, shop_code, shop_name, shop_type, address, country, state, city, area, pincode, latitude, longitude, owner_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [shopId, shopCode, shopName, shopType, address, country, state, city, area, pincode,
          latitude === undefined ? null : Number(latitude), longitude === undefined ? null : Number(longitude), result.insertId]
      );
      await addDefaultCategories(conn.query, shopId, shopType);
      await conn.query(
        'INSERT INTO shop_members (user_id, shop_id, role, status) VALUES (?,?,?,?)',
        [result.insertId, shopId, 'ADMIN', 'ACTIVE']
      );
      await conn.commit();
      inTransaction = false;

      const user = {
        id: result.insertId, name, email, phone, role: 'ADMIN',
        shop_id: shopId, shop_code: shopCode, shop_name: shopName,
      };
      await logAction(user.id, 'REGISTER', 'shop', null, { shop_code: shopCode }, req.ip, shopId);
      res.status(201).json({ token: signToken(user), user });
    } catch (err) {
      if (inTransaction) await conn.rollback();
      if (err.code === 'ER_DUP_ENTRY' && !err.status) {
        err.status = 409;
        err.message = 'This email is already registered.';
      }
      next(err);
    } finally {
      if (conn) await conn.release();
    }
  }
);

app.post(
  '/api/auth/invitations',
  authenticate,
  authorize('ADMIN'),
  body('email').trim().toLowerCase().isEmail().isLength({ max: 150 }).withMessage('Enter a valid employee email address.'),
  body('role').isIn(['MANAGER', 'CASHIER', 'STAFF']).withMessage('Choose Manager, Cashier, or Staff.'),
  validate,
  async (req, res, next) => {
    if (!mailDeliveryConfigured) {
      return res.status(503).json({ message: 'Employee invitations require email delivery to be configured.' });
    }

    let conn;
    let inTransaction = false;
    try {
      const email = req.body.email.trim().toLowerCase();
      const [existingUsers] = await pool.query('SELECT id FROM users WHERE email = ?', [email]);
      if (existingUsers.length) return res.status(409).json({ message: 'This email already has a SmartBiz account.' });

      const token = randomBytes(32).toString('base64url');
      const tokenHash = createHash('sha256').update(token).digest('hex');
      const expiresAt = Date.now() + (7 * 24 * 60 * 60 * 1000);
      conn = await pool.getConnection();
      await conn.beginImmediateTransaction();
      inTransaction = true;
      await conn.query(
        `UPDATE invitations SET status = 'CANCELLED'
         WHERE shop_id = ? AND email = ? AND status = 'PENDING'`,
        [req.user.shop_id, email]
      );
      await conn.query(
        `INSERT INTO invitations (shop_id, email, assigned_role, invitation_token_hash, expires_at)
         VALUES (?,?,?,?,?)`,
        [req.user.shop_id, email, req.body.role, tokenHash, expiresAt]
      );
      await conn.commit();
      inTransaction = false;

      const clientUrl = process.env.CLIENT_URL
        || process.env.CLIENT_ORIGIN?.split(',')[0].trim()
        || (process.env.NODE_ENV === 'production'
          ? 'https://smartbiz-lake.vercel.app'
          : 'http://localhost:5173');
      const invitationUrl = new URL('/accept-invitation', clientUrl).toString() + `?token=${encodeURIComponent(token)}`;
      try {
        await sendEmail({
          to: email,
          subject: `Invitation to join ${req.user.shop_name} on SmartBiz`,
          text: `You have been invited to join ${req.user.shop_name} as ${req.body.role}. Accept this invitation within 7 days: ${invitationUrl}`,
          html: `<p>You have been invited to join <strong>${req.user.shop_name}</strong> as <strong>${req.body.role}</strong>.</p><p><a href="${invitationUrl}">Accept invitation</a></p><p>This link expires in 7 days and can only be used once.</p>`,
        });
      } catch (mailError) {
        await pool.query(
          `UPDATE invitations SET status = 'CANCELLED'
           WHERE invitation_token_hash = ? AND status = 'PENDING'`,
          [tokenHash]
        );
        console.error('Employee invitation email delivery failed:', mailError.message);
        throw httpError(503, 'The invitation email could not be delivered. Please try again later.');
      }

      await logAction(req.user.id, 'INVITE', 'user', null, { email, role: req.body.role }, req.ip, req.user.shop_id);
      return res.status(201).json({ message: `Invitation sent to ${email}.` });
    } catch (err) {
      if (inTransaction) await conn.rollback();
      return next(err);
    } finally {
      if (conn) await conn.release();
    }
  }
);

app.get('/api/auth/invitations/:token', async (req, res, next) => {
  try {
    const tokenHash = createHash('sha256').update(String(req.params.token || '')).digest('hex');
    const [rows] = await pool.query(
      `SELECT i.email, i.assigned_role, i.expires_at, s.shop_name
       FROM invitations i JOIN shops s ON s.id = i.shop_id
       WHERE i.invitation_token_hash = ? AND i.status = 'PENDING'`,
      [tokenHash]
    );
    const invitation = rows[0];
    if (!invitation || Number(invitation.expires_at) <= Date.now()) {
      return res.status(404).json({ message: 'This invitation is invalid or has expired. Ask the shop Admin for a new invitation.' });
    }
    return res.json({
      email: invitation.email,
      role: invitation.assigned_role,
      shop_name: invitation.shop_name,
      expires_at: Number(invitation.expires_at),
    });
  } catch (err) {
    return next(err);
  }
});

app.post(
  '/api/auth/accept-invitation',
  body('token').isString().isLength({ min: 32, max: 100 }).withMessage('Invitation token is invalid.'),
  body('name').trim().notEmpty().isLength({ max: 100 }).withMessage('Name is required.'),
  body('password')
    .isStrongPassword({ minLength: 8, minLowercase: 1, minUppercase: 1, minNumbers: 1, minSymbols: 1 })
    .withMessage('Password must be 8+ characters with uppercase, lowercase, number and symbol.'),
  validate,
  async (req, res, next) => {
    let conn;
    let inTransaction = false;
    try {
      const tokenHash = createHash('sha256').update(req.body.token).digest('hex');
      conn = await pool.getConnection();
      await conn.beginImmediateTransaction();
      inTransaction = true;
      const [rows] = await conn.query(
        `SELECT i.id, i.shop_id, i.email, i.assigned_role, i.expires_at, s.shop_name, s.shop_code
         FROM invitations i JOIN shops s ON s.id = i.shop_id
         WHERE i.invitation_token_hash = ? AND i.status = 'PENDING'${useMysql ? ' FOR UPDATE' : ''}`,
        [tokenHash]
      );
      const invitation = rows[0];
      if (!invitation || Number(invitation.expires_at) <= Date.now()) {
        if (invitation) await conn.query("UPDATE invitations SET status = 'EXPIRED' WHERE id = ?", [invitation.id]);
        await conn.commit();
        inTransaction = false;
        return res.status(400).json({ message: 'This invitation is invalid or has expired. Ask the shop Admin for a new invitation.' });
      }

      const [existing] = await conn.query('SELECT id FROM users WHERE email = ?', [invitation.email]);
      if (existing.length) throw httpError(409, 'This email already has a SmartBiz account. Ask the shop Admin for help.');
      const [[roleRow]] = await conn.query('SELECT id FROM roles WHERE name = ?', [invitation.assigned_role]);
      const passwordHash = await bcrypt.hash(req.body.password, 10);
      const [result] = await conn.query(
        'INSERT INTO users (name, email, password_hash, role_id, is_active) VALUES (?,?,?,?,1)',
        [req.body.name, invitation.email, passwordHash, roleRow.id]
      );
      await conn.query(
        'INSERT INTO shop_members (user_id, shop_id, role, status) VALUES (?,?,?,?)',
        [result.insertId, invitation.shop_id, invitation.assigned_role, 'ACTIVE']
      );
      await conn.query(
        `UPDATE invitations SET status = 'ACCEPTED', accepted_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'PENDING'`,
        [invitation.id]
      );
      await conn.commit();
      inTransaction = false;

      const user = {
        id: result.insertId, name: req.body.name, email: invitation.email,
        role: invitation.assigned_role, shop_id: invitation.shop_id,
        shop_code: invitation.shop_code, shop_name: invitation.shop_name,
      };
      await logAction(user.id, 'ACCEPT_INVITATION', 'user', user.id, { role: user.role }, req.ip, user.shop_id);
      return res.status(201).json({ token: signToken(user), user });
    } catch (err) {
      if (inTransaction) await conn.rollback();
      if (err.code === 'ER_DUP_ENTRY' && !err.status) {
        err.status = 409;
        err.message = 'This email or invitation was already used.';
      }
      return next(err);
    } finally {
      if (conn) await conn.release();
    }
  }
);

app.get('/api/auth/me', authenticate, (req, res) => res.json({ user: req.user }));

app.post('/api/auth/logout', authenticate, async (req, res) => {
  await logAction(req.user.id, 'LOGOUT', 'user', req.user.id, null, req.ip, req.user.shop_id);
  res.json({ message: 'Logged out successfully.' });
});

app.post(
  '/api/auth/change-password',
  authenticate,
  changePasswordLimiter,
  body('currentPassword').isString().notEmpty().withMessage('Enter your current password.'),
  body('newPassword')
    .isStrongPassword({ minLength: 8, minLowercase: 1, minUppercase: 1, minNumbers: 1, minSymbols: 1 })
    .withMessage('New password must be 8+ characters with uppercase, lowercase, number and symbol.'),
  validate,
  async (req, res, next) => {
    let conn;
    let inTransaction = false;
    try {
      conn = await pool.getConnection();
      await conn.beginImmediateTransaction();
      inTransaction = true;
      const [rows] = await conn.query(
        `SELECT password_hash, is_active FROM users WHERE id = ?${useMysql ? ' FOR UPDATE' : ''}`,
        [req.user.id]
      );
      const account = rows[0];
      if (!account || !account.is_active) {
        await conn.rollback();
        inTransaction = false;
        return res.status(401).json({ message: 'Account not found or disabled.' });
      }
      if (!(await bcrypt.compare(req.body.currentPassword, account.password_hash))) {
        await conn.rollback();
        inTransaction = false;
        return res.status(400).json({ message: 'Current password is incorrect.' });
      }
      if (await bcrypt.compare(req.body.newPassword, account.password_hash)) {
        await conn.rollback();
        inTransaction = false;
        return res.status(400).json({ message: 'Choose a new password different from your current password.' });
      }

      const passwordHash = await bcrypt.hash(req.body.newPassword, 10);
      await conn.query(
        'UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [passwordHash, req.user.id]
      );
      await conn.query('DELETE FROM password_reset_tokens WHERE user_id = ?', [req.user.id]);
      await conn.query('DELETE FROM password_reset_codes WHERE user_id = ?', [req.user.id]);
      await conn.commit();
      inTransaction = false;
      await logAction(req.user.id, 'PASSWORD_CHANGE', 'user', req.user.id, null, req.ip, req.user.shop_id);
      return res.json({ message: 'Password changed successfully.' });
    } catch (err) {
      if (inTransaction) await conn.rollback();
      return next(err);
    } finally {
      if (conn) await conn.release();
    }
  }
);

// ================= PHASE 3: categories, suppliers, products, inventory =================
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const httpError = (status, message) => Object.assign(new Error(message), { status });
const emptyToNull = (v) => (v === '' || v === undefined ? null : v);
const MANAGERS = ['ADMIN', 'MANAGER'];

const aiPayloadLimit = (req, res, next) => {
  if (Buffer.byteLength(JSON.stringify(req.body || {}), 'utf8') > 24 * 1024) {
    return res.status(413).json({ message: 'Chat request is too large. Start a new conversation and try again.' });
  }
  next();
};

const aiChatRules = [
  body('messages')
    .isArray({ min: 1, max: 12 })
    .withMessage('Include between 1 and 12 conversation messages.')
    .custom((messages) => Array.isArray(messages)
      && messages.reduce((length, message) => length + (typeof message?.content === 'string' ? message.content.length : 0), 0) <= 12000)
    .withMessage('Conversation context is too long. Start a new conversation.'),
  body('messages.*.role')
    .isIn(['user', 'assistant'])
    .withMessage('Conversation messages must have a user or assistant role.'),
  body('messages.*.content')
    .isString()
    .trim()
    .isLength({ min: 1, max: 2000 })
    .withMessage('Each message must contain between 1 and 2,000 characters.'),
  body('messages').custom((messages) => Array.isArray(messages)
    && messages[messages.length - 1]?.role === 'user')
    .withMessage('The last conversation message must be from the user.'),
];

app.post(
  '/api/ai/chat',
  authenticate,
  aiChatLimiter,
  aiPayloadLimit,
  aiChatRules,
  validate,
  wrap(async (req, res) => {
    try {
      const businessData = createAiBusinessData(pool, undefined, req.user.shop_id);
      const message = await answerLocalQuestion({
        messages: req.body.messages,
        role: req.user.role,
        businessData,
      });
      res.json({ message });
    } catch (err) {
      if (err.status === 403) return res.status(403).json({ message: err.message });
      console.error('Local SmartBiz assistant request failed:', err.message);
      throw httpError(500, 'Unable to answer that question from SmartBiz data. Please try again.');
    }
  })
);

// Turns MySQL errors into friendly messages
const dbError = (err, dupMsgs = {}, inUseMsg = 'This record is in use and cannot be deleted.') => {
  if (err.code === 'ER_DUP_ENTRY' || (err.code === 'ERR_SQLITE_ERROR' && /UNIQUE constraint failed/.test(err.message))) {
    const message = err.sqlMessage || err.message || '';
    const key = Object.keys(dupMsgs).find((k) => message.includes(k));
    throw httpError(409, dupMsgs[key] || 'A record with this value already exists.');
  }
  if (err.code === 'ER_NO_REFERENCED_ROW_2') throw httpError(400, 'Please select a valid category or supplier.');
  if (err.code === 'ER_ROW_IS_REFERENCED_2' || (err.code === 'ERR_SQLITE_ERROR' && /FOREIGN KEY constraint failed/.test(err.message))) {
    throw httpError(409, inUseMsg);
  }
  throw err;
};

async function withTransaction(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

// EVERY stock change goes through here: updates stock, blocks negatives, records a transaction
async function changeStock(conn, productId, change, type, userId, note, refType = null, refId = null, shopId) {
  const [[p]] = await conn.query(
    `SELECT current_stock FROM products WHERE id = ? AND shop_id = ?${useMysql ? ' FOR UPDATE' : ''}`,
    [productId, shopId]
  );
  if (!p) throw httpError(400, 'Invalid product ID.');
  const after = p.current_stock + change;
  if (after < 0) throw httpError(400, 'Quantity cannot be greater than available stock.');
  await conn.query('UPDATE products SET current_stock = ? WHERE id = ? AND shop_id = ?', [after, productId, shopId]);
  await conn.query(
    `INSERT INTO stock_transactions (shop_id, product_id, type, quantity_change, stock_after, reference_type, reference_id, note, created_by)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [shopId, productId, type, change, after, refType, refId, note || null, userId || null]
  );
  return after;
}

// Creates alerts for low/out of stock and expiry, and clears ones that no longer apply
async function syncAlerts(shopId) {
  const [rows] = await pool.query(
     `SELECT id, shop_id, name, current_stock, min_stock_level,
       ${DAYS_LEFT_SQL('expiry_date')} AS days_left
     FROM products WHERE status = 'ACTIVE'${shopId ? ' AND shop_id = ?' : ''}`,
    shopId ? [shopId] : []
  );
  for (const p of rows) {
    const alerts = [];
    if (p.current_stock === 0) alerts.push(['OUT_OF_STOCK', 'CRITICAL', `${p.name} is out of stock.`]);
    else if (p.current_stock <= p.min_stock_level)
      alerts.push(['LOW_STOCK', 'WARNING', `${p.name} is low on stock (${p.current_stock} left, minimum ${p.min_stock_level}).`]);
    if (p.days_left !== null) {
      if (p.days_left < 0) alerts.push(['EXPIRED', 'CRITICAL', `${p.name} has expired.`]);
      else if (p.days_left <= 30) alerts.push(['EXPIRING', 'WARNING', `${p.name} expires in ${p.days_left} day(s).`]);
    }
    const keep = alerts.map((a) => a[0]);
    await pool.query(
      `DELETE FROM notifications WHERE shop_id = ? AND product_id = ? AND is_read = FALSE
       AND type IN ('LOW_STOCK','OUT_OF_STOCK','EXPIRING','EXPIRED') ${keep.length ? 'AND type NOT IN (?)' : ''}`,
      keep.length ? [p.shop_id, p.id, keep] : [p.shop_id, p.id]
    );
    for (const [type, severity, message] of alerts) {
      const [ex] = await pool.query(
        'SELECT id FROM notifications WHERE shop_id = ? AND product_id = ? AND type = ? AND is_read = FALSE LIMIT 1',
        [p.shop_id, p.id, type]);
      if (!ex[0]) {
        await pool.query('INSERT INTO notifications (shop_id, type, severity, message, product_id) VALUES (?,?,?,?,?)',
          [p.shop_id, type, severity, message, p.id]);
      }
    }
  }
}
// ---------- Image upload (type + size validated) ----------
const uploadDir = path.join(__dirname, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) =>
      cb(null, `${Date.now()}-${Math.round(Math.random() * 1e6)}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) =>
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)
      ? cb(null, true)
      : cb(httpError(400, 'Only JPG, PNG or WEBP images are allowed.')),
});
const uploadImage = (req, res, next) =>
  upload.single('image')(req, res, (err) => {
    if (err) return next(err.code === 'LIMIT_FILE_SIZE' ? httpError(400, 'Image must be under 2 MB.') : err);
    next();
  });

// ---------- Categories + Suppliers (same CRUD pattern) ----------
function mountCrud(route, table, fields, rules, dupMsgs, inUseMsg) {
  const pick = (b) => fields.map((f) => emptyToNull(b[f]));

  app.get(`/api/${route}`, authenticate, wrap(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT * FROM ${table} WHERE shop_id = ? AND name LIKE ? ORDER BY name`,
      [req.user.shop_id, `%${req.query.search || ''}%`]
    );
    res.json(rows);
  }));

  app.post(`/api/${route}`, authenticate, authorize(...MANAGERS), rules, validate, wrap(async (req, res) => {
    try {
      const [r] = await pool.query(
        `INSERT INTO ${table} (shop_id, ${fields.join(', ')}) VALUES (?,${fields.map(() => '?').join(', ')})`,
        [req.user.shop_id, ...pick(req.body)]);
      await logAction(req.user.id, 'CREATE', route, r.insertId, null, req.ip, req.user.shop_id);
      res.status(201).json({ message: 'Saved successfully.', id: r.insertId });
    } catch (err) { dbError(err, dupMsgs, inUseMsg); }
  }));

  app.put(`/api/${route}/:id`, authenticate, authorize(...MANAGERS), rules, validate, wrap(async (req, res) => {
    try {
      const [r] = await pool.query(
        `UPDATE ${table} SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ? AND shop_id = ?`,
        [...pick(req.body), req.params.id, req.user.shop_id]);
      if (!r.affectedRows) return res.status(404).json({ message: 'Record not found.' });
      await logAction(req.user.id, 'UPDATE', route, Number(req.params.id), null, req.ip, req.user.shop_id);
      res.json({ message: 'Saved successfully.' });
    } catch (err) { dbError(err, dupMsgs, inUseMsg); }
  }));

  app.delete(`/api/${route}/:id`, authenticate, authorize(...MANAGERS), wrap(async (req, res) => {
    try {
      const [r] = await pool.query(`DELETE FROM ${table} WHERE id = ? AND shop_id = ?`, [req.params.id, req.user.shop_id]);
      if (!r.affectedRows) return res.status(404).json({ message: 'Record not found.' });
      await logAction(req.user.id, 'DELETE', route, Number(req.params.id), null, req.ip, req.user.shop_id);
      res.json({ message: 'Deleted successfully.' });
    } catch (err) { dbError(err, dupMsgs, inUseMsg); }
  }));
}

mountCrud('categories', 'categories', ['name', 'description'],
  [body('name').trim().notEmpty().withMessage('Category name is required.')],
  { name: 'This category already exists.' }, 'This category has products and cannot be deleted.');

mountCrud('suppliers', 'suppliers',
  ['name', 'company_name', 'phone', 'email', 'address', 'tax_number', 'status'],
  [
    body('name').trim().notEmpty().withMessage('Supplier name is required.'),
    body('phone').trim().notEmpty().withMessage('Phone number is required.'),
    body('email').optional({ values: 'falsy' }).isEmail().withMessage('Please enter a valid email.'),
    body('status').optional().isIn(['ACTIVE', 'INACTIVE']).withMessage('Invalid status.'),
  ],
  { email: 'This supplier email already exists.' }, 'This supplier has purchase history and cannot be deleted.');

// ---------- Products ----------
const PRODUCT_SELECT = `SELECT p.*, c.name AS category_name, s.name AS supplier_name,
  ${DAYS_LEFT_SQL('p.expiry_date')} AS days_left
  FROM products p JOIN categories c ON c.id = p.category_id AND c.shop_id = p.shop_id
  LEFT JOIN suppliers s ON s.id = p.supplier_id AND s.shop_id = p.shop_id`;

const productRules = [
  body('name').trim().notEmpty().withMessage('Product name is required.'),
  body('sku').trim().notEmpty().withMessage('SKU is required.'),
  body('category_id').isInt({ min: 1 }).withMessage('Please select a valid category.'),
  body('supplier_id').optional({ values: 'falsy' }).isInt({ min: 1 }).withMessage('Please select a valid supplier.'),
  body('purchase_price').isFloat({ min: 0 }).withMessage('Purchase price must be a positive number.'),
  body('selling_price').isFloat({ min: 0 }).withMessage('Selling price must be a positive number.'),
  body('tax_percentage').optional({ values: 'falsy' }).isFloat({ min: 0, max: 100 }).withMessage('Tax must be between 0 and 100.'),
  body('current_stock').optional({ values: 'falsy' }).isInt({ min: 0 }).withMessage('Stock cannot be negative.'),
  body('min_stock_level').optional({ values: 'falsy' }).isInt({ min: 0 }).withMessage('Minimum stock cannot be negative.'),
  body('reorder_quantity').optional({ values: 'falsy' }).isInt({ min: 0 }).withMessage('Reorder quantity cannot be negative.'),
  body('expiry_date').optional({ values: 'falsy' }).isISO8601().withMessage('Please enter a valid expiry date.'),
];
const productDup = { sku: 'This SKU already exists.', barcode: 'This barcode already exists.' };

app.get('/api/products/scan/:barcode', authenticate, wrap(async (req, res) => {
  const barcode = String(req.params.barcode || '').trim();
  if (!barcode || barcode.length > 50) throw httpError(400, 'Enter a valid product barcode.');

  const [rows] = await pool.query(`${PRODUCT_SELECT} WHERE p.shop_id = ? AND p.barcode = ? LIMIT 1`, [req.user.shop_id, barcode]);
  if (rows[0]) return res.json({ product: rows[0], catalog: null });
  if (!isSupportedBarcode(barcode)) {
    throw httpError(400, 'This barcode is not in your products and is not a supported product barcode for catalog lookup.');
  }

  try {
    res.json({ product: null, catalog: await lookupBarcode(barcode) });
  } catch (err) {
    if (err.status === 502) throw err;
    throw httpError(502, 'The barcode catalog could not be reached. You can still add the product manually.');
  }
}));

app.get('/api/products', authenticate, wrap(async (req, res) => {
  const { search, category_id, supplier_id, status, alert, sort = 'name', dir = 'asc' } = req.query;
  const page = Math.max(parseInt(req.query.page) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 200);
  const where = ['p.shop_id = ?'];
  const args = [req.user.shop_id];
  if (search) { where.push('(p.name LIKE ? OR p.sku LIKE ? OR p.barcode LIKE ? OR p.brand LIKE ?)'); const s = `%${search}%`; args.push(s, s, s, s); }
  if (category_id) { where.push('p.category_id = ?'); args.push(category_id); }
  if (supplier_id) { where.push('p.supplier_id = ?'); args.push(supplier_id); }
  if (status) { where.push('p.status = ?'); args.push(status); }
  if (alert === 'low') where.push('(p.current_stock > 0 AND p.current_stock <= p.min_stock_level)');
  if (alert === 'out') where.push('p.current_stock = 0');
  if (alert === 'expiring') where.push(`(p.expiry_date IS NOT NULL AND p.expiry_date <= ${NEXT_30_DAYS_SQL})`);
  const sortCols = { name: 'p.name', price: 'p.selling_price', stock: 'p.current_stock', expiry: 'p.expiry_date', created: 'p.created_at' };
  const orderBy = `${sortCols[sort] || 'p.name'} ${dir === 'desc' ? 'DESC' : 'ASC'}`;
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM products p ${clause}`, args);
  const [rows] = await pool.query(`${PRODUCT_SELECT} ${clause} ORDER BY ${orderBy} LIMIT ? OFFSET ?`, [...args, limit, (page - 1) * limit]);
  res.json({ data: rows, total, page, pages: Math.max(Math.ceil(total / limit), 1) });
}));

// These two must stay above /api/products/:id
app.get('/api/products/low-stock', authenticate, wrap(async (req, res) => {
  const [rows] = await pool.query(
    `${PRODUCT_SELECT} WHERE p.shop_id = ? AND p.status = 'ACTIVE' AND p.current_stock > 0
      AND p.current_stock <= p.min_stock_level ORDER BY p.current_stock`, [req.user.shop_id]);
  res.json(rows);
}));
app.get('/api/products/expiring', authenticate, wrap(async (req, res) => {
  const [rows] = await pool.query(
    `${PRODUCT_SELECT} WHERE p.shop_id = ? AND p.status = 'ACTIVE' AND p.expiry_date IS NOT NULL
    AND p.expiry_date <= ${NEXT_30_DAYS_SQL} ORDER BY p.expiry_date`, [req.user.shop_id]);
  res.json(rows);
}));

app.get('/api/products/:id', authenticate, wrap(async (req, res) => {
  const [rows] = await pool.query(`${PRODUCT_SELECT} WHERE p.id = ? AND p.shop_id = ?`, [req.params.id, req.user.shop_id]);
  if (!rows[0]) return res.status(404).json({ message: 'Product not found.' });
  res.json(rows[0]);
}));

app.post('/api/products', authenticate, authorize(...MANAGERS), uploadImage, productRules, validate, wrap(async (req, res) => {
  const b = req.body;
  const id = await withTransaction(async (conn) => {
    const [[category]] = await conn.query(
      'SELECT id FROM categories WHERE id = ? AND shop_id = ?',
      [b.category_id, req.user.shop_id]
    );
    if (!category) throw httpError(400, 'Please select a category from this shop.');
    if (b.supplier_id) {
      const [[supplier]] = await conn.query(
        'SELECT id FROM suppliers WHERE id = ? AND shop_id = ?',
        [b.supplier_id, req.user.shop_id]
      );
      if (!supplier) throw httpError(400, 'Please select a supplier from this shop.');
    }
    const [r] = await conn.query(
      `INSERT INTO products (shop_id, name, sku, barcode, category_id, supplier_id, brand, description, image_path,
        purchase_price, selling_price, tax_percentage, min_stock_level, reorder_quantity, expiry_date)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [req.user.shop_id, b.name, b.sku, emptyToNull(b.barcode), b.category_id, emptyToNull(b.supplier_id), emptyToNull(b.brand),
        emptyToNull(b.description), req.file ? `/uploads/${req.file.filename}` : null, b.purchase_price, b.selling_price,
        b.tax_percentage || 0, b.min_stock_level || 5, b.reorder_quantity || 10, emptyToNull(b.expiry_date)]
    );
    const qty = parseInt(b.current_stock) || 0;
    if (qty > 0) await changeStock(conn, r.insertId, qty, 'PURCHASE', req.user.id, 'Opening stock', null, null, req.user.shop_id);
    return r.insertId;
  }).catch((err) => dbError(err, productDup));
  await logAction(req.user.id, 'CREATE', 'product', id, { sku: b.sku }, req.ip, req.user.shop_id);
  await syncAlerts(req.user.shop_id);
  res.status(201).json({ message: 'Product added successfully.', id });
}));

app.put('/api/products/:id', authenticate, authorize(...MANAGERS), uploadImage, productRules, validate, wrap(async (req, res) => {
  const b = req.body;
  const [[exists]] = await pool.query('SELECT id FROM products WHERE id = ? AND shop_id = ?', [req.params.id, req.user.shop_id]);
  if (!exists) return res.status(404).json({ message: 'Product not found.' });
  const [[category]] = await pool.query(
    'SELECT id FROM categories WHERE id = ? AND shop_id = ?',
    [b.category_id, req.user.shop_id]
  );
  if (!category) throw httpError(400, 'Please select a category from this shop.');
  if (b.supplier_id) {
    const [[supplier]] = await pool.query(
      'SELECT id FROM suppliers WHERE id = ? AND shop_id = ?',
      [b.supplier_id, req.user.shop_id]
    );
    if (!supplier) throw httpError(400, 'Please select a supplier from this shop.');
  }
  try {
    await pool.query(
      `UPDATE products SET name=?, sku=?, barcode=?, category_id=?, supplier_id=?, brand=?, description=?,
        image_path=COALESCE(?, image_path), purchase_price=?, selling_price=?, tax_percentage=?,
        min_stock_level=?, reorder_quantity=?, expiry_date=?, status=? WHERE id=? AND shop_id=?`,
      [b.name, b.sku, emptyToNull(b.barcode), b.category_id, emptyToNull(b.supplier_id), emptyToNull(b.brand),
        emptyToNull(b.description), req.file ? `/uploads/${req.file.filename}` : null, b.purchase_price, b.selling_price,
        b.tax_percentage || 0, b.min_stock_level || 5, b.reorder_quantity || 10, emptyToNull(b.expiry_date),
        b.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE', req.params.id, req.user.shop_id]
    );
  } catch (err) { dbError(err, productDup); }
  await logAction(req.user.id, 'UPDATE', 'product', Number(req.params.id), null, req.ip, req.user.shop_id);
  await syncAlerts(req.user.shop_id);
  res.json({ message: 'Product updated successfully.' });
}));

app.delete('/api/products/:id', authenticate, authorize(...MANAGERS), wrap(async (req, res) => {
  try {
    const [r] = await pool.query('DELETE FROM products WHERE id = ? AND shop_id = ?', [req.params.id, req.user.shop_id]);
    if (!r.affectedRows) return res.status(404).json({ message: 'Product not found.' });
    await logAction(req.user.id, 'DELETE', 'product', Number(req.params.id), null, req.ip, req.user.shop_id);
    res.json({ message: 'Product deleted.' });
  } catch (err) {
    if (err.code === 'ER_ROW_IS_REFERENCED_2') {
      await pool.query("UPDATE products SET status = 'INACTIVE' WHERE id = ? AND shop_id = ?", [req.params.id, req.user.shop_id]);
      return res.json({ message: 'This product has stock history, so it was set to Inactive instead of deleted.' });
    }
    throw err;
  }
}));

// ---------- Inventory ----------
app.post('/api/inventory/voice/preview', authenticate, authorize('ADMIN', 'MANAGER', 'STAFF'),
  voiceInventoryLimiter,
  [
    body('transcript').isString().trim().isLength({ min: 1, max: 5000 })
      .withMessage('Enter or record a transcript with at most 5,000 characters.'),
    body('language').isIn([...VOICE_LANGUAGES]).withMessage('Choose a supported language.'),
  ],
  validate,
  wrap(async (req, res) => {
    const extraction = await extractVoiceInventory(req.body.transcript, req.body.language);
    const { items: extracted, source } = extraction;
    const searchableNames = [...new Set(extracted.flatMap((item) => {
      const names = [item.product_name, item.brand].filter(Boolean);
      return names.flatMap((name) => {
        const words = name.split(/\s+/).filter((word) => word.length >= 2).slice(0, 4);
        return [name, ...words];
      });
    }))];
    const candidates = searchableNames.length
      ? await pool.query(
        `SELECT p.id, p.name, p.brand, p.sku, p.current_stock, s.name AS supplier_name
         FROM products p LEFT JOIN suppliers s ON s.id = p.supplier_id AND s.shop_id = p.shop_id
         WHERE p.shop_id = ? AND p.status = 'ACTIVE'
           AND (${searchableNames.map(() => '(p.name LIKE ? OR p.brand LIKE ?)').join(' OR ')})
         ORDER BY p.name LIMIT 1000`,
        [req.user.shop_id, ...searchableNames.flatMap((name) => [`%${name}%`, `%${name}%`])]
      )
      : [[]];
    res.json({
      items: matchCatalogItems(extracted, candidates[0]),
      language: req.body.language,
      source,
    });
  })
);

app.post('/api/inventory/voice/confirm', authenticate, authorize('ADMIN', 'MANAGER', 'STAFF'),
  [
    body('confirmed').custom((value) => value === true)
      .withMessage('Confirm the reviewed inventory changes before saving.'),
    body('items').isArray({ min: 1, max: 50 }).withMessage('Review between 1 and 50 products before confirming.'),
    body('items.*.product_id').isInt({ min: 1 }).withMessage('Select a product from this shop for every entry.'),
    body('items.*.quantity').isInt({ min: 1, max: 1000000 }).withMessage('Each received quantity must be between 1 and 1,000,000.'),
    body('items.*.expiry_date').optional({ values: 'falsy' })
      .custom((value) => isValidDate(value)).withMessage('Correct each invalid expiry date before confirming.'),
  ],
  validate,
  wrap(async (req, res) => {
    const items = validateConfirmationItems(req.body.items);

    const results = await withTransaction(async (conn) => {
      const saved = [];
      for (const item of items) {
        const [[product]] = await conn.query(
          `SELECT id, status FROM products WHERE id = ? AND shop_id = ?${useMysql ? ' FOR UPDATE' : ''}`,
          [item.productId, req.user.shop_id]
        );
        if (!product) throw httpError(400, 'A selected product does not belong to this shop.');
        if (product.status !== 'ACTIVE') throw httpError(409, 'Activate an inactive product before receiving stock.');

        const stock = await changeStock(
          conn,
          item.productId,
          item.quantity,
          'PURCHASE',
          req.user.id,
          'Received via voice inventory assistant',
          'voice',
          null,
          req.user.shop_id
        );
        if (item.expiryDate) {
          await conn.query(
            `UPDATE products SET expiry_date = CASE
               WHEN expiry_date IS NULL OR expiry_date > ? THEN ? ELSE expiry_date END
             WHERE id = ? AND shop_id = ?`,
            [item.expiryDate, item.expiryDate, item.productId, req.user.shop_id]
          );
        }
        await conn.query(
          `INSERT INTO audit_logs (shop_id, user_id, action, entity, entity_id, details, ip_address)
           VALUES (?,?,?,?,?,?,?)`,
          [
            req.user.shop_id,
            req.user.id,
            'VOICE_STOCK_UPDATE',
            'product',
            item.productId,
            JSON.stringify({ quantity: item.quantity, expiry_date: item.expiryDate }),
            req.ip || null,
          ]
        );
        saved.push({ product_id: item.productId, quantity: item.quantity, stock });
      }
      return saved;
    });

    await syncAlerts(req.user.shop_id);
    res.json({ message: 'Confirmed stock updates saved.', items: results });
  })
);

app.get('/api/inventory', authenticate, wrap(async (req, res) => {
  const [[s]] = await pool.query(
    `SELECT COUNT(*) AS total_products,
      COALESCE(SUM(current_stock), 0) AS total_units,
      COALESCE(SUM(current_stock * purchase_price), 0) AS stock_value,
      COALESCE(SUM(current_stock * selling_price), 0) AS retail_value,
      COALESCE(SUM(current_stock > 0 AND current_stock <= min_stock_level), 0) AS low_stock,
      COALESCE(SUM(current_stock = 0), 0) AS out_of_stock,
      COALESCE(SUM(expiry_date IS NOT NULL AND expiry_date >= ${TODAY_SQL} AND expiry_date <= ${NEXT_30_DAYS_SQL}), 0) AS expiring,
      COALESCE(SUM(expiry_date IS NOT NULL AND expiry_date < ${TODAY_SQL}), 0) AS expired
     FROM products WHERE shop_id = ? AND status = 'ACTIVE'`,
    [req.user.shop_id]
  );
  res.json(s);
}));

app.get('/api/inventory/transactions', authenticate, wrap(async (req, res) => {
  const { product_id, type } = req.query;
  const page = Math.max(parseInt(req.query.page) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 15, 1), 100);
  const where = ['t.shop_id = ?'];
  const args = [req.user.shop_id];
  if (product_id) { where.push('t.product_id = ?'); args.push(product_id); }
  if (type) { where.push('t.type = ?'); args.push(type); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM stock_transactions t ${clause}`, args);
  const [rows] = await pool.query(
    `SELECT t.*, p.name AS product_name, p.sku, u.name AS user_name
     FROM stock_transactions t JOIN products p ON p.id = t.product_id LEFT JOIN users u ON u.id = t.created_by
     ${clause} ORDER BY t.id DESC LIMIT ? OFFSET ?`, [...args, limit, (page - 1) * limit]);
  res.json({ data: rows, total, page, pages: Math.max(Math.ceil(total / limit), 1) });
}));

app.post('/api/inventory/adjustment', authenticate, authorize('ADMIN', 'MANAGER', 'STAFF'),
  [
    body('product_id').isInt({ min: 1 }).withMessage('Invalid product ID.'),
    body('type').isIn(['MANUAL_ADJUSTMENT', 'DAMAGE']).withMessage('Please select an adjustment type.'),
    body('direction').optional().isIn(['add', 'remove']).withMessage('Please choose add or remove.'),
    body('quantity').isInt({ min: 1 }).withMessage('Quantity must be a positive number.'),
  ],
  validate,
  wrap(async (req, res) => {
    const { product_id, type, direction, note } = req.body;
    const qty = parseInt(req.body.quantity);
    const change = type === 'DAMAGE' || direction === 'remove' ? -qty : qty; // damaged stock always goes out
    const after = await withTransaction((conn) =>
      changeStock(conn, product_id, change, type, req.user.id, note, 'adjustment', null, req.user.shop_id));
    await logAction(req.user.id, 'ADJUST_STOCK', 'product', Number(product_id), { change, type }, req.ip, req.user.shop_id);
    await syncAlerts(req.user.shop_id);
    res.json({ message: `Stock updated. New stock: ${after}.`, stock: after });
  })
);

app.post('/api/inventory/receive', authenticate, authorize('ADMIN', 'MANAGER', 'STAFF'),
  [
    body('barcode').trim().notEmpty().isLength({ max: 50 }).withMessage('Enter a valid product barcode.'),
    body('quantity').isInt({ min: 1, max: 1000000 }).withMessage('Received quantity must be between 1 and 1,000,000.'),
    body('expiry_date').optional({ values: 'falsy' }).isISO8601().withMessage('Please enter a valid expiry date.'),
  ],
  validate,
  wrap(async (req, res) => {
    const barcode = req.body.barcode.trim();
    const quantity = Number(req.body.quantity);
    const expiryDate = emptyToNull(req.body.expiry_date);
    const stock = await withTransaction(async (conn) => {
      const [[product]] = await conn.query(
        'SELECT id, status FROM products WHERE shop_id = ? AND barcode = ?',
        [req.user.shop_id, barcode]
      );
      if (!product) throw httpError(404, 'Product not found. Scan it again to add it as a new product.');
      if (product.status !== 'ACTIVE') throw httpError(409, 'This product is inactive. Activate it before receiving stock.');

      const after = await changeStock(
        conn, product.id, quantity, 'PURCHASE', req.user.id, 'Received by barcode scan', null, null, req.user.shop_id
      );
      if (expiryDate) {
        await conn.query(
          `UPDATE products SET expiry_date = CASE
             WHEN expiry_date IS NULL OR expiry_date > ? THEN ? ELSE expiry_date END
           WHERE id = ? AND shop_id = ?`,
          [expiryDate, expiryDate, product.id, req.user.shop_id]
        );
      }
      return { productId: product.id, after };
    });

    await logAction(req.user.id, 'RECEIVE_STOCK', 'product', stock.productId,
      { barcode, quantity, expiry_date: expiryDate }, req.ip, req.user.shop_id);
    await syncAlerts(req.user.shop_id);
    res.json({ message: `Received ${quantity} unit(s). New stock: ${stock.after}.`, stock: stock.after });
  })
);

app.post('/api/inventory/receive-new', authenticate, authorize(...MANAGERS),
  [
    ...productRules,
    body('barcode').trim().notEmpty().isLength({ max: 50 }).withMessage('Enter a valid product barcode.'),
    body('quantity').isInt({ min: 1, max: 1000000 }).withMessage('Received quantity must be between 1 and 1,000,000.'),
  ],
  validate,
  wrap(async (req, res) => {
    const b = req.body;
    const barcode = b.barcode.trim();
    const quantity = Number(b.quantity);
    const productId = await withTransaction(async (conn) => {
      const [[existing]] = await conn.query(
        'SELECT id FROM products WHERE shop_id = ? AND barcode = ?',
        [req.user.shop_id, barcode]
      );
      if (existing) throw httpError(409, 'A product with this barcode already exists. Scan it again to receive stock.');
      const [[category]] = await conn.query(
        'SELECT id FROM categories WHERE id = ? AND shop_id = ?',
        [b.category_id, req.user.shop_id]
      );
      if (!category) throw httpError(400, 'Please select a category from this shop.');
      if (b.supplier_id) {
        const [[supplier]] = await conn.query(
          'SELECT id FROM suppliers WHERE id = ? AND shop_id = ?',
          [b.supplier_id, req.user.shop_id]
        );
        if (!supplier) throw httpError(400, 'Please select a supplier from this shop.');
      }

      const [result] = await conn.query(
        `INSERT INTO products (shop_id, name, sku, barcode, category_id, supplier_id, brand, description,
          purchase_price, selling_price, tax_percentage, current_stock, min_stock_level, reorder_quantity, expiry_date)
         VALUES (?,?,?,?,?,?,?,?,?,?, ?,0,?,?,?)`,
        [req.user.shop_id, b.name, b.sku, barcode, b.category_id, emptyToNull(b.supplier_id), emptyToNull(b.brand),
          emptyToNull(b.description), b.purchase_price, b.selling_price, b.tax_percentage || 0,
          b.min_stock_level || 5, b.reorder_quantity || 10, emptyToNull(b.expiry_date)]
      );
      await changeStock(
        conn, result.insertId, quantity, 'PURCHASE', req.user.id, 'Received by barcode scan', null, null, req.user.shop_id
      );
      return result.insertId;
    }).catch((err) => dbError(err, productDup));

    await logAction(req.user.id, 'CREATE', 'product', productId, { sku: b.sku, barcode }, req.ip, req.user.shop_id);
    await logAction(req.user.id, 'RECEIVE_STOCK', 'product', productId, { barcode, quantity }, req.ip, req.user.shop_id);
    await syncAlerts(req.user.shop_id);
    res.status(201).json({ message: `Product created and ${quantity} unit(s) received.`, id: productId, stock: quantity });
  })
);

// ---------- Notifications ----------
app.get('/api/notifications', authenticate, wrap(async (req, res) => {
  const [items] = await pool.query(
    'SELECT * FROM notifications WHERE shop_id = ? ORDER BY is_read, id DESC LIMIT 50', [req.user.shop_id]
  );
  const [[{ unread }]] = await pool.query(
    'SELECT COUNT(*) AS unread FROM notifications WHERE shop_id = ? AND is_read = FALSE', [req.user.shop_id]
  );
  res.json({ items, unread });
}));
app.put('/api/notifications/read-all', authenticate, wrap(async (req, res) => {
  await pool.query('UPDATE notifications SET is_read = TRUE WHERE shop_id = ?', [req.user.shop_id]);
  res.json({ message: 'All notifications marked as read.' });
}));
app.put('/api/notifications/:id/read', authenticate, wrap(async (req, res) => {
  await pool.query('UPDATE notifications SET is_read = TRUE WHERE id = ? AND shop_id = ?', [req.params.id, req.user.shop_id]);
  res.json({ message: 'Marked as read.' });
}));
// ================= END PHASE 3 =================

// ---------- Dashboard (Admin / Manager) ----------
app.post('/api/demo/sales', authenticate, authorize(...MANAGERS), wrap(async (req, res) => {
  const [existingRows] = await pool.query(
    'SELECT COUNT(*) AS sale_count FROM demo_sales WHERE shop_id = ?',
    [req.user.shop_id]
  );
  if (Number(existingRows[0].sale_count) > 0) {
    throw httpError(409, 'Sample sales have already been added for this shop.');
  }

  const [products] = await pool.query(
    `SELECT id, name, sku, purchase_price, selling_price, tax_percentage, status
     FROM products
     WHERE shop_id = ? AND status = 'ACTIVE' AND selling_price > 0
     ORDER BY id`,
    [req.user.shop_id]
  );
  const sales = buildSampleSales(products, new Date());
  if (!sales.length) throw httpError(400, 'Add an active product with a selling price before creating sample sales.');

  try {
    await withTransaction(async (conn) => {
      const [[{ sale_count: currentCount }]] = await conn.query(
        'SELECT COUNT(*) AS sale_count FROM demo_sales WHERE shop_id = ?',
        [req.user.shop_id]
      );
      if (Number(currentCount) > 0) {
        throw httpError(409, 'Sample sales have already been added for this shop.');
      }

      for (const sale of sales) {
        const [result] = await conn.query(
          `INSERT INTO demo_sales (shop_id, invoice_number, subtotal, tax_amount, total_amount, created_by, created_at)
           VALUES (?,?,?,?,?,?,?)`,
          [req.user.shop_id, sale.invoice_number, sale.subtotal, sale.tax_amount, sale.total_amount, req.user.id, sale.created_at]
        );
        await conn.query(
          `INSERT INTO demo_sale_items
           (sale_id, product_id, product_name, sku, quantity, unit_price, cost_price, tax_percentage, line_total)
           VALUES ?`,
          [sale.items.map((item) => [
            result.insertId, item.product_id, item.product_name, item.sku, item.quantity,
            item.unit_price, item.cost_price, item.tax_percentage, item.line_total,
          ])]
        );
      }
    });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY' || (err.code === 'ERR_SQLITE_ERROR' && /UNIQUE constraint failed/.test(err.message))) {
      throw httpError(409, 'Sample sales have already been added for this shop.');
    }
    throw err;
  }

  await logAction(req.user.id, 'CREATE_SAMPLE_DATA', 'demo_sales', null, { sale_count: sales.length }, req.ip, req.user.shop_id);
  res.status(201).json({ message: `${sales.length} sample sales added.`, sale_count: sales.length });
}));

app.get('/api/dashboard', authenticate, authorize(...MANAGERS), wrap(async (req, res) => {
  const [[totals]] = await pool.query(
    `SELECT COUNT(*) AS total_products,
      COALESCE(SUM(current_stock), 0) AS total_units,
      COALESCE(SUM(current_stock = 0), 0) AS out_of_stock
     FROM products WHERE shop_id = ? AND status = 'ACTIVE'`,
     [req.user.shop_id]
  );

  // Legacy test invoices are excluded; chart examples use distinct CHART invoice numbers.
  const [salesRows] = await pool.query(
    `SELECT ${MONTH_FORMAT_SQL('s.created_at')} AS ym,
       SUM(s.final_amount) AS sales,
       CASE WHEN SUM(CASE WHEN NOT EXISTS
         (SELECT 1 FROM sale_items missing WHERE missing.sale_id = s.id) THEN 1 ELSE 0 END) > 0 THEN NULL
       ELSE SUM(CASE WHEN s.subtotal > 0 THEN
         (s.subtotal - s.discount) *
         (SELECT COALESCE(SUM((si.unit_price - si.cost_price) *
           (si.quantity - si.returned_quantity)), 0)
          FROM sale_items si WHERE si.sale_id = s.id) / s.subtotal
         ELSE 0 END) END AS gross_profit
     FROM sales s
     WHERE s.shop_id = ? AND s.status <> 'RETURNED' AND s.invoice_number NOT LIKE 'INV-DEMO-%'
       AND s.created_at >= ${SIX_MONTHS_AGO_SQL}
     GROUP BY ym`,
    [req.user.shop_id]
  );
  const [sampleSalesRows] = await pool.query(
    `SELECT ${MONTH_FORMAT_SQL('d.created_at')} AS ym,
       SUM(d.total_amount) AS sales,
       SUM((si.unit_price - si.cost_price) * si.quantity) AS gross_profit
     FROM demo_sales d
     JOIN demo_sale_items si ON si.sale_id = d.id
     WHERE d.shop_id = ? AND d.created_at >= ${SIX_MONTHS_AGO_SQL}
     GROUP BY ym`,
    [req.user.shop_id]
  );
  const [[{ sampleSaleCount }]] = await pool.query(
    'SELECT COUNT(*) AS sampleSaleCount FROM demo_sales WHERE shop_id = ?',
    [req.user.shop_id]
  );
  const salesBy = Object.fromEntries(salesRows.map((r) => [r.ym, {
    sales: Number(r.sales),
    grossProfit: r.gross_profit === null ? null : Number(r.gross_profit),
  }]));
  const sampleSalesBy = Object.fromEntries(sampleSalesRows.map((r) => [r.ym, {
    sales: Number(r.sales),
    grossProfit: r.gross_profit === null ? null : Number(r.gross_profit),
  }]));
  const months = [];
  const sampleMonths = [];
  const now = new Date();
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const monthSales = salesBy[ym];
    const sampleMonthSales = sampleSalesBy[ym];
    const month = d.toLocaleString('en-US', { month: 'short' }).toUpperCase();
    months.push({
      month,
      sales: monthSales?.sales || 0,
      gross_profit: monthSales ? monthSales.grossProfit : 0,
    });
    sampleMonths.push({
      month,
      sales: sampleMonthSales?.sales || 0,
      gross_profit: sampleMonthSales ? sampleMonthSales.grossProfit : 0,
    });
  }

  const [lowStock] = await pool.query(
    `SELECT id, sku, name, min_stock_level, current_stock FROM products
     WHERE shop_id = ? AND status = 'ACTIVE' AND current_stock <= min_stock_level
     ORDER BY current_stock ASC, id ASC LIMIT 5`,
    [req.user.shop_id]
  );

  const [topSelling] = await pool.query(
    `SELECT p.id, p.name, p.selling_price, p.current_stock AS remaining_qty,
       SUM(si.quantity - si.returned_quantity) AS sold_qty
     FROM sale_items si JOIN sales s ON s.id = si.sale_id JOIN products p ON p.id = si.product_id
     WHERE s.shop_id = ? AND p.shop_id = ? AND s.status <> 'RETURNED' AND s.invoice_number NOT LIKE 'INV-DEMO-%'
     GROUP BY p.id, p.name, p.selling_price, p.current_stock HAVING sold_qty > 0
     ORDER BY sold_qty DESC, p.name ASC LIMIT 5`,
    [req.user.shop_id, req.user.shop_id]
  );
  const [sampleTopSelling] = await pool.query(
    `SELECT si.product_name AS name, si.sku, MAX(si.unit_price) AS selling_price,
       COALESCE(MAX(p.current_stock), 0) AS remaining_qty, SUM(si.quantity) AS sold_qty
     FROM demo_sale_items si
     JOIN demo_sales d ON d.id = si.sale_id
     LEFT JOIN products p ON p.id = si.product_id AND p.shop_id = d.shop_id
     WHERE d.shop_id = ?
     GROUP BY si.product_name, si.sku
     ORDER BY sold_qty DESC, si.product_name ASC LIMIT 5`,
    [req.user.shop_id]
  );

  res.json({
    ...totals,
    months,
    hasSales: months.some((month) => month.sales > 0),
    topSelling,
    sampleMonths,
    hasSampleSales: Number(sampleSaleCount) > 0,
    sampleSaleCount: Number(sampleSaleCount),
    sampleTopSelling,
    lowStock,
  });
}));

const clientDist = path.resolve(__dirname, '..', 'client', 'dist');
if (fs.existsSync(path.join(clientDist, 'index.html'))) {
  app.use(express.static(clientDist));
  app.get(/^(?!\/api(?:\/|$)|\/uploads(?:\/|$)).*/, (req, res, next) => {
    res.sendFile(path.join(clientDist, 'index.html'), (err) => {
      if (err) next(err);
    });
  });
}

// ---------- Errors ----------
app.use((req, res) => res.status(404).json({ message: 'Route not found.' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err); // full detail stays in the server log only
  res.status(err.status || 500).json({
    message: err.status ? err.message : 'Something went wrong. Please try again.',
  });
});

// ---------- Sample sales & purchase history (fixed numbers, nothing random) ----------
// Units sold per month for each seeded product, scaled by the month factors below.
const DEMO_MONTHLY_UNITS = {
  'GRO-001': 14, 'GRO-002': 18, 'GRO-003': 20, 'GRO-004': 16, 'GRO-005': 30, 'GRO-006': 22,
  'BEV-001': 60, 'BEV-002': 12, 'BEV-003': 90, 'BEV-004': 14, 'BEV-005': 40,
  'PC-001': 16, 'PC-002': 24, 'PC-003': 50, 'PC-004': 8, 'PC-005': 10,
  'HOU-001': 18, 'HOU-002': 12, 'HOU-003': 16, 'HOU-004': 14, 'HOU-005': 8,
  'STA-001': 40, 'STA-002': 120, 'STA-003': 26, 'STA-004': 8,
};
// Oldest month -> this month. Same bar shape as the dashboard design.
const DEMO_SALES_FACTOR = [1.0, 1.18, 0.92, 0.97, 0.97, 0.92, 1.05];
const DEMO_PURCHASE_RATIO = [0.37, 0.82, 1.05, 0.38, 0.73, 0.51, 0.3]; // purchases as a share of that month's sales
const r2 = (n) => Math.round(n * 100) / 100;
const pad2 = (n) => String(n).padStart(2, '0');
const fmtTs = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:00`;

// products: { sku: { id, purchase_price, selling_price, tax_percentage, supplier_id } }
function buildDemoHistory(products, now) {
  const skus = Object.keys(DEMO_MONTHLY_UNITS).filter((s) => products[s]);
  let events = [];
  for (let m = 0; m < 7; m += 1) {
    const first = new Date(now.getFullYear(), now.getMonth() - (6 - m), 1);
    const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
    const days = m === 6 ? now.getDate() : Math.min(28, lastDay); // never date a sale in the future
    const when = (day, h, min) => {
      const d = new Date(first.getFullYear(), first.getMonth(), Math.min(day, days), h, min);
      return d > now ? new Date(now.getTime() - 60000) : d;
    };

    // ----- sales: split each product's monthly units into bills of up to 12 units, 3 products per bill -----
    const chunks = [];
    const soldQty = {};
    skus.forEach((sku, idx) => {
      const wobble = 1 + (((idx * 3 + m * 5) % 7) - 3) / 30; // small fixed variation per product
      const qty = Math.max(1, Math.round(DEMO_MONTHLY_UNITS[sku] * DEMO_SALES_FACTOR[m] * wobble));
      soldQty[sku] = qty;
      for (let left = qty; left > 0; left -= 12) chunks.push({ sku, qty: Math.min(12, left) });
    });
    const bills = Math.ceil(chunks.length / 3);
    for (let j = 0; j < bills; j += 1) {
      const lines = {};
      chunks.forEach((c, i) => { if (i % bills === j) lines[c.sku] = (lines[c.sku] || 0) + c.qty; });
      events.push({
        kind: 'sale', ts: when(1 + ((j * 7 + m * 3) % days), 9 + ((j * 5) % 11), (j * 13) % 60),
        lines: Object.entries(lines).map(([sku, qty]) => ({ sku, qty })),
      });
    }

    // ----- purchases: one restock per supplier, sized as a share of this month's sales -----
    const bySupplier = {};
    skus.forEach((sku) => {
      const p = products[sku];
      if (!p.supplier_id) return;
      const qty = Math.round(soldQty[sku] * DEMO_PURCHASE_RATIO[m] * Math.min(p.selling_price / p.purchase_price, 1.4));
      if (qty > 0) (bySupplier[p.supplier_id] = bySupplier[p.supplier_id] || []).push({ sku, qty });
    });
    Object.keys(bySupplier).map(Number).sort((a, b) => a - b).forEach((sid, k) => {
      events.push({ kind: 'purchase', supplierId: sid, ts: when(2 + k * 4, 8, 30), lines: bySupplier[sid] });
    });
  }

  events.sort((a, b) => a.ts - b.ts || (a.kind === 'purchase' ? -1 : 1) - (b.kind === 'purchase' ? -1 : 1));

  // Walk backwards from today's real stock so stock never goes below zero at any point in the history:
  // a restock can't be bigger than the stock that existed right after it.
  const state = {};
  skus.forEach((sku) => { state[sku] = products[sku].current_stock; });
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    e.lines.forEach((l) => {
      if (e.kind === 'sale') { state[l.sku] += l.qty; } else { l.qty = Math.min(l.qty, state[l.sku]); state[l.sku] -= l.qty; }
    });
    if (e.kind === 'purchase') e.lines = e.lines.filter((l) => l.qty > 0);
  }
  events = events.filter((e) => e.lines.length > 0);
  let s = 0; let p = 0;
  const net = {}; // units sold minus units bought, per product (used to keep today's stock unchanged)
  events.forEach((e) => {
    if (e.kind === 'sale') { s += 1; e.invoice = `INV-DEMO-${String(s).padStart(4, '0')}`; } else { p += 1; e.invoice = `PUR-DEMO-${String(p).padStart(3, '0')}`; }
    let subtotal = 0; let tax = 0;
    e.lines.forEach((l) => {
      const pr = products[l.sku];
      l.price = e.kind === 'sale' ? pr.selling_price : pr.purchase_price;
      l.total = r2(l.qty * l.price);
      subtotal += l.total;
      tax += r2((l.total * pr.tax_percentage) / 100);
      net[l.sku] = (net[l.sku] || 0) + (e.kind === 'sale' ? l.qty : -l.qty);
    });
    e.subtotal = r2(subtotal); e.tax = r2(tax); e.total = r2(subtotal + tax);
  });
  return { events, net };
}

async function seedDemoHistory(adminId, cashierId) {
  const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM sales WHERE invoice_number LIKE 'INV-DEMO-%'");
  if (n > 0) {
    console.log('Sample sales history already in the database - skipped');
    return;
  }
  const [rows] = await pool.query(
    'SELECT id, sku, purchase_price, selling_price, tax_percentage, supplier_id, current_stock FROM products'
  );
  const products = Object.fromEntries(rows.map((r) => [r.sku, {
    id: r.id, supplier_id: r.supplier_id, current_stock: r.current_stock,
    purchase_price: Number(r.purchase_price), selling_price: Number(r.selling_price), tax_percentage: Number(r.tax_percentage),
  }]));
  const { events, net } = buildDemoHistory(products, new Date());
  if (events.length === 0) return;

  // Today's stock stays exactly as seeded: add the units that the history will sell (minus restocks) back
  // as opening stock, dated before the first sale. Opening-stock rows are moved back in time too.
  const openAt = fmtTs(new Date(events[0].ts.getTime() - 86400000));
  for (const [sku, change] of Object.entries(net)) {
    const pr = products[sku];
    await withTransaction(async (conn) => {
      await conn.query("UPDATE stock_transactions SET created_at = ? WHERE product_id = ? AND note = 'Opening stock'", [openAt, pr.id]);
      if (change !== 0) {
        await changeStock(conn, pr.id, change, change > 0 ? 'PURCHASE' : 'MANUAL_ADJUSTMENT', adminId, 'Opening stock (before sales history)');
        await conn.query('UPDATE stock_transactions SET created_at = ? WHERE product_id = ? AND reference_type IS NULL AND note = ?',
          [openAt, pr.id, 'Opening stock (before sales history)']);
      }
    });
  }

  const SALE_METHODS = ['CASH', 'UPI', 'CARD', 'CASH', 'UPI'];
  let saleNo = 0;
  for (const e of events) {
    const ts = fmtTs(e.ts);
    await withTransaction(async (conn) => {
      if (e.kind === 'sale') {
        const method = SALE_METHODS[saleNo % SALE_METHODS.length];
        saleNo += 1;
        const [r] = await conn.query(
          `INSERT INTO sales (invoice_number, customer_id, cashier_id, subtotal, tax_amount, discount, final_amount, amount_paid,
             payment_method, payment_status, status, created_at) VALUES (?,NULL,?,?,?,0,?,?,?,'PAID','COMPLETED',?)`,
          [e.invoice, cashierId, e.subtotal, e.tax, e.total, e.total, method, ts]
        );
        await conn.query(
          'INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, cost_price, tax_percentage, line_total) VALUES ?',
          [e.lines.map((l) => [r.insertId, products[l.sku].id, l.qty, l.price, products[l.sku].purchase_price, products[l.sku].tax_percentage, l.total])]
        );
        for (const l of e.lines) await changeStock(conn, products[l.sku].id, -l.qty, 'SALE', cashierId, `Sale ${e.invoice}`, 'sale', r.insertId);
        await conn.query('INSERT INTO payments (sale_id, amount, method, paid_at) VALUES (?,?,?,?)', [r.insertId, e.total, method, ts]);
        await conn.query("UPDATE stock_transactions SET created_at = ? WHERE reference_type = 'sale' AND reference_id = ?", [ts, r.insertId]);
      } else {
        const [r] = await conn.query(
          `INSERT INTO purchases (invoice_number, supplier_id, created_by, purchase_date, subtotal, tax_amount, discount, total_amount,
             amount_paid, payment_status, notes, created_at) VALUES (?,?,?,?,?,?,0,?,?,'PAID','Sample restock',?)`,
          [e.invoice, e.supplierId, adminId, ts.slice(0, 10), e.subtotal, e.tax, e.total, e.total, ts]
        );
        await conn.query(
          'INSERT INTO purchase_items (purchase_id, product_id, quantity, unit_price, tax_percentage, line_total) VALUES ?',
          [e.lines.map((l) => [r.insertId, products[l.sku].id, l.qty, l.price, products[l.sku].tax_percentage, l.total])]
        );
        for (const l of e.lines) await changeStock(conn, products[l.sku].id, l.qty, 'PURCHASE', adminId, `Purchase ${e.invoice}`, 'purchase', r.insertId);
        await conn.query("INSERT INTO payments (purchase_id, amount, method, paid_at) VALUES (?,?,'OTHER',?)", [r.insertId, e.total, ts]);
        await conn.query("UPDATE stock_transactions SET created_at = ? WHERE reference_type = 'purchase' AND reference_id = ?", [ts, r.insertId]);
      }
    });
  }
  const sales = events.filter((e) => e.kind === 'sale').length;
  console.log(`Seeded sample history: ${sales} sales and ${events.length - sales} purchases over the last 7 months`);
}

// ---------- Seed command: npm run seed ----------
async function seed() {
  if (process.env.NODE_ENV === 'production') {
    console.error('Refusing to seed demo data in production.');
    process.exit(1);
  }
  // DEVELOPMENT-ONLY credentials. Never use these in production.
  const users = [
    { name: 'Admin User', email: 'admin@smartbiz.com', password: 'Admin@123', role: 'ADMIN' },
    { name: 'Manager User', email: 'manager@smartbiz.com', password: 'Manager@123', role: 'MANAGER' },
    { name: 'Cashier User', email: 'cashier@smartbiz.com', password: 'Cashier@123', role: 'CASHIER' },
    { name: 'Staff User', email: 'staff@smartbiz.com', password: 'Staff@123', role: 'STAFF' },
  ];
  try {
    for (const u of users) {
      const [[role]] = await pool.query('SELECT id FROM roles WHERE name = ?', [u.role]);
      const hash = await bcrypt.hash(u.password, 10);
      await pool.query(
        'INSERT OR IGNORE INTO users (name, email, password_hash, role_id) VALUES (?,?,?,?)',
        [u.name, u.email, hash, role.id]
      );
      console.log(`Seeded ${u.role}: ${u.email}`);
    }

    // ----- Phase 3 seed: categories, suppliers, products (safe to run more than once) -----
    const cats = ['Groceries', 'Beverages', 'Personal Care', 'Household', 'Stationery'];
    for (const c of cats) await pool.query('INSERT OR IGNORE INTO categories (name) VALUES (?)', [c]);

    const sups = [
      ['Fresh Farms Traders', 'Fresh Farms Pvt Ltd', '9876500001', 'sales@freshfarms.example'],
      ['Cool Drinks Agency', 'Cool Drinks Co', '9876500002', 'orders@cooldrinks.example'],
      ['Glow Distributors', 'Glow Personal Care', '9876500003', 'hello@glowdist.example'],
      ['HomeNeeds Wholesale', 'HomeNeeds Ltd', '9876500004', 'supply@homeneeds.example'],
      ['Paper Plus Supplies', 'Paper Plus', '9876500005', 'care@paperplus.example'],
    ];
    for (const s of sups) {
      await pool.query('INSERT OR IGNORE INTO suppliers (name, company_name, phone, email) VALUES (?,?,?,?)', s);
    }
    const [catRows] = await pool.query('SELECT id, name FROM categories');
    const [supRows] = await pool.query('SELECT id, email FROM suppliers');
    const catId = Object.fromEntries(catRows.map((r) => [r.name, r.id]));
    const supId = Object.fromEntries(supRows.map((r) => [r.email, r.id]));
    const [[admin]] = await pool.query("SELECT id FROM users WHERE email = 'admin@smartbiz.com'");

    // name, sku, category, supplier#, brand, buy, sell, tax%, stock, min stock, expiry (days from today)
    const prods = [
      ['Basmati Rice 5kg', 'GRO-001', 'Groceries', 0, 'Daawat', 420, 495, 5, 40, 10, 300],
      ['Toor Dal 1kg', 'GRO-002', 'Groceries', 0, 'Tata Sampann', 120, 145, 5, 25, 10, 200],
      ['Sunflower Oil 1L', 'GRO-003', 'Groceries', 0, 'Fortune', 130, 155, 5, 30, 8, 180],
      ['Whole Wheat Atta 5kg', 'GRO-004', 'Groceries', 0, 'Aashirvaad', 210, 245, 5, 22, 8, 120],
      ['Sugar 1kg', 'GRO-005', 'Groceries', 0, 'Madhur', 42, 50, 5, 8, 15, 365],
      ['Iodised Salt 1kg', 'GRO-006', 'Groceries', 0, 'Tata', 18, 22, 0, 50, 10, 700],
      ['Cola 750ml', 'BEV-001', 'Beverages', 1, 'Thums Up', 30, 40, 12, 60, 20, 120],
      ['Orange Juice 1L', 'BEV-002', 'Beverages', 1, 'Real', 85, 105, 12, 6, 10, 10],
      ['Mineral Water 1L', 'BEV-003', 'Beverages', 1, 'Bisleri', 12, 20, 18, 100, 30, 400],
      ['Tea Powder 500g', 'BEV-004', 'Beverages', 1, 'Tata Tea', 190, 230, 5, 18, 8, 250],
      ['Milk 1L', 'BEV-005', 'Beverages', 1, 'Amul', 52, 60, 0, 0, 10, -2],
      ['Shampoo 200ml', 'PC-001', 'Personal Care', 2, 'Clinic Plus', 95, 125, 18, 22, 8, 500],
      ['Toothpaste 150g', 'PC-002', 'Personal Care', 2, 'Colgate', 62, 80, 18, 35, 10, 600],
      ['Soap Bar 100g', 'PC-003', 'Personal Care', 2, 'Dettol', 25, 35, 18, 80, 20, 700],
      ['Face Wash 100ml', 'PC-004', 'Personal Care', 2, 'Himalaya', 110, 145, 18, 4, 6, 20],
      ['Hand Sanitizer 500ml', 'PC-005', 'Personal Care', 2, 'Dettol', 140, 180, 18, 0, 5, 15],
      ['Dish Wash Liquid 500ml', 'HOU-001', 'Household', 3, 'Vim', 70, 95, 18, 28, 10, 400],
      ['Floor Cleaner 1L', 'HOU-002', 'Household', 3, 'Lizol', 105, 140, 18, 15, 6, 450],
      ['Detergent Powder 1kg', 'HOU-003', 'Household', 3, 'Surf Excel', 98, 125, 18, 9, 10, 500],
      ['Garbage Bags 30pk', 'HOU-004', 'Household', 3, 'Presto', 60, 85, 18, 40, 10, null],
      ['LED Bulb 9W', 'HOU-005', 'Household', 3, 'Philips', 70, 110, 12, 3, 10, null],
      ['Notebook A4 200pg', 'STA-001', 'Stationery', 4, 'Classmate', 40, 60, 12, 70, 20, null],
      ['Ball Pen Blue', 'STA-002', 'Stationery', 4, 'Reynolds', 5, 10, 12, 150, 50, null],
      ['Permanent Marker', 'STA-003', 'Stationery', 4, 'Camlin', 18, 30, 12, 45, 15, null],
      ['Stapler Medium', 'STA-004', 'Stationery', 4, 'Kangaro', 55, 85, 12, 12, 5, null],
    ];
    let n = 0;
    for (const [name, sku, cat, si, brand, buy, sell, tax, stock, min, days] of prods) {
      n += 1;
      const expiry = days === null
        ? 'NULL'
        : useMysql ? 'DATE_ADD(CURDATE(), INTERVAL ? DAY)' : "date('now','localtime',?)";
      const args = [name, sku, `890100${String(n).padStart(4, '0')}`, catId[cat], supId[sups[si][3]], brand, buy, sell, tax, min, min * 3];
      if (days !== null) args.push(useMysql ? days : `${days >= 0 ? '+' : ''}${days} days`);
      const [r] = await pool.query(
        `INSERT OR IGNORE INTO products (name, sku, barcode, category_id, supplier_id, brand, purchase_price, selling_price,
          tax_percentage, current_stock, min_stock_level, reorder_quantity, expiry_date)
         VALUES (?,?,?,?,?,?,?,?,?,0,?,?,${expiry})`, args);
      if (r.affectedRows === 1 && stock > 0) await changeStock(pool, r.insertId, stock, 'PURCHASE', admin.id, 'Opening stock');
    }
    const [[cashier]] = await pool.query("SELECT id FROM users WHERE email = 'cashier@smartbiz.com'");
    await seedDemoHistory(admin.id, cashier.id);
    await syncAlerts();
    console.log('Seeded 5 categories, 5 suppliers, 25 products and alerts');

    // ----- Demo sales across the last 7 months (runs once, so charts have data) -----
    const [[{ saleCount }]] = await pool.query('SELECT COUNT(*) AS saleCount FROM sales');
    if (saleCount === 0) {
      const [[cashier]] = await pool.query("SELECT id FROM users WHERE email = 'cashier@smartbiz.com'");
      const [prodRows] = await pool.query(
        "SELECT id, selling_price, purchase_price, tax_percentage FROM products WHERE status = 'ACTIVE'");
      const methods = ['CASH', 'CARD', 'UPI'];
      const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
      const now = new Date();
      let inv = 1000;
      let made = 0;
      for (let m = 6; m >= 0; m -= 1) {
        const base = new Date(now.getFullYear(), now.getMonth() - m, 1);
        const daysInMonth = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();
        const lastDay = m === 0 ? now.getDate() : daysInMonth; // current month: nothing in the future
        const salesCount = Math.max(Math.round((lastDay / daysInMonth) * 14), 4);
        for (let s = 0; s < salesCount; s += 1) {
          const day = Math.max(1, Math.round(((s + 0.5) / salesCount) * lastDay));
          const when = new Date(base.getFullYear(), base.getMonth(), day, rand(9, 20), rand(0, 59), rand(0, 59));
          if (when > now) continue;
          const itemCount = rand(1, 4);
          let subtotal = 0;
          let taxAmount = 0;
          const items = [];
          for (let i = 0; i < itemCount; i += 1) {
            const p = prodRows[rand(0, prodRows.length - 1)];
            const qty = rand(1, 4);
            const line = qty * p.selling_price;
            const tax = (line * p.tax_percentage) / 100;
            items.push({ id: p.id, qty, unit: p.selling_price, cost: p.purchase_price, taxPct: p.tax_percentage, line, tax });
            subtotal += line;
            taxAmount += tax;
          }
          const final = subtotal + taxAmount;
          inv += 1;
          made += 1;
          const [saleRes] = await pool.query(
            `INSERT INTO sales (invoice_number, cashier_id, subtotal, tax_amount, discount, final_amount,
               amount_paid, payment_method, payment_status, status, created_at)
             VALUES (?,?,?,?,0,?,?,?,'PAID','COMPLETED',?)`,
            [`INV-${String(inv).padStart(5, '0')}`, cashier.id, subtotal, taxAmount, final, final, methods[rand(0, 2)], when]);
          for (const it of items) {
            await pool.query(
              `INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, cost_price, tax_percentage, line_total)
               VALUES (?,?,?,?,?,?,?)`,
              [saleRes.insertId, it.id, it.qty, it.unit, it.cost, it.taxPct, it.line]);
          }
        }
      }
      console.log(`Seeded ${made} demo sales across the last 7 months`);
    }
  } catch (err) {
    console.error('Seed failed:', err.message);
  } finally {
    await pool.end();
  }
}

async function start() {
  if (process.argv[2] === 'seed') {
    console.error('Demo data seeding is disabled. Add real business data through SmartBiz.');
    process.exitCode = 1;
    return;
  }
  await initializeDatabase();
  await ensureTenantSchema(pool.query, useMysql);
  const [shops] = await pool.query('SELECT id, shop_type FROM shops');
  for (const shop of shops) await addDefaultCategories(pool.query, shop.id, shop.shop_type);
  const PORT = process.env.PORT || 5000;
  app.listen(PORT, () => {
    console.log(`SmartBiz API running on port ${PORT} using ${useMysql ? 'MySQL' : 'SQLite'}`);
    setTimeout(() => syncAlerts().catch((err) => console.error('Alert sync failed:', err.message)), 1000);
    setInterval(() => syncAlerts().catch((err) => console.error('Scheduled alert sync failed:', err.message)), 24 * 60 * 60 * 1000);
  });
}

start().catch((err) => {
  console.error('Database startup failed:', err.message);
  pool.end()
    .catch((closeError) => console.error('Database shutdown failed:', closeError.message))
    .finally(() => { process.exitCode = 1; });
});