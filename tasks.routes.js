import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { actionLimiter } from '../middleware/rateLimit.js';
import { creditUserBalance, processReferralBonus } from '../utils/accounting.js';

const router = Router();

router.get('/', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT t.id, t.title, t.description, t.category, t.reward_sats, t.requires_approval, t.survey_questions, t.max_completions, t.completions_count, ts.status AS user_submission_status
     FROM tasks t LEFT JOIN task_submissions ts ON ts.task_id = t.id AND ts.user_id = $1
     WHERE t.status = 'active' AND (t.max_completions IS NULL OR t.completions_count < t.max_completions) ORDER BY t.created_at DESC`,
    [req.user.id]
  );
  res.json({ tasks: rows });
});

router.post('/:taskId/submit', requireAuth, actionLimiter, async (req, res) => {
  try {
    const body = z.object({ proofText: z.string().max(1000).optional(), proofUrl: z.string().url().optional(), surveyAnswers: z.record(z.string().min(1)).optional() }).parse(req.body);
    const out = await withTransaction(async (client) => {
      const tRes = await client.query(`SELECT * FROM tasks WHERE id = $1 AND status = 'active' FOR UPDATE`, [req.params.taskId]);
      const task = tRes.rows[0];
      if (!task) throw new Error('TASK_NOT_FOUND');
      if (task.max_completions !== null && task.completions_count >= task.max_completions) throw new Error('TASK_FULL');
      if (task.category === 'survey' && Array.isArray(task.survey_questions)) {
        if (Object.keys(body.surveyAnswers || {}).length < task.survey_questions.length) throw new Error('INCOMPLETE_SURVEY');
      } else if (task.requires_approval && !body.proofText && !body.proofUrl) throw new Error('PROOF_REQUIRED');

      const auto = !task.requires_approval;
      const subRes = await client.query(
        `INSERT INTO task_submissions (task_id, user_id, proof_text, proof_url, survey_answers, status, reviewed_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [task.id, req.user.id, body.proofText || null, body.proofUrl || null, body.surveyAnswers || null, auto ? 'approved' : 'pending', auto ? new Date() : null]
      );
      let newBalance = null;
      if (auto) {
        newBalance = await creditUserBalance(client, { userId: req.user.id, amountSats: Number(task.reward_sats), entryType: 'task_reward', referenceType: 'task', referenceId: task.id, description: `Task: ${task.title}` });
        await processReferralBonus(client, { earnerUserId: req.user.id, baseRewardSats: Number(task.reward_sats), sourceType: 'task', sourceId: task.id });
        await client.query(`UPDATE tasks SET completions_count = completions_count + 1, status = CASE WHEN max_completions IS NOT NULL AND completions_count + 1 >= max_completions THEN 'completed' ELSE status END WHERE id = $1`, [task.id]);
      }
      return { submission: subRes.rows[0], newBalance };
    });
    res.status(201).json(out);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Task already submitted' });
    res.status(400).json({ error: err.message });
  }
});

export default router;
