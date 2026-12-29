import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { actionLimiter } from '../middleware/rateLimit.js';
import { creditUserBalance, processReferralBonus } from '../utils/accounting.js';

const router = Router();

export const MEDIA_TYPES = ['music', 'tv', 'video', 'game'];

const LEDGER_MAP = {
  music: 'music_reward',
  tv: 'tv_reward',
  video: 'video_reward',
  game: 'game_reward'
};

router.get('/', requireAuth, async (req, res) => {
  const type = MEDIA_TYPES.includes(req.query.type) ? req.query.type : null;
  const country = typeof req.query.country === 'string' && req.query.country.trim().length === 2
    ? req.query.country.trim().toUpperCase()
    : null;

  const [iRes, pRes] = await Promise.all([
    pool.query(
      `SELECT m.*, a.title AS sponsor_title, EXISTS (
        SELECT 1 FROM media_sessions ms
        WHERE ms.media_id = m.id AND ms.user_id = $1
        AND ms.status = 'credited'
        AND ms.completed_at > NOW() - (m.cooldown_minutes * INTERVAL '1 minute')
      ) AS on_cooldown
      FROM media_items m
      LEFT JOIN ads a ON a.id = m.sponsor_ad_id
        AND a.status = 'active' AND a.views_completed < a.max_views
      WHERE m.is_enabled = TRUE
      AND ($2::TEXT IS NULL OR m.media_type = $2)
      AND ($3::TEXT IS NULL OR m.country_code = $3 OR m.country_code IS NULL)
      ORDER BY m.sort_order ASC, m.created_at DESC`,
      [req.user.id, type, country]
    ),
    pool.query(`SELECT user_reward_pool_sats FROM platform_pool_state WHERE id = 1`)
  ]);

  res.json({
    items: iRes.rows,
    userRewardPoolSats: Number(pRes.rows[0]?.user_reward_pool_sats || 0)
  });
});

router.post('/:id/start', requireAuth, actionLimiter, async (req, res) => {
  try {
    const item = (await pool.query(
      `SELECT * FROM media_items WHERE id = $1 AND is_enabled = TRUE`,
      [req.params.id]
    )).rows[0];

    if (!item) return res.status(404).json({ error: 'Media item unavailable' });

    const cd = await pool.query(
      `SELECT 1 FROM media_sessions
      WHERE media_id = $1 AND user_id = $2 AND status = 'credited'
      AND completed_at > NOW() - ($3 * INTERVAL '1 minute')`,
      [item.id, req.user.id, item.cooldown_minutes]
    );

    if (cd.rowCount > 0) return res.status(429).json({ error: 'Cooldown active' });

    const rew = Number(item.reward_sats);

    if (rew > 0) {
      let funded = false;

      if (item.sponsor_ad_id) {
        const a = await pool.query(
          `SELECT id FROM ads WHERE id = $1 AND status = 'active'
          AND payment_status = 'paid' AND views_completed < max_views`,
          [item.sponsor_ad_id]
        );

        if (a.rowCount > 0) funded = true;
      }

      if (!funded && Number(
        (await pool.query(
          `SELECT user_reward_pool_sats FROM platform_pool_state WHERE id = 1`
        )).rows[0]?.user_reward_pool_sats || 0
      ) >= rew) funded = true;

      if (!funded) return res.status(409).json({ error: 'Ad reward pool empty' });
    }

    const s = (await pool.query(
      `INSERT INTO media_sessions (media_id, user_id, ip_address)
      VALUES ($1,$2,$3) RETURNING session_token`,
      [item.id, req.user.id, req.ip]
    )).rows[0];

    res.json({
      sessionToken: s.session_token,
      minDurationSeconds: item.min_duration_seconds,
      rewardSats: rew,
      media: item
    });
  } catch {
    res.status(500).json({ error: 'Could not start media session' });
  }
});

router.post('/:id/complete', requireAuth, actionLimiter, async (req, res) => {
  try {
    const { sessionToken, gameScore } = z.object({
      sessionToken: z.string().uuid(),
      gameScore: z.number().int().min(0).optional()
    }).parse(req.body);

    const out = await withTransaction(async (client) => {
      const sRes = await client.query(
        `SELECT ms.*, m.media_type, m.title, m.min_duration_seconds,
        m.reward_sats, m.cooldown_minutes, m.sponsor_ad_id, m.is_enabled
        FROM media_sessions ms
        JOIN media_items m ON m.id = ms.media_id
        WHERE ms.session_token = $1 AND ms.user_id = $2
        AND ms.media_id = $3
        FOR UPDATE OF ms, m`,
        [sessionToken, req.user.id, req.params.id]
      );

      const s = sRes.rows[0];

      if (!s || s.status !== 'started') throw new Error('INVALID');
      if (!s.is_enabled) throw new Error('DISABLED');

      if ((Date.now() - new Date(s.started_at).getTime()) / 1000 < s.min_duration_seconds) {
        throw new Error('TOO_FAST');
      }

      if (s.media_type === 'game' && (!gameScore || gameScore < 1)) {
        throw new Error('SCORE_REQ');
      }

      const rew = Number(s.reward_sats);
      let fundedFrom = 'none';

      if (rew > 0) {
        if (s.sponsor_ad_id) {
          const ad = (await client.query(
            `SELECT * FROM ads WHERE id = $1 FOR UPDATE`,
            [s.sponsor_ad_id]
          )).rows[0];

          if (
            ad &&
            ad.status === 'active' &&
            ad.payment_status === 'paid' &&
            ad.views_completed < ad.max_views &&
            ad.spent_sats + ad.advertiser_cost_per_view_sats <= ad.total_budget_sats
          ) {
            await client.query(
              `UPDATE ads SET views_completed = views_completed + 1,
              spent_sats = spent_sats + advertiser_cost_per_view_sats
              WHERE id = $1`,
              [ad.id]
            );

            fundedFrom = 'sponsor_ad';
          }
        }

        if (fundedFrom === 'none') {
          const poolSats = Number(
            (await client.query(
              `SELECT user_reward_pool_sats FROM platform_pool_state
              WHERE id = 1 FOR UPDATE`
            )).rows[0]?.user_reward_pool_sats || 0
          );

          if (poolSats < rew) throw new Error('POOL_EMPTY');

          await client.query(
            `UPDATE platform_pool_state
            SET user_reward_pool_sats = user_reward_pool_sats - $1,
            updated_at = NOW() WHERE id = 1`,
            [rew]
          );

          fundedFrom = 'ad_reward_pool';
        }
      }

      await client.query(
        `UPDATE media_sessions SET status = 'credited',
        completed_at = NOW(), reward_sats = $1, game_score = $2
        WHERE id = $3`,
        [rew, gameScore ?? null, s.id]
      );

      await client.query(
        `UPDATE media_items SET total_plays = total_plays + 1,
        total_rewards_paid_sats = total_rewards_paid_sats + $1
        WHERE id = $2`,
        [rew, s.media_id]
      );

      let newBalance = null;
      let refBonus = 0;

      if (rew > 0) {
        newBalance = await creditUserBalance(client, {
          userId: req.user.id,
          amountSats: rew,
          entryType: LEDGER_MAP[s.media_type],
          referenceType: 'media',
          referenceId: s.media_id,
          description: `${s.media_type.toUpperCase()}: ${s.title}`
        });

        refBonus = await processReferralBonus(client, {
          earnerUserId: req.user.id,
          baseRewardSats: rew,
          sourceType: 'media',
          sourceId: s.media_id
        });
      }

      return { rewardSats: rew, newBalance, refBonus, fundedFrom };
    });

    res.json(out);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

export default router;
