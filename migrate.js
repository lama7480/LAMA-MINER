import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { pool, withTransaction } from './db.js';
dotenv.config();
const here = path.dirname(fileURLToPath(import.meta.url));
export async function runMigrations() {
  const schema = await fs.readFile(path.resolve(here, '../../database/schema.sql'), 'utf8');
  await withTransaction((client) => client.query(schema));
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runMigrations().then(() => console.log('Database schema applied.')).catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => pool.end());
}
