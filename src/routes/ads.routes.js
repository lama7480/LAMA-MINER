import { Router } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { pool, withTransaction } from '../config/db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { actionLimiter } from '../middleware/rateLimit.js';
import { creditUserBalance, processReferralBonus, recordPlatformRevenue } from '../utils/accounting.js';
import { createDepositInvoice, isBtcPayConfigured } from '../services/btcGateway.js';

const router = Router();

export async function cleanupExpiredAdSessions(client, userId = null) {
  const exp = await client.query(
    `SELECT id, ad_id, user_id, reserved_cost_sats FROM ad_views WHERE status = 'started' AND expires_at <= NOW() AND ($1::UUID IS NULL OR user_id = $1) FOR UPDATE`,
    [userId]
  );
  for (const r of exp.rows) {
    await client.query(`UPDATE ad_views SET status = 'expired' WHERE id = $1`, [r.id]);
    await client.query(`UPDATE ads SET reserved_sats = GREATEST(0, reserved_sats - $1) WHERE id = $2`, [r.reserved_cost_sats, r.ad_id]);
    await client.query(`UPDATE users SET ad_scale_count = GREATEST(0, ad_scale_count - 1), updated_at = NOW() WHERE id = $1`, [r.user_id]);
  }
  return exp.rowCount;
}

function verifyProviderSig(raw, sig, secret = process.env.AD_PROVIDER_SECRET) {
  if (!secret || typeof sig !== 'string') return false;
  const exp = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const rec = sig.replace(/^sha256=/, '').trim();
  if (exp.length !== rec.length || !/^[0-9a-fA-F]+$/.test(rec)) return false;
  return crypto.timingSafeEqual(Buffer.from(exp, 'hex'), Buffer.from(rec, 'hex'));
}

async function settleAdSession(client, { view, providerTxId = null }) {
  const rewardSats = Number(view.reward_sats);
  const [sRes, dRes] = await Promise.all([
    client.query(`SELECT max_daily_ad_reward_sats FROM system_settings WHERE id = 1`),
    client.query(`SELECT COALESCE(SUM(reward_sats),0)::BIGINT AS earned FROM ad_views WHERE user_id = $1 AND status = 'credited' AND completed_at >= CURRENT_DATE`, [view.user_id])
  ]);
  if (Number(dRes.rows[0].earned) + rewardSats > Number(sRes.rows[0].max_daily_ad_reward_sats)) throw new Error('DAILY_REWARD_LIMIT');
  await client.query(`UPDATE ad_views SET status = 'credited', completed_at = NOW(), reward_sats = $1, provider_tx_id = $2 WHERE id = $3`, [rewardSats, providerTxId, view.id]);
  await client.query(
    `UPDATE ads SET views_completed = views_completed + 1, reserved_sats = GREATEST(0, reserved_sats - $1), spent_sats = spent_sats + $1,
     status = CASE WHEN views_completed + 1 >= max_views OR spent_sats + $1 >= total_budget_sats THEN 'completed' ELSE status END WHERE id = $2`,
    [view.reserved_cost_sats, view.ad_id]
  );
  const scRes = await client.query(`UPDATE users SET ad_scale_count = GREATEST(0, ad_scale_count - 1), updated_at = NOW() WHERE id = $1 RETURNING ad_scale_count`, [view.user_id]);
  const newBalance = await creditUserBalance(client, { userId: view.user_id, amountSats: rewardSats, entryType: 'ad_reward', referenceType: 'ad', referenceId: view.ad_id, description: `Verified Ad: ${view.title}` });
  const refBonus = await processReferralBonus(client, { earnerUserId: view.user_id, baseRewardSats: rewardSats, sourceType: 'ad', sourceId: view.ad_id });
  return { rewardSats, newBalance, refBonus, adScaleCount: scRes.rows[0].ad_scale_count };
}

router.get('/', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, title, description, target_url, duration_seconds, reward_sats, views_completed, max_views, require_provider_verification, provider_name
     FROM ads WHERE status = 'active' AND payment_status = 'paid' AND views_completed < max_views
       AND (spent_sats + reserved_sats + advertiser_cost_per_view_sats) <= total_budget_sats ORDER BY reward_sats DESC`
  );
  res.json({ ads: rows });
});

async function startAdSession(req, res, specificAdId = null) {
  try {
    if (specificAdId && !/^[0-9a-fA-F-]{36}$/.test(specificAdId)) return res.status(400).json({ error: 'Invalid ad ID' });
    const out = await withTransaction(async (client) => {
      await cleanupExpiredAdSessions(client, req.user.id);
      const open = await client.query(`SELECT id FROM ad_views WHERE user_id = $1 AND status = 'started' FOR UPDATE`, [req.user.id]);
      if (open.rowCount > 0) throw new Error('SESSION_ALREADY_OPEN');
      const adRes = await client.query(
        `SELECT * FROM ads WHERE ($2::UUID IS NULL OR id = $2) AND status = 'active' AND payment_status = 'paid' AND advertiser_id <> $1
         AND views_completed < max_views AND (spent_sats + reserved_sats + advertiser_cost_per_view_sats) <= total_budget_sats
         ORDER BY reward_sats DESC, views_completed ASC LIMIT 1 FOR UPDATE`,
        [req.user.id, specificAdId]
      );
      const ad = adRes.rows[0];
      if (!ad) throw new Error('NO_ACTIVE_ADS');
      const cost = Number(ad.advertiser_cost_per_view_sats);
      await client.query(`UPDATE ads SET reserved_sats = reserved_sats + $1 WHERE id = $2`, [cost, ad.id]);
      const uRes = await client.query(`UPDATE users SET ad_scale_count = ad_scale_count + 1, updated_at = NOW() WHERE id = $1 RETURNING ad_scale_count`, [req.user.id]);
      const sRes = await client.query(`INSERT INTO ad_views (ad_id, user_id, reserved_cost_sats, ip_address, user_agent) VALUES ($1,$2,$3,$4,$5) RETURNING session_token, expires_at`, [ad.id, req.user.id, cost, req.ip, req.headers['user-agent'] || '']);
      return {
        ad: { id: ad.id, title: ad.title, description: ad.description, targetUrl: ad.target_url, durationSeconds: ad.duration_seconds, rewardSats: Number(ad.reward_sats), requireProviderVerification: ad.require_provider_verification },
        sessionToken: sRes.rows[0].session_token, durationSeconds: ad.duration_seconds, expiresAt: sRes.rows[0].expires_at, adScaleCount: uRes.rows[0].ad_scale_count
      };
    });
    res.json(out);
  } catch (err) {
    if (err.message === 'SESSION_ALREADY_OPEN') return res.status(409).json({ error: 'Finish or cancel your active ad session first' });
    if (err.message === 'NO_ACTIVE_ADS') return res.status(409).json({ error: 'No funded ad inventory available right now' });
    res.status(500).json({ error: 'Could not start ad session' });
  }
}

router.post('/mining/start', requireAuth, actionLimiter, (req, res) => startAdSession(req, res, null));
router.post('/:adId/start', requireAuth, actionLimiter, (req, res) => startAdSession(req, res, req.params.adId));

router.post('/mining/cancel', requireAuth, async (req, res) => {
  try {
    const { sessionToken } = z.object({ sessionToken: z.string().uuid() }).parse(req.body);
    const out = await withTransaction(async (client) => {
      const vRes = await client.query(`SELECT * FROM ad_views WHERE session_token = $1 AND user_id = $2 AND status = 'started' FOR UPDATE`, [sessionToken, req.user.id]);
      if (vRes.rowCount === 0) throw new Error('NOT_FOUND');
      const v = vRes.rows[0];
      await client.query(`UPDATE ad_views SET status = 'cancelled' WHERE id = $1`, [v.id]);
      await client.query(`UPDATE ads SET reserved_sats = GREATEST(0, reserved_sats - $1) WHERE id = $2`, [v.reserved_cost_sats, v.ad_id]);
      const uRes = await client.query(`UPDATE users SET ad_scale_count = GREATEST(0, ad_scale_count - 1), updated_at = NOW() WHERE id = $1 RETURNING ad_scale_count`, [req.user.id]);
      return { cancelled: true, adScaleCount: uRes.rows[0].ad_scale_count };
    });
    res.json(out);
  } catch { res.status(404).json({ error: 'Active session not found' }); }
});

router.get('/mining/status/:sessionToken', requireAuth, async (req, res) => {
  const { rows } = await pool.query(`SELECT av.status, av.reward_sats, av.completed_at, u.ad_scale_count, u.balance_sats FROM ad_views av JOIN users u ON u.id = av.user_id WHERE av.session_token = $1 AND av.user_id = $2`, [req.params.sessionToken, req.user.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Session not found' });
  res.json(rows[0]);
});

async function completeAdHandler(req, res) {
  try {
    const { sessionToken } = z.object({ sessionToken: z.string().uuid() }).parse(req.body);
    const result = await withTransaction(async (client) => {
      const vRes = await client.query(
        `SELECT av.*, a.duration_seconds, a.reward_sats, a.title, a.require_provider_verification FROM ad_views av JOIN ads a ON a.id = av.ad_id
         WHERE av.session_token = $1 AND av.user_id = $2 FOR UPDATE OF av, a`,
        [sessionToken, req.user.id]
      );
      const v = vRes.rows[0];
      if (!v || v.status !== 'started') throw new Error('INVALID_SESSION');
      if (new Date(v.expires_at) <= new Date()) throw new Error('EXPIRED');
      if (v.require_provider_verification) throw new Error('POSTBACK_REQUIRED');
      if ((Date.now() - new Date(v.started_at).getTime()) / 1000 < v.duration_seconds) throw new Error('TOO_FAST');
      return settleAdSession(client, { view: v });
    });
    res.json(result);
  } catch (err) {
    if (err.message === 'INVALID_SESSION') return res.status(400).json({ error: 'Invalid or already used session' });
    if (err.message === 'EXPIRED') return res.status(410).json({ error: 'Ad session expired' });
    if (err.message === 'POSTBACK_REQUIRED') return res.status(403).json({ error: 'Waiting for ad provider S2S verification' });
    if (err.message === 'TOO_FAST') return res.status(400).json({ error: 'Minimum viewing time not met' });
    if (err.message === 'DAILY_REWARD_LIMIT') return res.status(429).json({ error: 'Daily ad reward limit reached' });
    res.status(500).json({ error: 'Could not complete ad' });
  }
}

router.post('/mining/complete', requireAuth, actionLimiter, completeAdHandler);
router.post('/:adId/complete', requireAuth, actionLimiter, completeAdHandler);

router.post('/provider/postback', async (req, res) => {
  try {
    if (!process.env.AD_PROVIDER_SECRET) return res.status(503).json({ error: 'Ad provider secret not configured' });
    if (!verifyProviderSig(JSON.stringify(req.body || {}), req.headers['x-ad-signature'])) return res.status(401).json({ error: 'Invalid provider signature' });
    const { sessionToken, providerTxId } = z.object({ sessionToken: z.string().uuid(), providerTxId: z.string().min(4).max(120), completed: z.literal(true) }).parse(req.body);
    const out = await withTransaction(async (client) => {
      const dup = await client.query(`SELECT id FROM ad_views WHERE provider_tx_id = $1`, [providerTxId]);
      if (dup.rowCount > 0) return { duplicate: true };
      const vRes = await client.query(`SELECT av.*, a.reward_sats, a.title FROM ad_views av JOIN ads a ON a.id = av.ad_id WHERE av.session_token = $1 FOR UPDATE OF av, a`, [sessionToken]);
      const v = vRes.rows[0];
      if (!v || v.status !== 'started') throw new Error('INVALID_SESSION');
      return settleAdSession(client, { view: v, providerTxId });
    });
    res.json(out);
  } catch (err) {
    if (err.message === 'INVALID_SESSION') return res.status(400).json({ error: 'Session not open' });
    res.status(400).json({ error: err.message });
  }
});

router.post('/campaigns', requireAuth, requireRole('advertiser', 'admin'), async (req, res) => {
  try {
    const d = z.object({
      title: z.string().min(3).max(140), description: z.string().min(5), targetUrl: z.string().url(),
      durationSeconds: z.number().int().min(5).max(120), rewardSats: z.number().int().min(10),
      costPerViewSats: z.number().int().min(20), maxViews: z.number().int().min(10),
      requireProviderVerification: z.boolean().default(false), providerName: z.string().max(40).optional(),
      operatingCostSats: z.number().int().min(0).default(0), paymentFeeSats: z.number().int().min(0).default(0),
      paymentMode: z.enum(['btcpay', 'admin_settled']).default('btcpay')
    }).parse(req.body);
    if (d.costPerViewSats < d.rewardSats) return res.status(400).json({ error: 'costPerViewSats must be >= rewardSats' });
    if (d.paymentMode === 'admin_settled' && req.user.role !== 'admin') return res.status(403).json({ error: 'Admin role required' });
    if (d.paymentMode === 'btcpay' && !isBtcPayConfigured()) return res.status(503).json({ error: 'BTCPay Server not configured' });
    const totalBudgetSats = d.costPerViewSats * d.maxViews;
    const isAdmin = d.paymentMode === 'admin_settled';
    const created = await withTransaction(async (client) => {
      const adRes = await client.query(
        `INSERT INTO ads (advertiser_id, title, description, target_url, duration_seconds, reward_sats, advertiser_cost_per_view_sats, total_budget_sats, max_views, require_provider_verification, provider_name, payment_status, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [req.user.id, d.title, d.description, d.targetUrl, d.durationSeconds, d.rewardSats, d.costPerViewSats, totalBudgetSats, d.maxViews, d.requireProviderVerification, d.providerName || null, isAdmin ? 'paid' : 'pending_payment', isAdmin ? 'active' : 'awaiting_payment']
      );
      const ad = adRes.rows[0];
      if (isAdmin) {
        const split = await recordPlatformRevenue(client, { sourceType: 'ad_campaign', referenceId: ad.id, grossSats: totalBudgetSats, operatingCostSats: d.operatingCostSats, paymentFeeSats: d.paymentFeeSats, notes: `Funded Ad: ${d.title}` });
        return { ad, split };
      }
      const inv = await createDepositInvoice({ amountSats: totalBudgetSats, userId: req.user.id, orderId: `ADCAMP-${ad.id.slice(0, 8)}`, redirectUrl: process.env.APP_PUBLIC_URL });
      const upd = await client.query(`UPDATE ads SET btcpay_invoice_id = $1, checkout_link = $2 WHERE id = $3 RETURNING *`, [inv.id, inv.checkoutLink, ad.id]);
      return { ad: upd.rows[0], checkoutLink: inv.checkoutLink, split: null };
    });
    res.status(201).json(created);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/campaigns/mine', requireAuth, requireRole('advertiser', 'admin'), async (req, res) => {
  const { rows } = await pool.query(`SELECT id, title, payment_status, status, views_completed, max_views, reserved_sats, spent_sats, total_budget_sats, created_at FROM ads WHERE advertiser_id = $1 ORDER BY created_at DESC`, [req.user.id]);
  res.json({ campaigns: rows });
});

router.patch('/campaigns/:adId/status', requireAuth, requireRole('advertiser', 'admin'), async (req, res) => {
  try {
    const { status } = z.object({ status: z.enum(['active', 'paused']) }).parse(req.body);
    const { rows } = await pool.query(`UPDATE ads SET status = $1 WHERE id = $2 AND advertiser_id = $3 AND payment_status = 'paid' AND status IN ('active','paused') RETURNING id, status`, [status, req.params.adId, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Campaign not found' });
    res.json({ campaign: rows[0] });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

export default router;
