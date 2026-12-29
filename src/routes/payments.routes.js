import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { actionLimiter } from '../middleware/rateLimit.js';
import { creditUserBalance, recordPlatformRevenue } from '../utils/accounting.js';
import { createDepositInvoice, getInvoice, isBtcPayConfigured, verifyBtcPaySignature } from '../services/btcGateway.js';
import { activatePaidSocialCampaign } from './advertisers.routes.js';

const router = Router();

router.post('/deposit-invoice', requireAuth, actionLimiter, async (req, res) => {
  try {
    if (!isBtcPayConfigured()) return res.status(503).json({ error: 'BTC deposit gateway not configured' });
    const { amountSats } = z.object({ amountSats: z.number().int().min(1000).max(100000000) }).parse(req.body);
    const invoice = await createDepositInvoice({
      amountSats, userId: req.user.id, orderId: `DEP-${req.user.id.slice(0, 8)}-${Date.now()}`, redirectUrl: process.env.APP_PUBLIC_URL
    });
    const { rows } = await pool.query(
      `INSERT INTO btc_deposits (user_id, btcpay_invoice_id, checkout_link, requested_sats, status) VALUES ($1,$2,$3,$4,'New') RETURNING *`,
      [req.user.id, invoice.id, invoice.checkoutLink, amountSats]
    );
    res.status(201).json({ deposit: rows[0] });
  } catch (err) {
    if (err.name === 'ZodError') return res.status(400).json({ error: err.errors });
    res.status(500).json({ error: err.message || 'Could not create deposit invoice' });
  }
});

router.get('/deposits', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, btcpay_invoice_id, checkout_link, requested_sats, settled_sats, status, settled_at, created_at
    FROM btc_deposits WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
    [req.user.id]
  );
  res.json({ deposits: rows });
});

export async function btcpayWebhookHandler(req, res) {
  try {
    if (!verifyBtcPaySignature(req.body, req.headers['btcpay-sig'])) {
      return res.status(401).json({ error: 'Invalid BTCPay webhook signature' });
    }
    const event = JSON.parse(req.body.toString('utf8'));
    const deliveryId = event.deliveryId || `${event.type}-${event.invoiceId || event.payoutId}-${event.timestamp}`;
    const handled = await withTransaction(async (client) => {
      const dup = await client.query(
        `INSERT INTO webhook_deliveries (delivery_id, provider, event_type) VALUES ($1,'btcpay',$2) ON CONFLICT (delivery_id) DO NOTHING RETURNING delivery_id`,
        [deliveryId, event.type || 'unknown']
      );
      if (dup.rowCount === 0) return { duplicate: true };
      if (event.type === 'InvoiceSettled' && event.invoiceId) {
        const liveInv = await getInvoice(event.invoiceId);
        if (liveInv.status !== 'Settled') return { ignored: true };
        const adRes = await client.query(`SELECT * FROM ads WHERE btcpay_invoice_id = $1 FOR UPDATE`, [event.invoiceId]);
        if (adRes.rowCount > 0 && adRes.rows[0].payment_status !== 'paid') {
          const ad = adRes.rows[0];
          await client.query(`UPDATE ads SET payment_status = 'paid', status = 'active' WHERE id = $1`, [ad.id]);
          await recordPlatformRevenue(client, { sourceType: 'ad_campaign', referenceId: ad.id, grossSats: ad.total_budget_sats, operatingCostSats: 0, paymentFeeSats: 0, notes: `BTCPay Funded Ad: ${ad.title}` });
          return { ok: true, adActivated: ad.id };
        }
        const socRes = await client.query(`SELECT * FROM social_ad_campaigns WHERE btcpay_invoice_id = $1 FOR UPDATE`, [event.invoiceId]);
        if (socRes.rowCount > 0 && socRes.rows[0].payment_status !== 'paid') {
          const { campaign } = await activatePaidSocialCampaign(client, socRes.rows[0]);
          return { ok: true, socialCampaignActivated: campaign.id };
        }
        const depRes = await client.query(`SELECT * FROM btc_deposits WHERE btcpay_invoice_id = $1 FOR UPDATE`, [event.invoiceId]);
        const dep = depRes.rows[0];
        if (!dep || dep.status === 'Settled') return { alreadySettled: true };
        const settledSats = Math.round(Number(liveInv.amount) * 100000000);
        await client.query(`UPDATE btc_deposits SET status = 'Settled', settled_sats = $1, settled_at = NOW() WHERE id = $2`, [settledSats, dep.id]);
        await creditUserBalance(client, { userId: dep.user_id, amountSats: settledSats, entryType: 'deposit', referenceType: 'btc_deposit', referenceId: dep.id, description: `BTC deposit (${event.invoiceId})` });
      }
      if ((event.type === 'InvoiceExpired' || event.type === 'InvoiceInvalid') && event.invoiceId) {
        const st = event.type === 'InvoiceExpired' ? 'Expired' : 'Invalid';
        await client.query(`UPDATE btc_deposits SET status = $1 WHERE btcpay_invoice_id = $2 AND status IN ('New','Processing')`, [st, event.invoiceId]);
        await client.query(`UPDATE ads SET payment_status = 'expired' WHERE btcpay_invoice_id = $1 AND payment_status = 'pending_payment'`, [event.invoiceId]);
        await client.query(`UPDATE social_ad_campaigns SET payment_status = 'expired' WHERE btcpay_invoice_id = $1 AND payment_status = 'pending_payment'`, [event.invoiceId]);
      }
      if ((event.type === 'PayoutUpdated' || event.type === 'PayoutStateChanged') && event.payoutId) {
        const txid = event.proof?.transactionId || event.txId || null;
        if (event.payoutState === 'Completed' && txid) {
          const wd = await client.query(`UPDATE withdrawals SET status = 'completed', txid = $1, updated_at = NOW() WHERE btcpay_payout_id = $2 RETURNING *`, [txid, event.payoutId]);
          if (wd.rowCount > 0) {
            await client.query(`INSERT INTO user_notifications (user_id, type, title, message, txid) VALUES ($1,'withdrawal_approved','BTC Withdrawal Confirmed!',$2,$3)`,
              [wd.rows[0].user_id, `Broadcasted ${wd.rows[0].amount_sats} SAT`, txid]);
          }
        }
      }
      return { ok: true };
    });
    res.json(handled);
  } catch (err) {
    console.error('BTCPay webhook error:', err);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
}

export default router;
