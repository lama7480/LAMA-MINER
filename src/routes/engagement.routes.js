import { Router } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { pool, withTransaction } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { actionLimiter } from '../middleware/rateLimit.js';
import { creditUserBalance } from '../utils/accounting.js';

const router = Router();

const WHEEL = [
  { label: '25 Points', points: 25, sats: 0, weight: 35 },
  { label: '50 Points', points: 50, sats: 0, weight: 25 },
  { label: '100 Points', points: 100, sats: 0, weight: 18 },
  { label: '250 Points', points: 250, sats: 0, weight: 10 },
  { label: '10 SAT Bonus', points: 0, sats: 10, weight: 8 },
  { label: '25 SAT Jackpot', points: 0, sats: 25, weight: 4 }
];

function pickWheel() {
  let r = crypto.randomInt(0, WHEEL.reduce((a, b) => a + b.weight, 0));
  for (const s of WHEEL) {
    if (r < s.weight) return s;
    r -= s.weight;
  }
  return WHEEL[0];
}

async function unlockAch(client, userId, code) {
  const res = await client.query(
    `INSERT INTO user_achievements (user_id, achievement_code)
    VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING achievement_code`,
    [userId, code]
  );

  if (res.rowCount > 0) {
    const pts = Number(
      (await client.query(
        `SELECT reward_points FROM achievements WHERE code = $1`,
        [code]
      )).rows[0]?.reward_points || 0
    );

    if (pts > 0) {
      await client.query(
        `UPDATE users SET points = points + $1 WHERE id = $2`,
        [pts, userId]
      );
    }
  }
}

router.get('/status', requireAuth, async (req, res) => {
  const [uRes, pRes, poolRes] = await Promise.all([
    pool.query(
      `SELECT points, daily_streak, last_daily_gift_at,
      last_wheel_spin_at, vip_tier, vip_expires_at, avatar_frame,
      profile_bio, birth_date, last_birthday_gift_year,
      two_factor_enabled FROM users WHERE id = $1`,
      [req.user.id]
    ),
    pool.query(
      `SELECT id, title, description, badge_text, ends_at
      FROM promotions WHERE is_active = TRUE AND starts_at <= NOW()
      AND (ends_at IS NULL OR ends_at > NOW())
      ORDER BY created_at DESC LIMIT 10`
    ),
    pool.query(
      `SELECT user_reward_pool_sats FROM platform_pool_state WHERE id = 1`
    )
  ]);

  const u = uRes.rows[0];
  const today = new Date().toISOString().slice(0, 10);
  const lastGift = u.last_daily_gift_at
    ? new Date(u.last_daily_gift_at).toISOString().slice(0, 10)
    : null;

  res.json({
    profile: u,
    canClaimDaily: lastGift !== today,
    canSpinWheel: !u.last_wheel_spin_at ||
      Date.now() - new Date(u.last_wheel_spin_at).getTime() >= 86400000,
    wheelSegments: WHEEL.map(w => w.label),
    promotions: pRes.rows,
    userRewardPoolSats: Number(poolRes.rows[0]?.user_reward_pool_sats || 0)
  });
});

router.post('/daily-claim', requireAuth, actionLimiter, async (req, res) => {
  try {
    const out = await withTransaction(async (client) => {
      const u = (await client.query(
        `SELECT daily_streak, last_daily_gift_at, vip_tier, vip_expires_at
        FROM users WHERE id = $1 FOR UPDATE`,
        [req.user.id]
      )).rows[0];

      const today = new Date().toISOString().slice(0, 10);
      const last = u.last_daily_gift_at
        ? new Date(u.last_daily_gift_at).toISOString().slice(0, 10)
        : null;

      if (last === today) throw new Error('ALREADY_CLAIMED');

      const nextStreak = last ===
        new Date(Date.now() - 86400000).toISOString().slice(0, 10)
        ? u.daily_streak + 1
        : 1;

      const vip = u.vip_tier !== 'free' &&
        (!u.vip_expires_at || new Date(u.vip_expires_at) > new Date());

      const bonusPoints = 25 + Math.min(7, nextStreak) * 10 + (vip ? 15 : 0);

      const upd = (await client.query(
        `UPDATE users SET points = points + $1, daily_streak = $2,
        last_daily_gift_at = CURRENT_DATE
        WHERE id = $3 RETURNING points, daily_streak`,
        [bonusPoints, nextStreak, req.user.id]
      )).rows[0];

      if (nextStreak >= 7) {
        await unlockAch(client, req.user.id, 'streak_7');
      }

      return { bonusPoints, ...upd };
    });

    res.json(out);
  } catch (err) {
    res.status(err.message === 'ALREADY_CLAIMED' ? 409 : 500)
      .json({ error: err.message });
  }
});

router.post('/wheel-spin', requireAuth, actionLimiter, async (req, res) => {
  try {
    const out = await withTransaction(async (client) => {
      const last = (await client.query(
        `SELECT last_wheel_spin_at FROM users WHERE id = $1 FOR UPDATE`,
        [req.user.id]
      )).rows[0].last_wheel_spin_at;

      if (last && Date.now() - new Date(last).getTime() < 86400000) {
        throw new Error('COOLDOWN');
      }

      let seg = pickWheel();

      if (seg.sats > 0) {
        const poolSats = Number(
          (await client.query(
            `SELECT user_reward_pool_sats FROM platform_pool_state
            WHERE id = 1 FOR UPDATE`
          )).rows[0]?.user_reward_pool_sats || 0
        );

        if (poolSats < seg.sats) {
          seg = WHEEL[2];
        } else {
          await client.query(
            `UPDATE platform_pool_state
            SET user_reward_pool_sats = user_reward_pool_sats - $1
            WHERE id = 1`,
            [seg.sats]
          );

          await creditUserBalance(client, {
            userId: req.user.id,
            amountSats: seg.sats,
            entryType: 'wheel_reward',
            referenceType: 'wheel',
            referenceId: req.user.id,
            description: `Wheel: ${seg.label}`
          });
        }
      }

      if (seg.points > 0) {
        await client.query(
          `UPDATE users SET points = points + $1 WHERE id = $2`,
          [seg.points, req.user.id]
        );
      }

      await client.query(
        `UPDATE users SET last_wheel_spin_at = NOW() WHERE id = $1`,
        [req.user.id]
      );

      return { prize: seg };
    });

    res.json(out);
  } catch (err) {
    res.status(err.message === 'COOLDOWN' ? 429 : 500)
      .json({ error: err.message });
  }
});

router.get('/shop', requireAuth, async (_req, res) => {
  res.json({
    items: (await pool.query(
      `SELECT * FROM shop_items WHERE is_active = TRUE
      ORDER BY price_points ASC`
    )).rows
  });
});

router.post('/shop/buy', requireAuth, actionLimiter, async (req, res) => {
  try {
    const { itemId } = z.object({
      itemId: z.string().min(1)
    }).parse(req.body);

    const out = await withTransaction(async (client) => {
      const item = (await client.query(
        `SELECT * FROM shop_items WHERE id = $1 AND is_active = TRUE`,
        [itemId]
      )).rows[0];

      if (!item) throw new Error('NOT_FOUND');

      const u = (await client.query(
        `SELECT points, vip_expires_at FROM users WHERE id = $1 FOR UPDATE`,
        [req.user.id]
      )).rows[0];

      if (u.points < item.price_points) throw new Error('LOW_POINTS');

      if (item.category === 'btc_bonus' && Number(item.reward_sats) > 0) {
        if (Number(
          (await client.query(
            `SELECT user_reward_pool_sats FROM platform_pool_state
            WHERE id = 1 FOR UPDATE`
          )).rows[0]?.user_reward_pool_sats || 0
        ) < Number(item.reward_sats)) {
          throw new Error('POOL_EMPTY');
        }

        await client.query(
          `UPDATE platform_pool_state
          SET user_reward_pool_sats = user_reward_pool_sats - $1
          WHERE id = 1`,
          [item.reward_sats]
        );

        await creditUserBalance(client, {
          userId: req.user.id,
          amountSats: Number(item.reward_sats),
          entryType: 'points_conversion',
          referenceType: 'shop',
          referenceId: req.user.id,
          description: `Converted ${item.price_points} pts`
        });
      }

      if (item.category === 'vip') {
        const exp = new Date(
          (u.vip_expires_at && new Date(u.vip_expires_at) > new Date()
            ? new Date(u.vip_expires_at).getTime()
            : Date.now()) + item.vip_days * 86400000
        );

        await client.query(
          `UPDATE users SET vip_tier = $1, vip_expires_at = $2
          WHERE id = $3`,
          [item.vip_tier, exp, req.user.id]
        );

        await unlockAch(client, req.user.id, 'vip_member');
      }

      if (item.category === 'frame') {
        await client.query(
          `UPDATE users SET avatar_frame = $1 WHERE id = $2`,
          [item.frame_slug, req.user.id]
        );
      }

      const upd = (await client.query(
        `UPDATE users SET points = points - $1
        WHERE id = $2 RETURNING points, vip_tier, avatar_frame`,
        [item.price_points, req.user.id]
      )).rows[0];

      return { purchased: item.name, user: upd };
    });

    res.json(out);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/achievements', requireAuth, async (req, res) => {
  res.json({
    achievements: (await pool.query(
      `SELECT a.*, ua.unlocked_at FROM achievements a
      LEFT JOIN user_achievements ua
      ON ua.achievement_code = a.code AND ua.user_id = $1
      ORDER BY ua.unlocked_at DESC NULLS LAST`,
      [req.user.id]
    )).rows
  });
});

router.post('/promo/redeem', requireAuth, actionLimiter, async (req, res) => {
  try {
    const { code } = z.object({
      code: z.string().min(2).max(40)
    }).parse(req.body);

    const out = await withTransaction(async (client) => {
      const promo = (await client.query(
        `SELECT * FROM promo_codes
        WHERE UPPER(code) = UPPER($1) AND is_active = TRUE FOR UPDATE`,
        [code.trim()]
      )).rows[0];

      if (!promo) throw new Error('INVALID_PROMO');
      if (promo.expires_at && new Date(promo.expires_at) <= new Date()) {
        throw new Error('EXPIRED');
      }
      if (promo.uses_count >= promo.max_uses) throw new Error('MAXED');

      await client.query(
        `INSERT INTO promo_redemptions (promo_id, user_id) VALUES ($1,$2)`,
        [promo.id, req.user.id]
      );

      await client.query(
        `UPDATE promo_codes SET uses_count = uses_count + 1 WHERE id = $1`,
        [promo.id]
      );

      if (promo.reward_points > 0) {
        await client.query(
          `UPDATE users SET points = points + $1 WHERE id = $2`,
          [promo.reward_points, req.user.id]
        );
      }

      if (Number(promo.reward_sats) > 0) {
        if (Number(
          (await client.query(
            `SELECT user_reward_pool_sats FROM platform_pool_state
            WHERE id = 1 FOR UPDATE`
          )).rows[0]?.user_reward_pool_sats || 0
        ) < Number(promo.reward_sats)) {
          throw new Error('POOL_EMPTY');
        }

        await client.query(
          `UPDATE platform_pool_state
          SET user_reward_pool_sats = user_reward_pool_sats - $1
          WHERE id = 1`,
          [promo.reward_sats]
        );

        await creditUserBalance(client, {
          userId: req.user.id,
          amountSats: Number(promo.reward_sats),
          entryType: 'promo_reward',
          referenceType: 'promo',
          referenceId: promo.id,
          description: `Promo: ${promo.code}`
        });
      }

      return {
        rewardPoints: promo.reward_points,
        rewardSats: Number(promo.reward_sats)
      };
    });

    res.json(out);
  } catch (err) {
    res.status(err.code === '23505' ? 409 : 400)
      .json({
        error: err.code === '23505' ? 'Already redeemed' : err.message
      });
  }
});

router.get('/leaderboard', requireAuth, async (req, res) => {
  const [g, f] = await Promise.all([
    pool.query(
      `SELECT username, country_code, vip_tier, avatar_frame,
      total_earned_sats, points FROM users WHERE is_banned = FALSE
      ORDER BY total_earned_sats DESC LIMIT 20`
    ),
    pool.query(
      `SELECT username, country_code, vip_tier, total_earned_sats, points
      FROM users WHERE (referred_by_user_id = $1 OR id = $1)
      AND is_banned = FALSE ORDER BY total_earned_sats DESC LIMIT 20`,
      [req.user.id]
    )
  ]);

  res.json({
    globalTop: g.rows,
    friendsCompetition: f.rows
  });
});

router.get('/tournaments', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT t.*,
    EXISTS (
      SELECT 1 FROM tournament_entries te
      WHERE te.tournament_id = t.id AND te.user_id = $1
    ) AS joined,
    (
      SELECT COUNT(*)::INT FROM tournament_entries te
      WHERE te.tournament_id = t.id
    ) AS participants_count
    FROM tournaments t
    WHERE t.status IN ('upcoming','active')
    ORDER BY t.ends_at ASC`,
    [req.user.id]
  );

  res.json({ tournaments: rows });
});

router.post('/tournaments/:id/join', requireAuth, actionLimiter, async (req, res) => {
  const t = await pool.query(
    `SELECT id, status FROM tournaments WHERE id = $1`,
    [req.params.id]
  );

  if (!t.rows[0] || t.rows[0].status === 'ended') {
    return res.status(404).json({ error: 'Unavailable' });
  }

  await pool.query(
    `INSERT INTO tournament_entries (tournament_id, user_id, score)
    VALUES ($1,$2,0) ON CONFLICT DO NOTHING`,
    [req.params.id, req.user.id]
  );

  res.json({ ok: true });
});

router.get('/chat', requireAuth, async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT cm.id, cm.message, cm.created_at, u.username,
    u.country_code, u.vip_tier, u.avatar_frame
    FROM chat_messages cm JOIN users u ON u.id = cm.user_id
    WHERE cm.is_deleted = FALSE AND u.is_banned = FALSE
    ORDER BY cm.created_at DESC LIMIT 40`
  );

  res.json({ messages: rows.reverse() });
});

router.post('/chat', requireAuth, actionLimiter, async (req, res) => {
  try {
    const { message } = z.object({
      message: z.string().trim().min(1).max(300)
    }).parse(req.body);

    res.status(201).json({
      chatMessage: (await pool.query(
        `INSERT INTO chat_messages (user_id, message)
        VALUES ($1,$2) RETURNING id, message, created_at`,
        [req.user.id, message]
      )).rows[0]
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/profile', requireAuth, async (req, res) => {
  try {
    const d = z.object({
      profileBio: z.string().max(200).optional(),
      birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
    }).parse(req.body);

    res.json({
      profile: (await pool.query(
        `UPDATE users SET profile_bio = COALESCE($1, profile_bio),
        birth_date = COALESCE($2::DATE, birth_date), updated_at = NOW()
        WHERE id = $3 RETURNING profile_bio, birth_date`,
        [d.profileBio ?? null, d.birthDate ?? null, req.user.id]
      )).rows[0]
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/birthday-claim', requireAuth, actionLimiter, async (req, res) => {
  try {
    const out = await withTransaction(async (client) => {
      const u = (await client.query(
        `SELECT birth_date, last_birthday_gift_year
        FROM users WHERE id = $1 FOR UPDATE`,
        [req.user.id]
      )).rows[0];

      if (!u.birth_date) throw new Error('BIRTHDATE_NOT_SET');

      const now = new Date();
      const b = new Date(u.birth_date);
      const yr = now.getUTCFullYear();

      if (
        now.getUTCMonth() !== b.getUTCMonth() ||
        now.getUTCDate() !== b.getUTCDate()
      ) {
        throw new Error('NOT_BIRTHDAY_TODAY');
      }

      if (u.last_birthday_gift_year === yr) {
        throw new Error('ALREADY_CLAIMED');
      }

      await client.query(
        `UPDATE users SET points = points + 500,
        last_birthday_gift_year = $1 WHERE id = $2`,
        [yr, req.user.id]
      );

      return { giftPoints: 500, year: yr };
    });

    res.json(out);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/partners/apply', requireAuth, actionLimiter, async (req, res) => {
  try {
    const d = z.object({
      companyName: z.string().min(2).max(140),
      websiteUrl: z.string().url(),
      contactEmail: z.string().email(),
      countryCode: z.string().length(2).toUpperCase().default('US'),
      partnershipType: z.enum([
        'sponsor',
        'ad_agency',
        'media_network',
        'affiliate_b2b'
      ]),
      notes: z.string().max(1000).optional()
    }).parse(req.body);

    const { rows } = await pool.query(
      `INSERT INTO corporate_partners
      (user_id, company_name, website_url, contact_email, country_code,
      partnership_type, notes)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [
        req.user.id,
        d.companyName,
        d.websiteUrl,
        d.contactEmail.toLowerCase(),
        d.countryCode,
        d.partnershipType,
        d.notes || null
      ]
    );

    await pool.query(
      `INSERT INTO admin_notifications
      (type, title, message, reference_id)
      VALUES ('partner_application',$1,$2,$3)`,
      [
        `პარტნიორობა: ${d.companyName}`,
        `${d.partnershipType} • ${d.contactEmail}`,
        rows[0].id
      ]
    );

    res.status(201).json({ partner: rows[0] });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/partners/mine', requireAuth, async (req, res) => {
  res.json({
    applications: (await pool.query(
      `SELECT * FROM corporate_partners
      WHERE user_id = $1 ORDER BY created_at DESC`,
      [req.user.id]
    )).rows
  });
});

router.get('/support/tickets', requireAuth, async (req, res) => {
  res.json({
    tickets: (await pool.query(
      `SELECT t.*,
      (
        SELECT json_agg(m ORDER BY m.created_at ASC)
        FROM support_messages m WHERE m.ticket_id = t.id
      ) AS messages
      FROM support_tickets t WHERE t.user_id = $1
      ORDER BY t.updated_at DESC LIMIT 20`,
      [req.user.id]
    )).rows
  });
});

router.post('/support/tickets', requireAuth, actionLimiter, async (req, res) => {
  try {
    const d = z.object({
      subject: z.string().min(3).max(160),
      category: z.enum([
        'withdrawal',
        'deposit',
        'account_2fa',
        'ads_tasks',
        'other'
      ]),
      message: z.string().min(5).max(2000)
    }).parse(req.body);

    const ticket = await withTransaction(async (client) => {
      const t = (await client.query(
        `INSERT INTO support_tickets (user_id, subject, category)
        VALUES ($1,$2,$3) RETURNING *`,
        [req.user.id, d.subject, d.category]
      )).rows[0];

      await client.query(
        `INSERT INTO support_messages
        (ticket_id, sender_id, sender_role, message)
        VALUES ($1,$2,$3,$4)`,
        [t.id, req.user.id, req.user.role, d.message]
      );

      await client.query(
        `INSERT INTO admin_notifications
        (type, title, message, reference_id)
        VALUES ('support_ticket',$1,$2,$3)`,
        [`24/7 მხარდაჭერა: ${d.subject}`, d.category, t.id]
      );

      return t;
    });

    res.status(201).json({ ticket });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/support/tickets/:id/reply', requireAuth, actionLimiter, async (req, res) => {
  try {
    const { message } = z.object({
      message: z.string().min(1).max(2000)
    }).parse(req.body);

    if ((await pool.query(
      `SELECT id FROM support_tickets
      WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.user.id]
    )).rowCount === 0) {
      return res.status(404).json({ error: 'Not found' });
    }

    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO support_messages
        (ticket_id, sender_id, sender_role, message)
        VALUES ($1,$2,$3,$4)`,
        [req.params.id, req.user.id, req.user.role, message]
      );

      await client.query(
        `UPDATE support_tickets SET status = 'open',
        updated_at = NOW() WHERE id = $1`,
        [req.params.id]
      );
    });

    res.status(201).json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

export default router;
