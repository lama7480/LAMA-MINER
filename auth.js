import jwt from 'jsonwebtoken';
import { pool } from '../config/db.js';

export async function requireAuth(req, res, next) {
  try {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Authentication required' });
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.scope === '2fa_pending') return res.status(401).json({ error: '2FA verification required' });
    const { rows } = await pool.query(`SELECT id, username, email, role, is_active, is_banned FROM users WHERE id = $1`, [payload.sub]);
    const user = rows[0];
    if (!user || !user.is_active || user.is_banned) return res.status(403).json({ error: 'Account disabled' });
    req.user = user;
    next();
  } catch { return res.status(401).json({ error: 'Invalid or expired token' }); }
}

export function requireRole(...roles) {
  return (req, res, next) => (!req.user || !roles.includes(req.user.role)) ? res.status(403).json({ error: 'Insufficient permissions' }) : next();
}

export async function checkMaintenanceMode(req, res, next) {
  try {
    const open = ['/health', '/api/auth/login', '/api/auth/refresh', '/api/auth/2fa/verify', '/api/compliance/countries', '/api/mining/btc-price'];
    if (open.includes(req.path) || req.path.startsWith('/api/admin')) return next();
    const { rows } = await pool.query(`SELECT maintenance_mode FROM system_settings WHERE id = 1`);
    if (rows[0]?.maintenance_mode) return res.status(503).json({ error: 'Maintenance mode active' });
    next();
  } catch (err) { next(err); }
}
