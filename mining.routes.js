import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { actionLimiter } from '../middleware/rateLimit.js';
import { creditUserBalance, processReferralBonus } from '../utils/accounting.js';
import { SUPPORTED_LANGUAGES } from '../utils/languages.js';

const router = Router();
let cachedBtcPrice = { usd: null, fetchedAt: 0 };

function computeAccrued(user, rate) {
  if (!user.mining_active || !user.last_mining_claim_at || Number(rate) <= 0) return 0;
  const hrs = Math.min(24, Math.max(0, Date.now() - new Date(user.last_mining_claim_at).getTime()) / 3600000);
  return Math.floor(hrs * Number(rate));
}

router.get('/btc-price', async (_req, res) => {
  const now = Date.now();
  if (cachedBtcPrice.usd && now - cachedBtcPrice.fetchedAt < 60_000) return res.json({ btcUsd: cachedBtcPrice.usd, cachedAt: new Date(cachedBtcPrice.fetchedAt).toISOString() });
  try {
    const resp = await fetch('https://api.coinbase.com/v2/prices/BTC-USD/spot');
    if (!resp.ok) throw new Error('Price error');
    const usd = Number((await resp.json())?.data?.amount);
    if (!Number.isFinite(usd) || usd <= 0) throw new Error('Invalid');
    cachedBtcPrice = { usd, fetchedAt: now };
    return res.json({ btcUsd: usd, cachedAt: new Date(now).toISOString() });
  } catch {
    if (cachedBtcPrice.usd) return res.json({ btcUsd: cachedBtcPrice.usd, stale: true });
    return res.status(503).json({ error: 'Live BTC price unavailable' });
  }
});

router.get('/dashboard', requireAuth, async (req, res) => {
  const [uRes, sRes, aRes, tRes, rRes, txRes, nRes] = await Promise.all([
    pool.query(`SELECT id, username, email, role, country_code, referral_code, balance_sats, locked_sats, total_earned_sats, ad_scale_count, points, daily_streak, vip_tier, vip_expires_at, avatar_frame, profile_bio, birth_date, two_factor_enabled, mining_active, mining_started_at, last_mining_claim_at, language, theme, notifications_enabled FROM users WHERE id = $1`, [req.user.id]),
    pool.query(`SELECT mining_reward_per_hour_sats FROM system_settings WHERE id = 1`),
    pool.query(`SELECT COUNT(*) FILTER (WHERE completed_at >= CURRENT_DATE)::INT AS ads_today, COUNT(*) FILTER (WHERE completed_at >= NOW() - INTERVAL '7 days')::INT AS ads_week, COUNT(*)::INT AS ads_total, COALESCE(SUM(reward_sats) FILTER (WHERE completed_at >= CURRENT_DATE),0)::BIGINT AS sats_today, COALESCE(SUM(reward_sats) FILTER (WHERE completed_at >= NOW() - INTERVAL '7 days'),0)::BIGINT AS sats_week, COALESCE(SUM(reward_sats),0)::BIGINT AS sats_total FROM ad_views WHERE user_id = $1 AND status = 'credited'`, [req.user.id]),
    pool.query(`SELECT COUNT(*)::INT AS tasks_done FROM task_submissions WHERE user_id = $1 AND status = 'approved'`, [req.user.id]),
    pool.query(`SELECT COUNT(*)::INT AS referrals_count FROM users WHERE referred_by_user_id = $1`, [req.user.id]),
    pool.query(`SELECT entry_type, amount_sats, balance_after_sats, description, created_at FROM ledger_entries WHERE user_id = $1 ORDER BY created_at DESC LIMIT 25`, [req.user.id]),
    pool.query(`SELECT id, type, title, message, txid, is_read, created_at FROM user_notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 15`, [req.user.id])
  ]);
  const user = uRes.rows[0], rate = Number(sRes.rows[0].mining_reward_per_hour_sats);
  res.json({
    user,
    mining: { active: user.mining_active, rewardPerHourSats: rate, pendingMiningSats: computeAccrued(user, rate), estimatedPerDaySats: rate * 24 },
    stats: { adsToday: aRes.rows[0].ads_today, adsWeek: aRes.rows[0].ads_week, adsTotal: aRes.rows[0].ads_total, adsTodaySats: aRes.rows[0].sats_today, adsWeekSats: aRes.rows[0].sats_week, adsTotalSats: aRes.rows[0].sats_total, tasksDone: tRes.rows[0].tasks_done, referralsCount: rRes.rows[0].referrals_count },
    recentTransactions: txRes.rows,
    notifications: nRes.rows
  });
});

router.post('/toggle', requireAuth, actionLimiter, async (req, res) => {
  const result = await withTransaction(async (client) => {
    const u = (await client.query(`SELECT mining_active, last_mining_claim_at FROM users WHERE id = $1 FOR UPDATE`, [req.user.id])).rows[0];
    const rate = Number((await client.query(`SELECT mining_reward_per_hour_sats FROM system_settings WHERE id = 1`)).rows[0].mining_reward_per_hour_sats);
    let settledSats = 0;
    if (u.mining_active) {
      settledSats = computeAccrued(u, rate);
      if (settledSats > 0) {
        await creditUserBalance(client, { userId: req.user.id, amountSats: settledSats, entryType: 'mining_reward', referenceType: 'mining', referenceId: req.user.id, description: 'Mining settlement' });
        await processReferralBonus(client, { earnerUserId: req.user.id, baseRewardSats: settledSats, sourceType: 'task', sourceId: req.user.id });
      }
    }
    const upd = (await client.query(`UPDATE users SET mining_active = $1, last_mining_claim_at = NOW(), updated_at = NOW() WHERE id = $2 RETURNING mining_active, balance_sats`, [!u.mining_active, req.user.id])).rows[0];
    return { miningActive: upd.mining_active, settledSats, balanceSats: upd.balance_sats };
  });
  res.json(result);
});

router.post('/claim', requireAuth, actionLimiter, async (req, res) => {
  try {
    const out = await withTransaction(async (client) => {
      const u = (await client.query(`SELECT mining_active, last_mining_claim_at FROM users WHERE id = $1 FOR UPDATE`, [req.user.id])).rows[0];
      if (!u.mining_active) throw new Error('PAUSED');
      const rate = Number((await client.query(`SELECT mining_reward_per_hour_sats FROM system_settings WHERE id = 1`)).rows[0].mining_reward_per_hour_sats);
      const rewardSats = computeAccrued(u, rate);
      if (rewardSats <= 0) throw new Error('EMPTY');
      const newBalance = await creditUserBalance(client, { userId: req.user.id, amountSats: rewardSats, entryType: 'mining_reward', referenceType: 'mining', referenceId: req.user.id, description: 'Claimed mining earnings' });
      await processReferralBonus(client, { earnerUserId: req.user.id, baseRewardSats: rewardSats, sourceType: 'task', sourceId: req.user.id });
      await client.query(`UPDATE users SET last_mining_claim_at = NOW(), updated_at = NOW() WHERE id = $1`, [req.user.id]);
      return { claimedSats: rewardSats, newBalance };
    });
    res.json(out);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.patch('/preferences', requireAuth, async (req, res) => {
  try {
    const d = z.object({ language: z.enum(SUPPORTED_LANGUAGES).optional(), theme: z.enum(['dark', 'light']).optional(), notificationsEnabled: z.boolean().optional() }).parse(req.body);
    const { rows } = await pool.query(`UPDATE users SET language = COALESCE($1, language), theme = COALESCE($2, theme), notifications_enabled = COALESCE($3, notifications_enabled), updated_at = NOW() WHERE id = $4 RETURNING language, theme, notifications_enabled`, [d.language ?? null, d.theme ?? null, d.notificationsEnabled ?? null, req.user.id]);
    res.json({ preferences: rows[0] });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

export default router;
