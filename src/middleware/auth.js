
import jwt from 'jsonwebtoken';
import { pool } from '../config/db.js';

export async function requireAuth(req, res, next) {
  try {
    const authorization = req.headers.authorization || '';

    const token = authorization.startsWith('Bearer ')
      ? authorization.slice(7).trim()
      : '';

    if (!token) {
      return res.status(401).json({
        error: 'Authentication required'
      });
    }

    if (!process.env.JWT_SECRET) {
      console.error('JWT_SECRET is not configured');

      return res.status(500).json({
        error: 'Authentication service unavailable'
      });
    }

    const payload = jwt.verify(token, process.env.JWT_SECRET, {
      algorithms: ['HS256']
    });

    if (
      !payload ||
      typeof payload !== 'object' ||
      typeof payload.sub !== 'string'
    ) {
      return res.status(401).json({
        error: 'Invalid authentication token'
      });
    }

    if (payload.scope === '2fa_pending') {
      return res.status(401).json({
        error: '2FA verification required'
      });
    }

    const { rows } = await pool.query(
      `SELECT id, username, email, role, country_code,
              language, balance_sats, total_earned_sats,
              points, is_active, is_banned
       FROM users
       WHERE id = $1`,
      [payload.sub]
    );

    if (!rows[0] || !rows[0].is_active || rows[0].is_banned) {
      return res.status(403).json({
        error: 'Account disabled'
      });
    }

    req.user = rows[0];

    return next();
  } catch (error) {
    if (
      error.name !== 'JsonWebTokenError' &&
      error.name !== 'TokenExpiredError' &&
      error.name !== 'NotBeforeError'
    ) {
      return next(error);
    }

    return res.status(401).json({
      error: 'Invalid or expired token'
    });
  }
}

export const requireRole = (...roles) => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      error: 'Authentication required'
    });
  }

  if (!roles.includes(req.user.role)) {
    return res.status(403).json({
      error: 'Insufficient permissions'
    });
  }

  return next();
};

export async function checkMaintenanceMode(req, res, next) {
  try {
    const allowedPaths = [
      '/health',
      '/api/auth/register',
      '/api/auth/login',
      '/api/compliance/countries',
      '/api/mining/btc-price'
    ];

    if (
      allowedPaths.includes(req.path) ||
      req.path.startsWith('/api/admin')
    ) {
      return next();
    }

    const { rows } = await pool.query(
      `SELECT maintenance_mode
       FROM system_settings
       WHERE id = 1`
    );

    if (rows[0]?.maintenance_mode) {
      return res.status(503).json({
        error: 'Maintenance mode active'
      });
    }

    return next();
  } catch (error) {
    return next(error);
  }
}

