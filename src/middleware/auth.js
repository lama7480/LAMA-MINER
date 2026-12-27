
import jwt from 'jsonwebtoken';
import { pool } from '../config/db.js';

export async function requireAuth(req, res, next) {
  try {
    const token = (req.headers.authorization || '').startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : '';

    if (!token) return res.status(401).json({ error: 'Authentication required' });

    const payload = jwt.verify(token, process.env.JWT_SECRET);

    if (payload.scope === '2fa_pending')
      return res.status(401).json({ error: '2FA verification required' });

    const { rows } = await pool.query(
      'SELECT id, username, email, role, country_code, language, balance_sats, total_earned_sats, points, is_active, is_banned FROM users WHERE id=$1',
      [payload.sub]
    );

    if (!rows[0] || !rows[0].is_active || rows[0].is_banned)
      return res.status(403).json({ error: 'Account disabled' });

    req.user = rows[0];
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

export const requireRole = (...roles) => (req, res, next) =>
  req.user && roles.includes(req.user.role)
    ? next()
    : res.status(403).json({ error: 'Insufficient permissions' });

export async function checkMaintenanceMode(req, res, next) {
  try {
    if (
      ['/health', '/api/auth/register', '/api/auth/login',
       '/api/compliance/countries', '/api/mining/btc-price'].includes(req.path)
      || req.path.startsWith('/api/admin')
    ) return next();

    const { rows } = await pool.query(
      'SELECT maintenance_mode FROM system_settings WHERE id=1'
    );

    if (rows[0]?.maintenance_mode)
      return res.status(503).json({ error: 'Maintenance mode active' });

    next();
  } catch (e) {
    next(e);
  }
}
