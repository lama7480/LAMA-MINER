export function calculate5050Split(grossSats, operatingCostSats, paymentFeeSats, ownerSplitBps = 5000, poolSplitBps = 5000) {
  const gross = BigInt(grossSats), opCost = BigInt(operatingCostSats), payFee = BigInt(paymentFeeSats);
  if (gross < 0n || opCost < 0n || payFee < 0n) throw new Error('Values must be non-negative');
  if (ownerSplitBps + poolSplitBps !== 10000) throw new Error('Split basis points must sum to 10000');
  const net = gross - opCost - payFee;
  if (net < 0n) throw new Error('Operating and payment costs exceed gross revenue');
  const ownerShare = (net * BigInt(ownerSplitBps)) / 10000n;
  const userPoolShare = net - ownerShare;
  return {
    grossSats: Number(gross), operatingCostSats: Number(opCost), paymentFeeSats: Number(payFee),
    netRevenueSats: Number(net), ownerShareSats: Number(ownerShare), userPoolShareSats: Number(userPoolShare)
  };
}

export async function recordPlatformRevenue(client, { sourceType, referenceId = null, grossSats, operatingCostSats, paymentFeeSats, notes = '' }) {
  const sRes = await client.query(`SELECT owner_split_bps, pool_split_bps FROM system_settings WHERE id = 1`);
  const split = calculate5050Split(grossSats, operatingCostSats, paymentFeeSats, Number(sRes.rows[0].owner_split_bps), Number(sRes.rows[0].pool_split_bps));
  await client.query(
    `INSERT INTO platform_revenue_ledger (source_type, reference_id, gross_revenue_sats, operating_cost_sats, payment_fee_sats, net_revenue_sats, owner_share_sats, user_reward_pool_sats, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [sourceType, referenceId, split.grossSats, split.operatingCostSats, split.paymentFeeSats, split.netRevenueSats, split.ownerShareSats, split.userPoolShareSats, notes]
  );
  await client.query(
    `UPDATE platform_pool_state SET total_gross_revenue_sats = total_gross_revenue_sats + $1, total_operating_costs_sats = total_operating_costs_sats + $2,
     total_payment_fees_sats = total_payment_fees_sats + $3, owner_balance_sats = owner_balance_sats + $4, user_reward_pool_sats = user_reward_pool_sats + $5, updated_at = NOW() WHERE id = 1`,
    [split.grossSats, split.operatingCostSats, split.paymentFeeSats, split.ownerShareSats, split.userPoolShareSats]
  );
  return split;
}

export async function creditUserBalance(client, { userId, amountSats, entryType, referenceType, referenceId, description }) {
  const credit = Number(amountSats);
  if (!Number.isInteger(credit) || credit <= 0) throw new Error('Credit amount must be positive integer');
  const uRes = await client.query(`SELECT balance_sats FROM users WHERE id = $1 FOR UPDATE`, [userId]);
  if (uRes.rowCount === 0) throw new Error('User not found');
  const newBalance = Number(uRes.rows[0].balance_sats) + credit;
  await client.query(`UPDATE users SET balance_sats = $1, total_earned_sats = total_earned_sats + $2, updated_at = NOW() WHERE id = $3`, [newBalance, credit, userId]);
  await client.query(
    `INSERT INTO ledger_entries (user_id, entry_type, amount_sats, balance_after_sats, reference_type, reference_id, description) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [userId, entryType, credit, newBalance, referenceType, referenceId, description]
  );
  return newBalance;
}

export async function processReferralBonus(client, { earnerUserId, baseRewardSats, sourceType, sourceId }) {
  const uRes = await client.query(`SELECT referred_by_user_id FROM users WHERE id = $1`, [earnerUserId]);
  const referrerId = uRes.rows[0]?.referred_by_user_id;
  if (!referrerId || referrerId === earnerUserId) return 0;
  const rCheck = await client.query(`SELECT is_active, is_banned FROM users WHERE id = $1`, [referrerId]);
  if (!rCheck.rows[0] || !rCheck.rows[0].is_active || rCheck.rows[0].is_banned) return 0;
  const sRes = await client.query(`SELECT referral_commission_bps FROM system_settings WHERE id = 1`);
  const bps = Number(sRes.rows[0].referral_commission_bps);
  const commissionSats = Math.floor((Number(baseRewardSats) * bps) / 10000);
  if (commissionSats <= 0) return 0;
  await creditUserBalance(client, { userId: referrerId, amountSats: commissionSats, entryType: 'referral_bonus', referenceType: sourceType, referenceId: sourceId, description: `Referral commission (${bps / 100}%) from ${sourceType}` });
  await client.query(`INSERT INTO referral_commissions (referrer_id, referred_user_id, source_type, source_id, base_reward_sats, commission_sats) VALUES ($1,$2,$3,$4,$5,$6)`, [referrerId, earnerUserId, sourceType, sourceId, Number(baseRewardSats), commissionSats]);
  return commissionSats;
}
