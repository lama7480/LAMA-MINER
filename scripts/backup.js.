import fs from 'fs/promises';
import path from 'path';
import dotenv from 'dotenv';
import { pool } from '../src/config/db.js';
dotenv.config();

async function runBackup() {
  const tables = ['system_settings','platform_pool_state','country_rules','users','user_wallets','ads','ad_views','tasks','task_submissions','social_ad_campaigns','media_items','referral_commissions','btc_deposits','withdrawals','ledger_entries','platform_revenue_ledger','admin_audit_logs'];
  const snapshot = { exportedAt: new Date().toISOString(), tables: {} };
  for (const t of tables) snapshot.tables[t] = (await pool.query(`SELECT * FROM ${t}`)).rows;
  await fs.mkdir(path.resolve('backups'), { recursive: true });
  const file = path.resolve('backups', `lama-miner-backup-${Date.now()}.json`);
  await fs.writeFile(file, JSON.stringify(snapshot, null, 2), 'utf8');
  console.log(`Backup saved: ${file}`);
  await pool.end();
}
runBackup().catch((e) => { console.error(e); process.exit(1); });
