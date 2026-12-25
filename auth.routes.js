import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { z } from 'zod';
import { pool, withTransaction } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { authLimiter } from '../middleware/rateLimit.js';
import { DEFAULT_LANGUAGE, SUPPORTED_LANGUAGES } from '../utils/languages.js';
import { generateTotpSecret, buildOtpAuthUri, verifyTotpCode } from '../utils/totp.js';

const router = Router();
const registerSchema = z.object({
  username: z.string().min(3).max(32).regex(/^[a-zA-Z0-9_]+$/),
  email: z.string().email(),
  password: z.string().min(8).max(128),
  countryCode: z.string().length(2).toUpperCase().default('US'),
  language: z.enum(SUPPORTED_LANGUAGES).default(DEFAULT_LANGUAGE),
  ageConfirmed: z.literal(true),
  acceptedTerms: z.literal(true),
  referralCode: z.string().optional(),
  role: z.enum(['user', 'advertiser']).optional()
});

const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const signAccess = (u) => jwt.sign({ sub: u.id, role: u.role }, process.env.JWT_SECRET, { expiresIn: '15m' });
const signRefresh = (u) => jwt.sign({ sub: u.id, jti: crypto.randomUUID() }, process.env.JWT_REFRESH_SECRET, { expiresIn: '7d' });

async function storeRefresh(client, userId, token) {
  await client.query(`INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1,$2,$3)`, [
    userId, hashToken(token), new Date(Date.now() + 7 * 86400000)
  ]);
}

router.post('/register', authLimiter, async (req, res) => {
  try {
    const d = registerSchema.parse(req.body);
    const rule = await pool.query(`SELECT * FROM country_rules WHERE country_code = $1`, [d.countryCode]);
    if (rule.rows[0]?.service_status === 'blocked') return res.status(403).json({ error: `Unavailable in ${rule.rows[0].country_name}` });
    const hash = await bcrypt.hash(d.password, 12);
    const refCode = 'LAMA' + crypto.randomBytes(3).toString('hex').toUpperCase();

    const out = await withTransaction(async (client) => {
      let referredBy = null;
      if (d.referralCode) {
        const rr = await client.query(`SELECT id, last_login_ip FROM users WHERE referral_code = $1 AND is_active = TRUE AND is_banned = FALSE`, [d.referralCode.trim()]);
        if (rr.rowCount > 0 && String(rr.rows[0].last_login_ip || '') !== String(req.ip || '')) referredBy = rr.rows[0].id;
      }
      const ins = await client.query(
        `INSERT INTO users (username, email, password_hash, role, country_code, language, age_confirmed, terms_accepted_at, referral_code, referred_by_user_id, last_login_ip)
         VALUES ($1,$2,$3,$4,$5,$6,TRUE,NOW(),$7,$8,$9)
         RETURNING id, username, email, role, country_code, language, referral_code, balance_sats, total_earned_sats, created_at`,
        [d.username, d.email.toLowerCase(), hash, d.role || 'user', d.countryCode, d.language, refCode, referredBy, req.ip]
      );
      const user = ins.rows[0], accessToken = signAccess(user), refreshToken = signRefresh(user);
      await storeRefresh(client, user.id, refreshToken);
      return { user, accessToken, refreshToken };
    });
    res.status(201).json(out);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Username or email exists' });
    if (err.name === 'ZodError') return res.status(400).json({ error: err.errors });
    res.status(500).json({ error: 'Registration failed' });
  }
});

router.post('/login', authLimiter, async (req, res) => {
  try {
    const { email, password } = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(req.body);
    const { rows } = await pool.query(`SELECT * FROM users WHERE email = $1`, [email.toLowerCase()]);
    const u = rows[0];
    if (!u) return res.status(401).json({ error: 'Invalid credentials' });
    if (u.locked_until && new Date(u.locked_until) > new Date()) return res.status(423).json({ error: 'Account temporarily locked' });
    if (u.is_banned || !u.is_active) return res.status(403).json({ error: 'Account disabled' });

    if (!(await bcrypt.compare(password, u.password_hash))) {
      const att = u.failed_login_attempts + 1;
      await pool.query(`UPDATE users SET failed_login_attempts = $1, locked_until = $2 WHERE id = $3`, [att, att >= 5 ? new Date(Date.now() + 900000) : null, u.id]);
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    if (u.two_factor_enabled) {
      return res.json({ requires2fa: true, tempToken: jwt.sign({ sub: u.id, scope: '2fa_pending' }, process.env.JWT_SECRET, { expiresIn: '5m' }) });
    }

    const accessToken = signAccess(u), refreshToken = signRefresh(u);
    await withTransaction(async (client) => {
      await client.query(`UPDATE users SET failed_login_attempts = 0, locked_until = NULL, last_login_ip = $1, updated_at = NOW() WHERE id = $2`, [req.ip, u.id]);
      await storeRefresh(client, u.id, refreshToken);
    });
    res.json({ accessToken, refreshToken, user: { id: u.id, username: u.username, email: u.email, role: u.role, language: u.language || DEFAULT_LANGUAGE, referralCode: u.referral_code, balanceSats: u.balance_sats, totalEarnedSats: u.total_earned_sats } });
  } catch (err) {
    if (err.name === 'ZodError') return res.status(400).json({ error: err.errors });
    res.status(500).json({ error: 'Login failed' });
  }
});

router.post('/2fa/verify', authLimiter, async (req, res) => {
  try {
    const { tempToken, totpCode } = z.object({ tempToken: z.string().min(10), totpCode: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const payload = jwt.verify(tempToken, process.env.JWT_SECRET);
    if (payload.scope !== '2fa_pending') return res.status(401).json({ error: 'Invalid token scope' });
    const { rows } = await pool.query(`SELECT * FROM users WHERE id = $1`, [payload.sub]);
    const u = rows[0];
    if (!u || !u.two_factor_enabled || !verifyTotpCode(u.two_factor_secret, totpCode)) return res.status(401).json({ error: 'Invalid 2FA code' });
    const accessToken = signAccess(u), refreshToken = signRefresh(u);
    await withTransaction(async (client) => {
      await client.query(`UPDATE users SET failed_login_attempts = 0, locked_until = NULL, last_login_ip = $1, updated_at = NOW() WHERE id = $2`, [req.ip, u.id]);
      await storeRefresh(client, u.id, refreshToken);
    });
    res.json({ accessToken, refreshToken, user: { id: u.id, username: u.username, email: u.email, role: u.role, language: u.language || DEFAULT_LANGUAGE } });
  } catch { res.status(401).json({ error: 'Invalid or expired 2FA session' }); }
});

router.post('/2fa/setup', requireAuth, async (req, res) => {
  const secret = generateTotpSecret();
  await pool.query(`UPDATE users SET two_factor_secret = $1 WHERE id = $2`, [secret, req.user.id]);
  res.json({ secret, otpAuthUri: buildOtpAuthUri({ secret, email: req.user.email }) });
});

router.post('/2fa/enable', requireAuth, async (req, res) => {
  try {
    const { totpCode } = z.object({ totpCode: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const { rows } = await pool.query(`SELECT two_factor_secret FROM users WHERE id = $1`, [req.user.id]);
    if (!rows[0]?.two_factor_secret || !verifyTotpCode(rows[0].two_factor_secret, totpCode)) return res.status(400).json({ error: 'Invalid 6-digit code' });
    await withTransaction(async (client) => {
      await client.query(`UPDATE users SET two_factor_enabled = TRUE, updated_at = NOW() WHERE id = $1`, [req.user.id]);
      const ach = await client.query(`INSERT INTO user_achievements (user_id, achievement_code) VALUES ($1,'security_2fa') ON CONFLICT DO NOTHING RETURNING achievement_code`, [req.user.id]);
      if (ach.rowCount > 0) await client.query(`UPDATE users SET points = points + 150 WHERE id = $1`, [req.user.id]);
    });
    res.json({ ok: true, twoFactorEnabled: true });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.post('/2fa/disable', requireAuth, async (req, res) => {
  try {
    const { password, totpCode } = z.object({ password: z.string().min(1), totpCode: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const { rows } = await pool.query(`SELECT password_hash, two_factor_secret FROM users WHERE id = $1`, [req.user.id]);
    if (!rows[0] || !(await bcrypt.compare(password, rows[0].password_hash)) || !verifyTotpCode(rows[0].two_factor_secret, totpCode)) return res.status(401).json({ error: 'Invalid password or 2FA code' });
    await pool.query(`UPDATE users SET two_factor_enabled = FALSE, two_factor_secret = NULL WHERE id = $1`, [req.user.id]);
    res.json({ ok: true, twoFactorEnabled: false });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.post('/refresh', authLimiter, async (req, res) => {
  try {
    const { refreshToken } = z.object({ refreshToken: z.string().min(10) }).parse(req.body);
    const payload = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);
    const rotated = await withTransaction(async (client) => {
      const tr = await client.query(`SELECT rt.*, u.role, u.is_active, u.is_banned FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id WHERE rt.token_hash = $1 FOR UPDATE`, [hashToken(refreshToken)]);
      const r = tr.rows[0];
      if (!r || r.revoked || new Date(r.expires_at) <= new Date() || r.user_id !== payload.sub) throw new Error('INVALID');
      if (!r.is_active || r.is_banned) throw new Error('DISABLED');
      await client.query(`UPDATE refresh_tokens SET revoked = TRUE WHERE id = $1`, [r.id]);
      const nextA = signAccess({ id: r.user_id, role: r.role }), nextR = signRefresh({ id: r.user_id });
      await storeRefresh(client, r.user_id, nextR);
      return { accessToken: nextA, refreshToken: nextR };
    });
    res.json(rotated);
  } catch { res.status(401).json({ error: 'Invalid or expired refresh token' }); }
});

router.post('/logout', requireAuth, async (req, res) => {
  if (typeof req.body?.refreshToken === 'string') {
    await pool.query(`UPDATE refresh_tokens SET revoked = TRUE WHERE token_hash = $1 AND user_id = $2`, [hashToken(req.body.refreshToken), req.user.id]);
  }
  res.json({ ok: true });
});

router.post('/change-password', requireAuth, authLimiter, async (req, res) => {
  try {
    const { currentPassword, newPassword } = z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(8).max(128) }).parse(req.body);
    const { rows } = await pool.query(`SELECT password_hash FROM users WHERE id = $1`, [req.user.id]);
    if (!(await bcrypt.compare(currentPassword, rows[0].password_hash))) return res.status(401).json({ error: 'Incorrect current password' });
    const newHash = await bcrypt.hash(newPassword, 12);
    await withTransaction(async (client) => {
      await client.query(`UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2`, [newHash, req.user.id]);
      await client.query(`UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = $1`, [req.user.id]);
    });
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/me', requireAuth, async (req, res) => {
  const [uRes, lRes] = await Promise.all([
    pool.query(`SELECT id, username, email, role, country_code, language, referral_code, balance_sats, locked_sats, total_earned_sats, ad_scale_count, points, vip_tier, vip_expires_at, avatar_frame, two_factor_enabled, created_at FROM users WHERE id = $1`, [req.user.id]),
    pool.query(`SELECT entry_type, amount_sats, balance_after_sats, description, created_at FROM ledger_entries WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`, [req.user.id])
  ]);
  res.json({ user: uRes.rows[0], ledgerHistory: lRes.rows });
});

export default router;
