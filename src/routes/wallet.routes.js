import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { pool, withTransaction } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { withdrawLimiter } from '../middleware/rateLimit.js';
import { SUPPORTED_WALLETS, validateMainnetBtcAddress } from '../utils/btcValidator.js';
import { estimateWithdrawalFee, signFeeQuoteToken, verifyFeeQuoteToken } from '../services/btcGateway.js';
import { verifyTotpCode } from '../utils/totp.js';

const router = Router();
router.get('/supported', (_req, res) => res.json({ wallets: SUPPORTED_WALLETS }));

router.get('/addresses', requireAuth, async (req, res) => {
  const { rows } = await pool.query(`SELECT id, wallet_provider, btc_address, address_type, is_verified, is_default, created_at FROM user_wallets WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC`, [req.user.id]);
  res.json({ wallets: rows });
});

router.post('/addresses', requireAuth, async (req, res) => {
  try {
    const { walletProvider, btcAddress, isDefault } = z.object({ walletProvider: z.enum(SUPPORTED_WALLETS), btcAddress: z.string(), isDefault: z.boolean().optional() }).parse(req.body);
    const check = validateMainnetBtcAddress(btcAddress);
    if (!check.valid) return res.status(400).json({ error: check.reason });
    const saved = await withTransaction(async (client) => {
      if (isDefault) await client.query(`UPDATE user_wallets SET is_default = FALSE WHERE user_id = $1`, [req.user.id]);
      const { rows } = await client.query(
        `INSERT INTO user_wallets (user_id, wallet_provider, btc_address, address_type, is_default) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (user_id, btc_address) DO UPDATE SET wallet_provider = EXCLUDED.wallet_provider, is_default = EXCLUDED.is_default RETURNING *`,
        [req.user.id, walletProvider, check.address, check.addressType, Boolean(isDefault)]
      );
      return rows[0];
    });
    res.status(201).json({ wallet: saved });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.patch('/addresses/:id/default', requireAuth, async (req, res) => {
  const updated = await withTransaction(async (client) => {
    await client.query(`UPDATE user_wallets SET is_default = FALSE WHERE user_id = $1`, [req.user.id]);
    const { rows } = await client.query(`UPDATE user_wallets SET is_default = TRUE WHERE id = $1 AND user_id = $2 RETURNING *`, [req.params.id, req.user.id]);
    return rows[0];
  });
  if (!updated) return res.status(404).json({ error: 'Not found' });
  res.json({ wallet: updated });
});

router.delete('/addresses/:id', requireAuth, async (req, res) => {
  const { rowCount } = await pool.query(`DELETE FROM user_wallets WHERE id = $1 AND user_id = $2`, [req.params.id, req.user.id]);
  if (!rowCount) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

router.get('/withdraw-preview', requireAuth, async (req, res) => {
  const amountSats = Number(req.query.amountSats || 0);
  const rawAddr = typeof req.query.btcAddress === 'string' ? req.query.btcAddress.trim() : '';
  if (!Number.isInteger(amountSats) || amountSats < 0) return res.status(400).json({ error: 'Invalid amountSats' });
  let addressType = 'p2wpkh', normAddr = rawAddr;
  if (rawAddr) {
    const c = validateMainnetBtcAddress(rawAddr);
    if (!c.valid) return res.status(400).json({ error: c.reason });
    addressType = c.addressType; normAddr = c.address;
  }
  const [sRes, uRes] = await Promise.all([pool.query(`SELECT min_withdraw_sats, default_network_fee_sats FROM system_settings WHERE id = 1`), pool.query(`SELECT balance_sats FROM users WHERE id = $1`, [req.user.id])]);
  const minSats = Number(sRes.rows[0].min_withdraw_sats), avail = Number(uRes.rows[0].balance_sats);
  const est = await estimateWithdrawalFee({ addressType, fallbackFeeSats: Number(sRes.rows[0].default_network_fee_sats) });
  const totalDeductedSats = amountSats + est.networkFeeSats;
  const feeQuoteToken = normAddr && amountSats >= minSats ? signFeeQuoteToken({ sub: req.user.id, btcAddress: normAddr, amountSats, networkFeeSats: est.networkFeeSats, totalDeductedSats }) : null;
  res.json({ requestedAmountSats: amountSats, userReceivesSats: amountSats, ...est, totalDeductedSats, minWithdrawSats: minSats, availableBalanceSats: avail, canWithdraw: Boolean(normAddr) && amountSats >= minSats && avail >= totalDeductedSats, feePaidBy: 'user', feeQuoteToken });
});

router.post('/withdraw', requireAuth, withdrawLimiter, async (req, res) => {
  try {
    const { walletProvider, btcAddress, amountSats, password, feeQuoteToken, totpCode } = z.object({
      walletProvider: z.enum(SUPPORTED_WALLETS), btcAddress: z.string(), amountSats: z.number().int().positive(), password: z.string().min(1), feeQuoteToken: z.string().min(10), totpCode: z.string().optional()
    }).parse(req.body);
    const addrCheck = validateMainnetBtcAddress(btcAddress);
    if (!addrCheck.valid) return res.status(400).json({ error: addrCheck.reason });
    let quote;
    try { quote = verifyFeeQuoteToken(feeQuoteToken); } catch { return res.status(400).json({ error: 'Fee quote expired' }); }
    if (quote.sub !== req.user.id || quote.btcAddress !== addrCheck.address || Number(quote.amountSats) !== amountSats) return res.status(400).json({ error: 'Withdrawal details changed after fee preview' });

    const wd = await withTransaction(async (client) => {
      const minSats = Number((await client.query(`SELECT min_withdraw_sats FROM system_settings WHERE id = 1`)).rows[0].min_withdraw_sats);
      if (amountSats < minSats) throw new Error(`MIN:${minSats}`);
      const feeSats = Number(quote.networkFeeSats), totalDeducted = amountSats + feeSats;
      const uRes = await client.query(`SELECT username, balance_sats, password_hash, country_code, two_factor_enabled, two_factor_secret FROM users WHERE id = $1 FOR UPDATE`, [req.user.id]);
      const u = uRes.rows[0];
      const cr = await client.query(`SELECT service_status FROM country_rules WHERE country_code = $1`, [u.country_code]);
      if (cr.rows[0]?.service_status === 'blocked') throw new Error('COUNTRY_BLOCKED');
      if (!(await bcrypt.compare(password, u.password_hash))) throw new Error('INVALID_PASSWORD');
      if (u.two_factor_enabled && !verifyTotpCode(u.two_factor_secret, totpCode || '')) throw new Error('INVALID_2FA');
      if (Number(u.balance_sats) < totalDeducted) throw new Error('INSUFFICIENT');

      const newBal = Number(u.balance_sats) - totalDeducted;
      await client.query(`UPDATE users SET balance_sats = $1, locked_sats = locked_sats + $2, updated_at = NOW() WHERE id = $3`, [newBal, totalDeducted, req.user.id]);
      const wdRes = await client.query(`INSERT INTO withdrawals (user_id, wallet_provider, btc_address, amount_sats, network_fee_sats, total_deducted_sats, security_verified, ip_address) VALUES ($1,$2,$3,$4,$5,$6,TRUE,$7) RETURNING *`, [req.user.id, walletProvider, addrCheck.address, amountSats, feeSats, totalDeducted, req.ip]);
      await client.query(`INSERT INTO ledger_entries (user_id, entry_type, amount_sats, balance_after_sats, reference_type, reference_id, description) VALUES ($1,'withdrawal_lock',$2,$3,'withdrawal',$4,$5)`, [req.user.id, -totalDeducted, newBal, wdRes.rows[0].id, `Withdraw ${amountSats} + fee ${feeSats} SAT to ${walletProvider}`]);
      await client.query(`INSERT INTO admin_notifications (type, title, message, reference_id) VALUES ('withdrawal_requested',$1,$2,$3)`, [`ახალი BTC გატანა: ${amountSats} SAT`, `${u.username} → ${walletProvider}: ${addrCheck.address}`, wdRes.rows[0].id]);
      return wdRes.rows[0];
    });
    res.status(201).json({ withdrawal: wd });
  } catch (err) {
    if (err.message === 'COUNTRY_BLOCKED') return res.status(403).json({ error: 'Blocked in jurisdiction' });
    if (err.message === 'INVALID_PASSWORD') return res.status(401).json({ error: 'Password verification failed' });
    if (err.message === 'INVALID_2FA') return res.status(401).json({ error: 'Invalid 2FA code' });
    if (err.message?.startsWith('MIN:')) return res.status(400).json({ error: `Min withdraw ${err.message.split(':')[1]} SAT` });
    if (err.message === 'INSUFFICIENT') return res.status(400).json({ error: 'Insufficient balance including fee' });
    res.status(400).json({ error: err.message });
  }
});

router.get('/withdrawals', requireAuth, async (req, res) => {
  const { rows } = await pool.query(`SELECT id, wallet_provider, btc_address, amount_sats, network_fee_sats, total_deducted_sats, txid, status, rejection_reason, security_verified, created_at, updated_at FROM withdrawals WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`, [req.user.id]);
  res.json({ withdrawals: rows });
});

router.get('/tx-status/:txid', requireAuth, async (req, res) => {
  if (!/^[0-9a-fA-F]{64}$/.test(req.params.txid)) return res.status(400).json({ error: 'Invalid TXID' });
  try {
    const r = await fetch(`https://mempool.space/api/tx/${req.params.txid}/status`);
    if (!r.ok) return res.status(404).json({ error: 'Transaction not found yet' });
    const st = await r.json();
    res.json({ txid: req.params.txid, confirmed: Boolean(st.confirmed), blockHeight: st.block_height || null, explorerUrl: `https://mempool.space/tx/${req.params.txid}` });
  } catch { res.status(503).json({ error: 'Explorer unreachable' }); }
});

export default router;
