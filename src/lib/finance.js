const sats = (v, name='amount') => { let n; try { n=BigInt(v); } catch { throw new Error(`${name} must be an integer number of satoshis`); } if(n<0n) throw new Error(`${name} cannot be negative`); return n; };

export function calculate5050Split(grossSats, operatingCostSats, paymentFeeSats, ownerBps=5000, poolBps=5000) {
  const gross=sats(grossSats,'gross'), op=sats(operatingCostSats,'operating costs'), fee=sats(paymentFeeSats,'payment fees');
  if(!Number.isInteger(ownerBps)||!Number.isInteger(poolBps)||ownerBps<0||poolBps<0||ownerBps+poolBps!==10000) throw new Error('Split basis points must sum to 10000');
  const net=gross-op-fee; if(net<0n) throw new Error('Costs exceed gross revenue'); const owner=net*BigInt(ownerBps)/10000n;
  return {grossSats:gross.toString(),operatingCostSats:op.toString(),paymentFeeSats:fee.toString(),netRevenueSats:net.toString(),ownerShareSats:owner.toString(),userPoolShareSats:(net-owner).toString()};
}

export async function creditUserBalance(client,{userId,amountSats,entryType,referenceType=null,referenceId=null,description}) {
  const amount=sats(amountSats); if(amount<=0n) throw new Error('Credit must be positive');
  const {rows}=await client.query('SELECT balance_sats FROM users WHERE id=$1 FOR UPDATE',[userId]); if(!rows[0]) throw new Error('User not found');
  const balance=BigInt(rows[0].balance_sats)+amount;
  await client.query('UPDATE users SET balance_sats=$1,total_earned_sats=total_earned_sats+$2,updated_at=NOW() WHERE id=$3',[balance.toString(),amount.toString(),userId]);
  await client.query('INSERT INTO ledger_entries(user_id,entry_type,amount_sats,balance_after_sats,reference_type,reference_id,description) VALUES($1,$2,$3,$4,$5,$6,$7)',[userId,entryType,amount.toString(),balance.toString(),referenceType,referenceId,description]);
  return balance.toString();
}

export async function recordPlatformRevenue(client,{sourceType,referenceId=null,grossSats,operatingCostSats=0,paymentFeeSats=0,notes=''}) {
  const {rows}=await client.query('SELECT owner_split_bps,pool_split_bps FROM system_settings WHERE id=1');
  if(!rows[0]) throw new Error('Platform revenue settings are missing');
  const split=calculate5050Split(grossSats,operatingCostSats,paymentFeeSats,Number(rows[0].owner_split_bps),Number(rows[0].pool_split_bps));
  await client.query(`INSERT INTO platform_revenue_ledger(source_type,reference_id,gross_revenue_sats,operating_cost_sats,payment_fee_sats,net_revenue_sats,owner_share_sats,user_reward_pool_sats,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[sourceType,referenceId,split.grossSats,split.operatingCostSats,split.paymentFeeSats,split.netRevenueSats,split.ownerShareSats,split.userPoolShareSats,notes]);
  await client.query(`UPDATE platform_pool_state SET total_gross_revenue_sats=total_gross_revenue_sats+$1,total_operating_costs_sats=total_operating_costs_sats+$2,total_payment_fees_sats=total_payment_fees_sats+$3,owner_balance_sats=owner_balance_sats+$4,user_reward_pool_sats=user_reward_pool_sats+$5,updated_at=NOW() WHERE id=1`,[split.grossSats,split.operatingCostSats,split.paymentFeeSats,split.ownerShareSats,split.userPoolShareSats]);
  return split;
}

export { sats };
