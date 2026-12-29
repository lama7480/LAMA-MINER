import { Router } from 'express';
import { pool } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();

export const WORLD_COUNTRIES = [
  { code:'GE',name:'Georgia' },
  { code:'US',name:'United States' },
  { code:'GB',name:'United Kingdom' },
  { code:'DE',name:'Germany' },
  { code:'FR',name:'France' },
  { code:'ES',name:'Spain' },
  { code:'IT',name:'Italy' },
  { code:'GR',name:'Greece' },
  { code:'TR',name:'Turkey' },
  { code:'UA',name:'Ukraine' },
  { code:'CA',name:'Canada' },
  { code:'AU',name:'Australia' },
  { code:'BR',name:'Brazil' },
  { code:'JP',name:'Japan' },
  { code:'IN',name:'India' },
  { code:'OTHER',name:'Other Country' }
];

router.get('/countries', async (_req, res) => {
  const { rows } = await pool.query(`SELECT * FROM country_rules ORDER BY country_name ASC`);
  res.json({
    countries: WORLD_COUNTRIES,
    rulesByCode: Object.fromEntries(rows.map((r) => [r.country_code, r]))
  });
});

router.get('/status', async (req, res) => {
  const code = String(req.query.country || 'US').toUpperCase().slice(0, 2);
  const { rows } = await pool.query(`SELECT * FROM country_rules WHERE country_code = $1`, [code]);
  res.json({
    rule: rows[0] || {
      country_code: code,
      country_name: code,
      service_status: 'allowed',
      min_age: 18,
      local_notice: 'Users must comply with local crypto & tax laws.'
    }
  });
});

router.get('/my-status', requireAuth, async (req, res) => {
  const u = (await pool.query(
    `SELECT country_code, age_confirmed, terms_accepted_at FROM users WHERE id = $1`,
    [req.user.id]
  )).rows[0];

  const r = (await pool.query(
    `SELECT * FROM country_rules WHERE country_code = $1`,
    [u?.country_code || 'US']
  )).rows[0];

  res.json({
    userCompliance: u,
    rule: r || {
      country_code: u?.country_code || 'US',
      service_status: 'allowed',
      min_age: 18,
      local_notice: 'Local compliance applies.'
    }
  });
});

export default router;
