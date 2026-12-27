
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { z } from 'zod';
import { pool } from '../config/db.js';
import { authLimiter } from '../middleware/limits.js';
import { requireAuth } from '../middleware/auth.js';
import { generateTotpSecret, buildOtpAuthUri, verifyTotpCode } from '../lib/totp.js';

const r = Router();

const reg = z.object({
  username: z.string().min(3).max(40).regex(/^[a-zA-Z0-9_]+$/),
  email: z.string().email().max(255),
  password: z.string().min(10).max(200),
  countryCode: z.string().length(2).default('GR'),
  language: z.string().max(10).default('en'),
  referralCode: z.string().max(24).optional(),
  ageConfirmed: z.literal(true),
  termsAccepted: z.literal(true)
});

const issue = (u) => ({
  accessToken: jwt.sign({ sub: u.id }, process.env.JWT_SECRET, { expiresIn: '15m' }),
  refreshToken: jwt.sign({ sub: u.id, type: 'refresh' }, process.env.JWT_REFRESH_SECRET, { expiresIn: '30d' })
});

r.post('/register', authLimiter, async (req, res, next) => {
  try {
    const d = reg.parse(req.body);
    const c = d.countryCode.toUpperCase();
    const cr = await pool.query('SELECT service_status FROM country_rules WHERE country_code=$1', [c]);

    if (cr.rows[0]?.service_status === 'blocked')
      return res.status(403).json({ error: 'Service unavailable in this country' });

    let ref = null;
    if (d.referralCode) {
      const q = await pool.query('SELECT id FROM users WHERE referral_code=$1', [d.referralCode]);
      ref = q.rows[0]?.id || null;
    }

    const hash = await bcrypt.hash(d.password, 12);
    const code = 'LM' + crypto.randomBytes(6).toString('hex').toUpperCase();

    const q = await pool.query(
      `INSERT INTO users(username,email,password_hash,country_code,language,referral_code,referred_by_user_id,age_confirmed,terms_accepted_at)
       VALUES($1,lower($2),$3,$4,$5,$6,$7,true,NOW())
       RETURNING id,username,email,role,balance_sats,total_earned_sats`,
      [d.username, d.email, hash, c, d.language, code, ref]
    );

    res.status(201).json({ user: q.rows[0], ...issue(q.rows[0]) });
  } catch (e) {
    if (e.code === '23505')
      return res.status(409).json({ error: 'Username or email already exists' });
    next(e);
  }
});

r.post('/login', authLimiter, async (req, res, next) => {
  try {
    const email = String(req.body.email || '').toLowerCase();
    const password = String(req.body.password || '');
    const q = await pool.query('SELECT * FROM users WHERE email=$1', [email]);
    const u = q.rows[0];

    if (!u || !await bcrypt.compare(password, u.password_hash))
      return res.status(401).json({ error: 'Invalid email or password' });

    if (!u.is_active || u.is_banned)
      return res.status(403).json({ error: 'Account disabled' });

    await pool.query('UPDATE users SET last_login_ip=$1,updated_at=NOW() WHERE id=$2', [req.ip, u.id]);

    if (u.two_factor_enabled)
      return res.json({
        twoFactorRequired: true,
        pendingToken: jwt.sign({ sub: u.id, scope: '2fa_pending' }, process.env.JWT_SECRET, { expiresIn: '5m' })
      });

    res.json({
      user: { id: u.id, username: u.username, email: u.email, role: u.role, balance_sats: u.balance_sats },
      ...issue(u)
    });
  } catch (e) {
    next(e);
  }
});

r.post('/refresh', async (req, res) => {
  try {
    const p = jwt.verify(String(req.body.refreshToken || ''), process.env.JWT_REFRESH_SECRET);
    if (p.type !== 'refresh') throw new Error();

    const q = await pool.query(
      'SELECT id,username,email,role FROM users WHERE id=$1 AND is_active=true AND is_banned=false',
      [p.sub]
    );

    if (!q.rows[0]) throw new Error();
    res.json(issue(q.rows[0]));
  } catch {
    return res.status(401).json({ error: 'Invalid refresh token' });
  }
});

r.get('/me', requireAuth, async (req, res) => res.json({ user: req.user }));

r.post('/2fa/verify', authLimiter, async (req, res) => {
  try {
    const p = jwt.verify(String(req.body.pendingToken || ''), process.env.JWT_SECRET);
    if (p.scope !== '2fa_pending') throw new Error();

    const q = await pool.query(
      'SELECT id,username,email,role,two_factor_secret FROM users WHERE id=$1 AND is_active=true AND is_banned=false',
      [p.sub]
    );

    const u = q.rows[0];

    if (!u?.two_factor_secret || !verifyTotpCode(u.two_factor_secret, String(req.body.code || '')))
      return res.status(401).json({ error: 'Invalid authentication code' });

    res.json({
      user: { id: u.id, username: u.username, email: u.email, role: u.role },
      ...issue(u)
    });
  } catch {
    return res.status(401).json({ error: 'Invalid or expired 2FA request' });
  }
});

r.post('/2fa/setup', requireAuth, async (req, res, next) => {
  try {
    const secret = generateTotpSecret();
    await pool.query('UPDATE users SET two_factor_secret=$1,two_factor_enabled=false WHERE id=$2', [secret, req.user.id]);
    const q = await pool.query('SELECT email FROM users WHERE id=$1', [req.user.id]);

    res.json({
      secret,
      otpauthUri: buildOtpAuthUri({ secret, email: q.rows[0].email })
    });
  } catch (e) {
    next(e);
  }
});

r.post('/2fa/enable', requireAuth, async (req, res, next) => {
  try {
    const q = await pool.query('SELECT two_factor_secret FROM users WHERE id=$1', [req.user.id]);

    if (!q.rows[0]?.two_factor_secret || !verifyTotpCode(q.rows[0].two_factor_secret, String(req.body.code || '')))
      return res.status(400).json({ error: 'Invalid authentication code' });

    await pool.query('UPDATE users SET two_factor_enabled=true WHERE id=$1', [req.user.id]);
    res.json({ twoFactorEnabled: true });
  } catch (e) {
    next(e);
  }
});

r.post('/2fa/disable', requireAuth, async (req, res, next) => {
  try {
    const q = await pool.query('SELECT two_factor_secret FROM users WHERE id=$1', [req.user.id]);

    if (!q.rows[0]?.two_factor_secret || !verifyTotpCode(q.rows[0].two_factor_secret, String(req.body.code || '')))
      return res.status(400).json({ error: 'Invalid authentication code' });

    await pool.query('UPDATE users SET two_factor_enabled=false,two_factor_secret=NULL WHERE id=$1', [req.user.id]);
    res.json({ twoFactorEnabled: false });
  } catch (e) {
    next(e);
  }
});

export default r;
