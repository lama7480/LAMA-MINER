
export function sats(value, name = 'amount') {
  if (
    typeof value === 'number' &&
    (!Number.isSafeInteger(value) || value < 0)
  ) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }

  if (
    typeof value !== 'bigint' &&
    typeof value !== 'number' &&
    (typeof value !== 'string' || !/^\d+$/.test(value))
  ) {
    throw new Error(`${name} must be an integer number of satoshis`);
  }

  let amount;

  try {
    amount = BigInt(value);
  } catch {
    throw new Error(`${name} must be an integer number of satoshis`);
  }

  if (amount < 0n) {
    throw new Error(`${name} cannot be negative`);
  }

  return amount;
}

export function calculate5050Split(
  grossSats,
  operatingCostSats,
  paymentFeeSats,
  ownerBps = 5000,
  poolBps = 5000
) {
  const gross = sats(grossSats, 'gross');
  const op = sats(operatingCostSats, 'operating costs');
  const fee = sats(paymentFeeSats, 'payment fees');

  if (
    !Number.isSafeInteger(ownerBps) ||
    !Number.isSafeInteger(poolBps) ||
    ownerBps < 0 ||
    poolBps < 0 ||
    ownerBps > 10000 ||
    poolBps > 10000 ||
    ownerBps + poolBps !== 10000
  ) {
    throw new Error('Split basis points must sum to 10000');
  }

  const net = gross - op - fee;

  if (net < 0n) {
    throw new Error('Costs exceed gross revenue');
  }

  const owner = net * BigInt(ownerBps) / 10000n;

  return {
    grossSats: gross.toString(),
    operatingCostSats: op.toString(),
    paymentFeeSats: fee.toString(),
    netRevenueSats: net.toString(),
    ownerShareSats: owner.toString(),
    userPoolShareSats: (net - owner).toString()
  };
}

// IMPORTANT: Call this function inside a database transaction.
export async function creditUserBalance(
  client,
  {
    userId,
    amountSats,
    entryType,
    referenceType = null,
    referenceId = null,
    description = ''
  }
) {
  if (!userId || typeof entryType !== 'string' || !entryType.trim()) {
    throw new Error('INVALID_CREDIT_DATA');
  }

  const amount = sats(amountSats);

  if (amount <= 0n) {
    throw new Error('Credit must be positive');
  }

  const { rows } = await client.query(
    'SELECT balance_sats FROM users WHERE id = $1 FOR UPDATE',
    [userId]
  );

  if (!rows[0]) {
    throw new Error('User not found');
  }

  const balance = BigInt(rows[0].balance_sats) + amount;

  const updated = await client.query(
    `UPDATE users
     SET balance_sats = $1,
         total_earned_sats = COALESCE(total_earned_sats, 0) + $2,
         updated_at = NOW()
     WHERE id = $3`,
    [balance.toString(), amount.toString(), userId]
  );

  if (updated.rowCount !== 1) {
    throw new Error('USER_BALANCE_UPDATE_FAILED');
  }

  await client.query(
    `INSERT INTO ledger_entries
     (user_id, entry_type, amount_sats, balance_after_sats,
      reference_type, reference_id, description)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      userId,
      entryType,
      amount.toString(),
      balance.toString(),
      referenceType,
      referenceId,
      description
    ]
  );

  return balance.toString();
}

// IMPORTANT: Call this function inside a database transaction.
export async function recordPlatformRevenue(
  client,
  {
    sourceType,
    referenceId = null,
    grossSats,
    operatingCostSats = 0,
    paymentFeeSats = 0,
    notes = ''
  }
) {
  if (typeof sourceType !== 'string' || !sourceType.trim()) {
    throw new Error('INVALID_REVENUE_SOURCE');
  }

  const { rows } = await client.query(
    `SELECT owner_split_bps, pool_split_bps
     FROM system_settings
     WHERE id = 1
     FOR SHARE`
  );

  if (!rows[0]) {
    throw new Error('Platform revenue settings are missing');
  }

  const split = calculate5050Split(
    grossSats,
    operatingCostSats,
    paymentFeeSats,
    Number(rows[0].owner_split_bps),
    Number(rows[0].pool_split_bps)
  );

  const updated = await client.query(
    `UPDATE platform_pool_state
     SET total_gross_revenue_sats =
           total_gross_revenue_sats + $1,
         total_operating_costs_sats =
           total_operating_costs_sats + $2,
         total_payment_fees_sats =
           total_payment_fees_sats + $3,
         owner_balance_sats =
           owner_balance_sats + $4,
         user_reward_pool_sats =
           user_reward_pool_sats + $5,
         updated_at = NOW()
     WHERE id = 1`,
    [
      split.grossSats,
      split.operatingCostSats,
      split.paymentFeeSats,
      split.ownerShareSats,
      split.userPoolShareSats
    ]
  );

  if (updated.rowCount !== 1) {
    throw new Error('PLATFORM_POOL_STATE_MISSING');
  }

  await client.query(
    `INSERT INTO platform_revenue_ledger
     (source_type, reference_id, gross_revenue_sats,
      operating_cost_sats, payment_fee_sats, net_revenue_sats,
      owner_share_sats, user_reward_pool_sats, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      sourceType,
      referenceId,
      split.grossSats,
      split.operatingCostSats,
      split.paymentFeeSats,
      split.netRevenueSats,
      split.ownerShareSats,
      split.userPoolShareSats,
      notes
    ]
  );

  return split;
}

