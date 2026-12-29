import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../config/db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { actionLimiter } from '../middleware/rateLimit.js';
import { SHARE_PLATFORMS } from './referrals.routes.js';
import { recordPlatformRevenue } from '../utils/accounting.js';
import { createDepositInvoice, isBtcPayConfigured } from '../services/btcGateway.js';

const router = Router();

export const CAMPAIGN_TYPES = [
  'video_view',
  'post_engage',
  'page_follow',
  'channel_join',
  'app_install',
  'traffic_click'
];

export const AD_PACKAGES = [
  { id: 'starter_social', name: 'Starter Social Boost', actions: 100, pricePerActionSats: 200, rewardPerActionSats: 100, totalSats: 20000 },
  { id: 'growth_video', name: 'Growth Video & Engagement', actions: 500, pricePerActionSats: 180, rewardPerActionSats: 90, totalSats: 90000 },
  { id: 'scale_global', name: 'Global Multi-Platform Scale', actions: 2000, pricePerActionSats: 150, rewardPerActionSats: 75, totalSats: 300000 }
];

router.get('/packages', async (_req, res) => {
  const { rows } = await pool.query(`SELECT meta_pixel_id, tiktok_pixel_id, ga_measurement_id FROM system_settings WHERE id = 1`);
  res.json({
    packages: AD_PACKAGES,
    platforms: SHARE_PLATFORMS,
    campaignTypes: CAMPAIGN_TYPES,
    pixels: rows[0] || {}
  });
});

router.post('/attribution', actionLimiter, async (req, res) => {
  try {
    const d = z.object({
      utmSource: z.string().min(1).max(60),
      utmMedium: z.string().max(60).optional(),
      utmCampaign: z.string().max(100).optional(),
      landingPath: z.string().max(200).optional()
    }).parse(req.body);

    const { rows } = await pool.query(
      `INSERT INTO traffic_attributions (utm_source, utm_medium, utm_campaign, landing_path, ip_address) VALUES ($1,$2,$3,$4,$5) RETURNING id, utm_source`,
      [d.utmSource.toLowerCase(), d.utmMedium || null, d.utmCampaign || null, d.landingPath || '/', req.ip]
    );

    res.status(201).json({ attribution: rows[0] });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/leads', actionLimiter, async (req, res) => {
  try {
    const d = z.object({
      companyOrName: z.string().min(2).max(120),
      contactEmail: z.string().email(),
      sourcePlatform: z.string().min(2).max(30).default('direct'),
      utmCampaign: z.string().max(100).optional(),
      monthlyBudgetSats: z.number().int().min(0).optional(),
      notes: z.string().max(1000).optional()
    }).parse(req.body);

    const lead = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO advertiser_leads (company_or_name, contact_email, source_platform, utm_campaign, monthly_budget_sats, notes) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [d.companyOrName, d.contactEmail.toLowerCase(), d.sourcePlatform.toLowerCase(), d.utmCampaign || null, d.monthlyBudgetSats ?? null, d.notes || null]
      );

      await client.query(
        `INSERT INTO admin_notifications (type, title, message, reference_id) VALUES ('advertiser_lead',$1,$2,$3)`,
        [`ახალი დამკვეთის განაცხადი (${d.sourcePlatform})`, `${d.companyOrName} (${d.contactEmail})`, rows[0].id]
      );

      return rows[0];
    });

    res.status(201).json({ lead });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

export async function activatePaidSocialCampaign(client, campaign) {
  const cat = campaign.campaign_type === 'video_view' ? 'campaign' : 'social';

  const tRes = await client.query(
    `INSERT INTO tasks (creator_id, title, description, category, reward_sats, requires_approval, max_completions, status) VALUES ($1,$2,$3,$4,$5,TRUE,$6,'active') RETURNING id`,
    [
      campaign.advertiser_id,
      `[${campaign.platform.toUpperCase()}] ${campaign.title}`,
      `${campaign.description} • ${campaign.target_url}`,
      cat,
      Number(campaign.reward_per_action_sats),
      Number(campaign.target_actions)
    ]
  );

  const split = await recordPlatformRevenue(client, {
    sourceType: 'task_campaign',
    referenceId: campaign.id,
    grossSats: Number(campaign.gross_budget_sats),
    operatingCostSats: Number(campaign.operating_cost_sats),
    paymentFeeSats: Number(campaign.payment_fee_sats),
    notes: `Social (${campaign.platform}): ${campaign.title}`
  });

  const upd = await client.query(
    `UPDATE social_ad_campaigns SET payment_status = 'paid', status = 'active', linked_task_id = $1, paid_at = NOW() WHERE id = $2 RETURNING *`,
    [tRes.rows[0].id, campaign.id]
  );

  return { campaign: upd.rows[0], split };
}

router.post('/social-campaigns', requireAuth, requireRole('advertiser', 'admin'), async (req, res) => {
  try {
    const d = z.object({
      platform: z.enum(SHARE_PLATFORMS),
      campaignType: z.enum(CAMPAIGN_TYPES),
      title: z.string().min(3).max(140),
      description: z.string().min(5),
      targetUrl: z.string().url(),
      rewardPerActionSats: z.number().int().min(10),
      pricePerActionSats: z.number().int().min(20),
      targetActions: z.number().int().min(10),
      operatingCostSats: z.number().int().min(0).default(0),
      paymentFeeSats: z.number().int().min(0).default(0),
      paymentMode: z.enum(['btcpay', 'admin_settled']).default('btcpay')
    }).parse(req.body);

    if (d.pricePerActionSats < d.rewardPerActionSats) {
      return res.status(400).json({ error: 'pricePerActionSats < rewardPerActionSats' });
    }

    if (d.paymentMode === 'admin_settled' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin required' });
    }

    if (d.paymentMode === 'btcpay' && !isBtcPayConfigured()) {
      return res.status(503).json({ error: 'BTCPay not configured' });
    }

    const gross = d.pricePerActionSats * d.targetActions;

    const out = await withTransaction(async (client) => {
      const ins = await client.query(
        `INSERT INTO social_ad_campaigns (advertiser_id, platform, campaign_type, title, description, target_url, reward_per_action_sats, price_per_action_sats, target_actions, gross_budget_sats, operating_cost_sats, payment_fee_sats, utm_source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [
          req.user.id,
          d.platform,
          d.campaignType,
          d.title,
          d.description,
          d.targetUrl,
          d.rewardPerActionSats,
          d.pricePerActionSats,
          d.targetActions,
          gross,
          d.operatingCostSats,
          d.paymentFeeSats,
          d.platform
        ]
      );

      if (d.paymentMode === 'admin_settled') {
        return activatePaidSocialCampaign(client, ins.rows[0]);
      }

      const inv = await createDepositInvoice({
        amountSats: gross,
        userId: req.user.id,
        orderId: `SCAMP-${ins.rows[0].id.slice(0, 8)}`,
        redirectUrl: process.env.APP_PUBLIC_URL
      });

      const upd = await client.query(
        `UPDATE social_ad_campaigns SET btcpay_invoice_id = $1, checkout_link = $2 WHERE id = $3 RETURNING *`,
        [inv.id, inv.checkoutLink, ins.rows[0].id]
      );

      return { campaign: upd.rows[0], split: null };
    });

    res.status(201).json(out);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/social-campaigns/mine', requireAuth, requireRole('advertiser', 'admin'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT sc.*, COALESCE(t.completions_count, sc.completed_actions) AS live_completions FROM social_ad_campaigns sc LEFT JOIN tasks t ON t.id = sc.linked_task_id WHERE sc.advertiser_id = $1 ORDER BY sc.created_at DESC`,
    [req.user.id]
  );

  res.json({ campaigns: rows });
});

router.patch('/social-campaigns/:id/status', requireAuth, requireRole('advertiser', 'admin'), async (req, res) => {
  try {
    const { status } = z.object({
      status: z.enum(['active', 'paused'])
    }).parse(req.body);

    const out = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `UPDATE social_ad_campaigns SET status = $1 WHERE id = $2 AND advertiser_id = $3 AND payment_status = 'paid' AND status IN ('active','paused') RETURNING *`,
        [status, req.params.id, req.user.id]
      );

      if (!rows.length) {
        throw new Error('Not found');
      }

      if (rows[0].linked_task_id) {
        await client.query(
          `UPDATE tasks SET status = $1 WHERE id = $2`,
          [status, rows[0].linked_task_id]
        );
      }

      return rows[0];
    });

    res.json({ campaign: out });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/analytics', requireAuth, requireRole('admin'), async (_req, res) => {
  const [byP, byU, byL] = await Promise.all([
    pool.query(`SELECT platform, COUNT(*)::INT AS campaigns_count, COALESCE(SUM(gross_budget_sats) FILTER (WHERE payment_status = 'paid'),0)::BIGINT AS paid_revenue_sats FROM social_ad_campaigns GROUP BY platform`),
    pool.query(`SELECT utm_source, COUNT(*)::INT AS visits_count FROM traffic_attributions GROUP BY utm_source ORDER BY visits_count DESC LIMIT 20`),
    pool.query(`SELECT source_platform, COUNT(*)::INT AS leads_count FROM advertiser_leads GROUP BY source_platform`)
  ]);

  res.json({
    revenueByPlatform: byP.rows,
    trafficBySource: byU.rows,
    leadsByPlatform: byL.rows
  });
});

export default router;
