import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();
export const SHARE_PLATFORMS = ['facebook','instagram','tiktok','youtube','telegram','x','whatsapp','discord','reddit','pinterest','linkedin','threads','snapchat','sms','messenger'];

router.get('/', requireAuth, async (req, res) => {
  const [uRes, sRes, eRes, iRes, hRes, shRes] = await Promise.all([
    pool.query(`SELECT referral_code FROM users WHERE id = $1`, [req.user.id]),
    pool.query(`SELECT COUNT(*)::INT AS invited_count FROM users WHERE referred_by_user_id = $1`, [req.user.id]),
    pool.query(`SELECT COALESCE(SUM(commission_sats),0)::BIGINT AS total FROM referral_commissions WHERE referrer_id = $1`, [req.user.id]),
    pool.query(`SELECT username, country_code, created_at FROM users WHERE referred_by_user_id = $1 ORDER BY created_at DESC LIMIT 50`, [req.user.id]),
    pool.query(`SELECT rc.source_type, rc.base_reward_sats, rc.commission_sats, rc.created_at, u.username AS referred_username FROM referral_commissions rc JOIN users u ON u.id = rc.referred_user_id WHERE rc.referrer_id = $1 ORDER BY rc.created_at DESC LIMIT 50`, [req.user.id]),
    pool.query(`SELECT platform, COUNT(*)::INT AS count FROM referral_shares WHERE user_id = $1 GROUP BY platform`, [req.user.id])
  ]);
  res.json({ referralCode: uRes.rows[0].referral_code, invitedCount: sRes.rows[0].invited_count, totalCommissionSats: eRes.rows[0].total, invitedUsers: iRes.rows, history: hRes.rows, sharesByPlatform: shRes.rows });
});

router.post('/track-share', requireAuth, async (req, res) => {
  try {
    const { platform } = z.object({ platform: z.enum(SHARE_PLATFORMS) }).parse(req.body);
    await pool.query(`INSERT INTO referral_shares (user_id, platform) VALUES ($1,$2)`, [req.user.id, platform]);
    res.status(201).json({ ok: true, platform });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

export default router;
