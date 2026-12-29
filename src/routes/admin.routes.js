import { Router } from 'express';
import { z } from 'zod';
import crypto from 'crypto';
import { pool, withTransaction } from '../config/db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { creditUserBalance, processReferralBonus, recordPlatformRevenue } from '../utils/accounting.js';
import { createOnChainPayout, isBtcPayConfigured } from '../services/btcGateway.js';
import { MEDIA_TYPES } from './media.routes.js';

const router = Router();
router.use(requireAuth, requireRole('admin'));

async function writeAudit(client, { adminId, action, targetUserId = null, previousValue = null, newValue = null, reason, ip }) {
  await client.query(`INSERT INTO admin_audit_logs (admin_id, action, target_user_id, previous_value, new_value, reason, ip_address) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [adminId, action, targetUserId, previousValue, newValue, reason, ip]);
}

router.get('/dashboard', async (_req, res) => {
  const [f, u, w, t, a, n] = await Promise.all([
    pool.query(`SELECT * FROM platform_pool_state WHERE id = 1`),
    pool.query(`SELECT COUNT(*)::INT AS c FROM users`),
    pool.query(`SELECT COUNT(*)::INT AS c FROM withdrawals WHERE status = 'pending_review'`),
    pool.query(`SELECT COUNT(*)::INT AS c FROM task_submissions WHERE status = 'pending'`),
    pool.query(`SELECT COUNT(*)::INT AS c FROM ads WHERE status = 'active'`),
    pool.query(`SELECT COUNT(*)::INT AS c FROM admin_notifications WHERE is_read = FALSE`)
  ]);
  res.json({ finances: f.rows[0], totalUsers: u.rows[0].c, pendingWithdrawals: w.rows[0].c, pendingTasks: t.rows[0].c, activeAds: a.rows[0].c, unreadNotifications: n.rows[0].c });
});

router.get('/notifications', async (_req, res) => {
  const [l, u] = await Promise.all([pool.query(`SELECT * FROM admin_notifications ORDER BY created_at DESC LIMIT 50`), pool.query(`SELECT COUNT(*)::INT AS c FROM admin_notifications WHERE is_read = FALSE`)]);
  res.json({ notifications: l.rows, unreadCount: u.rows[0].c });
});

router.post('/notifications/mark-read', async (_req, res) => { await pool.query(`UPDATE admin_notifications SET is_read = TRUE WHERE is_read = FALSE`); res.json({ ok: true }); });

router.get('/users', async (req, res) => {
  const q = typeof req.query.search === 'string' ? `%${req.query.search.trim()}%` : '%';
  res.json({ users: (await pool.query(`SELECT id, username, email, role, country_code, language, points, vip_tier, balance_sats, locked_sats, total_earned_sats, is_active, is_banned, created_at FROM users WHERE username ILIKE $1 OR email ILIKE $1 ORDER BY created_at DESC LIMIT 100`, [q])).rows });
});

router.post('/users/:userId/ban', async (req, res) => {
  try {
    const { isBanned, reason } = z.object({ isBanned: z.boolean(), reason: z.string().min(3) }).parse(req.body);
    const updated = await withTransaction(async (client) => {
      const prev = await client.query(`SELECT is_banned FROM users WHERE id = $1 FOR UPDATE`, [req.params.userId]);
      if (!prev.rowCount) throw new Error('USER_NOT_FOUND');
      const { rows } = await client.query(`UPDATE users SET is_banned = $1, updated_at = NOW() WHERE id = $2 RETURNING id, username, is_banned`, [isBanned, req.params.userId]);
      if (isBanned) await client.query(`UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = $1`, [req.params.userId]);
      await writeAudit(client, { adminId: req.user.id, action: isBanned ? 'BAN_USER' : 'UNBAN_USER', targetUserId: req.params.userId, previousValue: prev.rows[0], newValue: { isBanned }, reason, ip: req.ip });
      return rows[0];
    });
    res.json({ user: updated });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.post('/users/:userId/adjust-balance', async (req, res) => {
  try {
    const { deltaSats, reason } = z.object({ deltaSats: z.number().int().refine(v => v !== 0), reason: z.string().min(4) }).parse(req.body);
    const newBalance = await withTransaction(async (client) => {
      const prev = Number((await client.query(`SELECT balance_sats FROM users WHERE id = $1 FOR UPDATE`, [req.params.userId])).rows[0]?.balance_sats ?? -1);
      if (prev < 0) throw new Error('USER_NOT_FOUND');
      const next = prev + deltaSats; if (next < 0) throw new Error('NEGATIVE_BALANCE');
      await client.query(`UPDATE users SET balance_sats = $1, updated_at = NOW() WHERE id = $2`, [next, req.params.userId]);
      await client.query(`INSERT INTO ledger_entries (user_id, entry_type, amount_sats, balance_after_sats, reference_type, reference_id, description) VALUES ($1,'admin_adjustment',$2,$3,'admin',$4,$5)`, [req.params.userId, deltaSats, next, req.user.id, reason]);
      await writeAudit(client, { adminId: req.user.id, action: 'ADJUST_BALANCE', targetUserId: req.params.userId, previousValue: { balanceSats: prev }, newValue: { balanceSats: next }, reason, ip: req.ip });
      return next;
    });
    res.json({ newBalance });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/withdrawals', async (req, res) => {
  const st = typeof req.query.status === 'string' ? req.query.status : null;
  res.json({ withdrawals: (await pool.query(`SELECT w.*, u.username, u.email, u.vip_tier FROM withdrawals w JOIN users u ON u.id = w.user_id WHERE ($1::TEXT IS NULL OR w.status = $1) ORDER BY w.created_at DESC LIMIT 100`, [st])).rows });
});

router.post('/withdrawals/:id/review', async (req, res) => {
  try {
    const { decision, mode, txid, reason } = z.object({ decision: z.enum(['completed', 'rejected']), mode: z.enum(['manual', 'btcpay']).default('manual'), txid: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(), reason: z.string().min(3) }).parse(req.body);
    const updated = await withTransaction(async (client) => {
      const wd = (await client.query(`SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
      if (!wd || wd.status !== 'pending_review') throw new Error('INVALID_WITHDRAWAL');
      let out;
      if (decision === 'completed') {
        let finalTx = txid || null, payoutId = null, nextSt = 'completed';
        if (mode === 'btcpay') {
          if (!isBtcPayConfigured()) throw new Error('BTCPAY_NOT_CONFIGURED');
          payoutId = (await createOnChainPayout({ destination: wd.btc_address, amountSats: Number(wd.amount_sats), withdrawalId: wd.id })).id;
          nextSt = 'processing';
        } else if (!finalTx) throw new Error('TXID_REQUIRED');
        await client.query(`UPDATE users SET locked_sats = locked_sats - $1 WHERE id = $2`, [wd.total_deducted_sats, wd.user_id]);
        out = (await client.query(`UPDATE withdrawals SET status = $1, txid = $2, btcpay_payout_id = $3, reviewed_by_admin_id = $4, updated_at = NOW() WHERE id = $5 RETURNING *`, [nextSt, finalTx, payoutId, req.user.id, wd.id])).rows[0];
        await client.query(`INSERT INTO user_notifications (user_id, type, title, message, txid) VALUES ($1,'withdrawal_approved',$2,$3,$4)`, [wd.user_id, nextSt === 'completed' ? 'BTC Withdrawal Sent!' : 'BTC Withdrawal Processing', `Approved ${wd.amount_sats} SAT`, finalTx]);
      } else {
        const curBal = Number((await client.query(`SELECT balance_sats FROM users WHERE id = $1 FOR UPDATE`, [wd.user_id])).rows[0].balance_sats);
        const newBal = curBal + Number(wd.total_deducted_sats);
        await client.query(`UPDATE users SET balance_sats = $1, locked_sats = locked_sats - $2 WHERE id = $3`, [newBal, wd.total_deducted_sats, wd.user_id]);
        await client.query(`INSERT INTO ledger_entries (user_id, entry_type, amount_sats, balance_after_sats, reference_type, reference_id, description) VALUES ($1,'withdrawal_refund',$2,$3,'withdrawal',$4,$5)`, [wd.user_id, wd.total_deducted_sats, newBal, wd.id, `Refunded: ${reason}`]);
        out = (await client.query(`UPDATE withdrawals SET status = 'rejected', rejection_reason = $1, reviewed_by_admin_id = $2, updated_at = NOW() WHERE id = $3 RETURNING *`, [reason, req.user.id, wd.id])).rows[0];
        await client.query(`INSERT INTO user_notifications (user_id, type, title, message) VALUES ($1,'withdrawal_rejected','BTC Withdrawal Rejected & Refunded',$2)`, [wd.user_id, `Rejected & refunded: ${reason}`]);
      }
      await writeAudit(client, { adminId: req.user.id, action: `WITHDRAWAL_${decision.toUpperCase()}`, targetUserId: wd.user_id, previousValue: { status: wd.status }, newValue: { status: out.status, txid: out.txid }, reason, ip: req.ip });
      return out;
    });
    res.json({ withdrawal: updated });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/ads', async (_req, res) => { res.json({ ads: (await pool.query(`SELECT a.*, u.username AS advertiser_username FROM ads a JOIN users u ON u.id = a.advertiser_id ORDER BY a.created_at DESC LIMIT 100`)).rows }); });

router.patch('/ads/:id/status', async (req, res) => {
  try {
    const { status, reason } = z.object({ status: z.enum(['active', 'paused', 'rejected']), reason: z.string().min(3) }).parse(req.body);
    const upd = await withTransaction(async (client) => {
      const prev = await client.query(`SELECT status, advertiser_id FROM ads WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!prev.rowCount) throw new Error('AD_NOT_FOUND');
      const { rows } = await client.query(`UPDATE ads SET status = $1 WHERE id = $2 RETURNING *`, [status, req.params.id]);
      await writeAudit(client, { adminId: req.user.id, action: 'UPDATE_AD_STATUS', targetUserId: prev.rows[0].advertiser_id, previousValue: prev.rows[0], newValue: { status }, reason, ip: req.ip });
      return rows[0];
    });
    res.json({ ad: upd });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/tasks', async (_req, res) => { res.json({ tasks: (await pool.query(`SELECT * FROM tasks ORDER BY created_at DESC LIMIT 100`)).rows }); });

router.post('/tasks', async (req, res) => {
  try {
    const d = z.object({ title: z.string().min(3).max(160), description: z.string().min(5), category: z.enum(['survey','offer','campaign','social']), rewardSats: z.number().int().positive(), requiresApproval: z.boolean().default(true), surveyQuestions: z.array(z.any()).optional(), maxCompletions: z.number().int().positive().nullable().optional() }).parse(req.body);
    res.status(201).json({ task: (await pool.query(`INSERT INTO tasks (creator_id, title, description, category, reward_sats, requires_approval, survey_questions, max_completions) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [req.user.id, d.title, d.description, d.category, d.rewardSats, d.requiresApproval, d.surveyQuestions ? JSON.stringify(d.surveyQuestions) : null, d.maxCompletions ?? null])).rows[0] });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/tasks/submissions', async (req, res) => {
  const st = typeof req.query.status === 'string' ? req.query.status : 'pending';
  res.json({ submissions: (await pool.query(`SELECT ts.*, t.title AS task_title, t.reward_sats, u.username FROM task_submissions ts JOIN tasks t ON t.id = ts.task_id JOIN users u ON u.id = ts.user_id WHERE ts.status = $1 ORDER BY ts.submitted_at ASC LIMIT 100`, [st])).rows });
});

router.post('/tasks/submissions/:id/review', async (req, res) => {
  try {
    const { decision, note } = z.object({ decision: z.enum(['approved', 'rejected']), note: z.string().optional() }).parse(req.body);
    const out = await withTransaction(async (client) => {
      const sub = (await client.query(`SELECT ts.*, t.reward_sats, t.title FROM task_submissions ts JOIN tasks t ON t.id = ts.task_id WHERE ts.id = $1 FOR UPDATE OF ts, t`, [req.params.id])).rows[0];
      if (!sub || sub.status !== 'pending') throw new Error('INVALID_SUBMISSION');
      await client.query(`UPDATE task_submissions SET status = $1, reviewed_by_admin_id = $2, review_note = $3, reviewed_at = NOW() WHERE id = $4`, [decision, req.user.id, note || null, sub.id]);
      if (decision === 'approved') {
        await creditUserBalance(client, { userId: sub.user_id, amountSats: Number(sub.reward_sats), entryType: 'task_reward', referenceType: 'task', referenceId: sub.task_id, description: `Approved task: ${sub.title}` });
        await processReferralBonus(client, { earnerUserId: sub.user_id, baseRewardSats: Number(sub.reward_sats), sourceType: 'task', sourceId: sub.task_id });
        await client.query(`UPDATE tasks SET completions_count = completions_count + 1 WHERE id = $1`, [sub.task_id]);
      }
      await writeAudit(client, { adminId: req.user.id, action: `TASK_${decision.toUpperCase()}`, targetUserId: sub.user_id, previousValue: { status: 'pending' }, newValue: { status: decision }, reason: note || sub.id, ip: req.ip });
      return { status: decision };
    });
    res.json(out);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/media', async (req, res) => {
  const type = MEDIA_TYPES.includes(req.query.type) ? req.query.type : null;
  res.json({ items: (await pool.query(`SELECT m.*, a.title AS sponsor_ad_title FROM media_items m LEFT JOIN ads a ON a.id = m.sponsor_ad_id WHERE ($1::TEXT IS NULL OR m.media_type = $1) ORDER BY m.media_type ASC, m.created_at DESC`, [type])).rows });
});

router.post('/media', async (req, res) => {
  try {
    const d = z.object({ mediaType: z.enum(MEDIA_TYPES), title: z.string().min(2).max(160), description: z.string().max(1000).default(''), countryCode: z.string().length(2).toUpperCase().nullable().optional(), streamOrEmbedUrl: z.string().min(3), sponsorAdId: z.string().uuid().nullable().optional(), minDurationSeconds: z.number().int().min(5).max(600).default(15), rewardSats: z.number().int().min(0).default(40), cooldownMinutes: z.number().int().min(1).default(60), isEnabled: z.boolean().default(true) }).parse(req.body);
    const { rows } = await pool.query(`INSERT INTO media_items (media_type, title, description, country_code, stream_or_embed_url, sponsor_ad_id, min_duration_seconds, reward_sats, cooldown_minutes, is_enabled, created_by_admin_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`, [d.mediaType, d.title, d.description, d.countryCode || null, d.streamOrEmbedUrl, d.sponsorAdId || null, d.minDurationSeconds, d.rewardSats, d.cooldownMinutes, d.isEnabled, req.user.id]);
    res.status(201).json({ item: rows[0] });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.put('/media/:id', async (req, res) => {
  try {
    const d = z.object({ isEnabled: z.boolean().optional(), rewardSats: z.number().int().min(0).optional(), title: z.string().min(2).optional() }).parse(req.body);
    const cur = (await pool.query(`SELECT * FROM media_items WHERE id = $1`, [req.params.id])).rows[0];
    if (!cur) return res.status(404).json({ error: 'Not found' });
    const { rows } = await pool.query(`UPDATE media_items SET is_enabled = $1, reward_sats = $2, title = $3, updated_at = NOW() WHERE id = $4 RETURNING *`, [d.isEnabled ?? cur.is_enabled, d.rewardSats ?? cur.reward_sats, d.title ?? cur.title, req.params.id]);
    res.json({ item: rows[0] });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.delete('/media/:id', async (req, res) => {
  const { rowCount } = await pool.query(`DELETE FROM media_items WHERE id = $1`, [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

router.post('/promotions', async (req, res) => {
  try {
    const d = z.object({ title: z.string().min(3), description: z.string().min(3), badgeText: z.string().default('PROMO') }).parse(req.body);
    res.status(201).json({ promotion: (await pool.query(`INSERT INTO promotions (title, description, badge_text) VALUES ($1,$2,$3) RETURNING *`, [d.title, d.description, d.badgeText])).rows[0] });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.post('/promo-codes', async (req, res) => {
  try {
    const d = z.object({ code: z.string().min(3).max(40), rewardPoints: z.number().int().min(0), rewardSats: z.number().int().min(0).default(0), maxUses: z.number().int().positive().default(100) }).parse(req.body);
    res.status(201).json({ promo: (await pool.query(`INSERT INTO promo_codes (code, reward_points, reward_sats, max_uses) VALUES ($1,$2,$3,$4) RETURNING *`, [d.code.toUpperCase(), d.rewardPoints, d.rewardSats, d.maxUses])).rows[0] });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.post('/tournaments', async (req, res) => {
  try {
    const d = z.object({ title: z.string().min(3), description: z.string().min(3), prizePoolSats: z.number().int().min(0), prizePoints: z.number().int().min(0), days: z.number().int().min(1).default(7) }).parse(req.body);
    res.status(201).json({ tournament: (await pool.query(`INSERT INTO tournaments (title, description, prize_pool_sats, prize_points, ends_at) VALUES ($1,$2,$3,$4,$5) RETURNING *`, [d.title, d.description, d.prizePoolSats, d.prizePoints, new Date(Date.now() + d.days * 86400000)])).rows[0] });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/support/tickets', async (_req, res) => {
  res.json({ tickets: (await pool.query(`SELECT t.*, u.username, (SELECT json_agg(m ORDER BY m.created_at ASC) FROM support_messages m WHERE m.ticket_id = t.id) AS messages FROM support_tickets t JOIN users u ON u.id = t.user_id ORDER BY t.updated_at DESC LIMIT 50`)).rows });
});

router.post('/support/tickets/:id/reply', async (req, res) => {
  try {
    const { message, status } = z.object({ message: z.string().min(1), status: z.enum(['answered', 'closed']).default('answered') }).parse(req.body);
    await withTransaction(async (client) => {
      await client.query(`INSERT INTO support_messages (ticket_id, sender_id, sender_role, message) VALUES ($1,$2,'admin',$3)`, [req.params.id, req.user.id, message]);
      await client.query(`UPDATE support_tickets SET status = $1, updated_at = NOW() WHERE id = $2`, [status, req.params.id]);
    });
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/partners', async (_req, res) => { res.json({ partners: (await pool.query(`SELECT * FROM corporate_partners ORDER BY created_at DESC LIMIT 50`)).rows }); });

router.patch('/partners/:id', async (req, res) => {
  try {
    const { status } = z.object({ status: z.enum(['approved', 'rejected']) }).parse(req.body);
    const code = status === 'approved' ? 'B2B-' + crypto.randomBytes(3).toString('hex').toUpperCase() : null;
    const { rows } = await pool.query(`UPDATE corporate_partners SET status = $1, partner_code = COALESCE(partner_code, $2) WHERE id = $3 RETURNING *`, [status, code, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ partner: rows[0] });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/advertiser-leads', async (_req, res) => { res.json({ leads: (await pool.query(`SELECT * FROM advertiser_leads ORDER BY created_at DESC LIMIT 100`)).rows }); });

router.delete('/chat/:id', async (req, res) => { await pool.query(`UPDATE chat_messages SET is_deleted = TRUE WHERE id = $1`, [req.params.id]); res.json({ ok: true }); });

router.get('/compliance/countries', async (_req, res) => { res.json({ countries: (await pool.query(`SELECT * FROM country_rules ORDER BY country_name ASC`)).rows }); });

router.put('/compliance/countries/:code', async (req, res) => {
  try {
    const code = req.params.code.toUpperCase().slice(0, 2);
    const d = z.object({ countryName: z.string().min(2), serviceStatus: z.enum(['allowed','restricted_kyc','blocked']), minAge: z.number().int().min(18).default(18), localNotice: z.string().default('') }).parse(req.body);
    res.json({ country: (await pool.query(`INSERT INTO country_rules (country_code, country_name, service_status, min_age, local_notice, updated_at) VALUES ($1,$2,$3,$4,$5,NOW()) ON CONFLICT (country_code) DO UPDATE SET country_name=EXCLUDED.country_name, service_status=EXCLUDED.service_status, min_age=EXCLUDED.min_age, local_notice=EXCLUDED.local_notice, updated_at=NOW() RETURNING *`, [code, d.countryName, d.serviceStatus, d.minAge, d.localNotice])).rows[0] });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/revenue', async (_req, res) => {
  const [p, l] = await Promise.all([pool.query(`SELECT * FROM platform_pool_state WHERE id = 1`), pool.query(`SELECT * FROM platform_revenue_ledger ORDER BY created_at DESC LIMIT 100`)]);
  res.json({ poolState: p.rows[0], entries: l.rows });
});

router.post('/revenue-entry', async (req, res) => {
  try {
    const d = z.object({ sourceType: z.enum(['ad_campaign','task_campaign','other_revenue']), grossSats: z.number().int().min(0), operatingCostSats: z.number().int().min(0), paymentFeeSats: z.number().int().min(0), notes: z.string().min(2) }).parse(req.body);
    const split = await withTransaction(async (client) => {
      const s = await recordPlatformRevenue(client, d);
      await writeAudit(client, { adminId: req.user.id, action: 'ADD_REVENUE_ENTRY', newValue: s, reason: d.notes, ip: req.ip });
      return s;
    });
    res.status(201).json({ split });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/settings', async (_req, res) => { res.json({ settings: (await pool.query(`SELECT * FROM system_settings WHERE id = 1`)).rows[0] }); });

router.put('/settings', async (req, res) => {
  try {
    const d = z.object({ minWithdrawSats: z.number().int().positive(), defaultNetworkFeeSats: z.number().int().min(0), referralCommissionBps: z.number().int().min(0).max(5000), miningRewardPerHourSats: z.number().int().min(0).optional(), maxDailyAdRewardSats: z.number().int().positive().optional(), metaPixelId: z.string().max(64).optional(), tiktokPixelId: z.string().max(64).optional(), gaMeasurementId: z.string().max(64).optional(), maintenanceMode: z.boolean() }).parse(req.body);
    const updated = await withTransaction(async (client) => {
      const c = (await client.query(`SELECT * FROM system_settings WHERE id = 1 FOR UPDATE`)).rows[0];
      const { rows } = await client.query(
        `UPDATE system_settings SET min_withdraw_sats=$1, default_network_fee_sats=$2, referral_commission_bps=$3, mining_reward_per_hour_sats=$4, max_daily_ad_reward_sats=$5, meta_pixel_id=$6, tiktok_pixel_id=$7, ga_measurement_id=$8, maintenance_mode=$9, updated_at=NOW() WHERE id = 1 RETURNING *`,
        [d.minWithdrawSats, d.defaultNetworkFeeSats, d.referralCommissionBps, d.miningRewardPerHourSats ?? c.mining_reward_per_hour_sats, d.maxDailyAdRewardSats ?? c.max_daily_ad_reward_sats, d.metaPixelId ?? c.meta_pixel_id, d.tiktokPixelId ?? c.tiktok_pixel_id, d.gaMeasurementId ?? c.ga_measurement_id, d.maintenanceMode]
      );
      await writeAudit(client, { adminId: req.user.id, action: 'UPDATE_SETTINGS', previousValue: c, newValue: rows[0], reason: 'პარამეტრების განახლება', ip: req.ip });
      return rows[0];
    });
    res.json({ settings: updated });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.get('/audit-logs', async (_req, res) => { res.json({ logs: (await pool.query(`SELECT a.*, u.username AS admin_username FROM admin_audit_logs a JOIN users u ON u.id = a.admin_id ORDER BY a.created_at DESC LIMIT 100`)).rows }); });

router.get('/backup', async (req, res) => {
  const [settings, poolState, users, wallets, ads, tasks, media, withdrawals, ledger, revenue, audit] = await Promise.all([
    pool.query(`SELECT * FROM system_settings`), pool.query(`SELECT * FROM platform_pool_state`),
    pool.query(`SELECT id, username, email, role, country_code, language, points, vip_tier, referral_code, balance_sats, locked_sats, total_earned_sats, is_active, is_banned, created_at FROM users`),
    pool.query(`SELECT * FROM user_wallets`), pool.query(`SELECT * FROM ads`), pool.query(`SELECT * FROM tasks`),
    pool.query(`SELECT * FROM media_items`), pool.query(`SELECT * FROM withdrawals`), pool.query(`SELECT * FROM ledger_entries`),
    pool.query(`SELECT * FROM platform_revenue_ledger`), pool.query(`SELECT * FROM admin_audit_logs`)
  ]);
  await pool.query(`INSERT INTO admin_audit_logs (admin_id, action, reason, ip_address) VALUES ($1,'EXPORT_BACKUP','სარეზერვო ასლი',$2)`, [req.user.id, req.ip]);
  res.json({ exportedAt: new Date().toISOString(), data: { settings: settings.rows, poolState: poolState.rows, users: users.rows, wallets: wallets.rows, ads: ads.rows, tasks: tasks.rows, media: media.rows, withdrawals: withdrawals.rows, ledger: ledger.rows, revenue: revenue.rows, audit: audit.rows } });
});

export default router;
