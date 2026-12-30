import fs from 'fs/promises';
import path from 'path';
import dotenv from 'dotenv';
import { pathToFileURL } from 'url';
import { pool, withTransaction } from './db.js';
dotenv.config();

export async function runMigrations() {
  const sql = await fs.readFile(path.resolve('schema.sql'), 'utf8');
  await withTransaction(async (client) => { await client.query(sql); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMigrations()
    .then(async () => { console.log('Schema applied safely.'); await pool.end(); })
    .catch(async (err) => { console.error(err); await pool.end(); process.exit(1); });
}
