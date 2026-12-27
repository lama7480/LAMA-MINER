import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { pool } from '../src/config/db.js';
dotenv.config();

async function seedAdmin() {
  const password = process.env.ADMIN_PASSWORD;
  if (!password || password.length < 12) throw new Error('Set ADMIN_PASSWORD (min 12 chars)');
  const hash = await bcrypt.hash(password, 12);
  await pool.query(
    `INSERT INTO users (username, email, password_hash, role, referral_code, age_confirmed, terms_accepted_at)
     VALUES ($1,$2,$3,'admin',$4,TRUE,NOW()) ON CONFLICT (email) DO UPDATE SET role = 'admin', password_hash = EXCLUDED.password_hash, username = EXCLUDED.username`,
    [process.env.ADMIN_USERNAME || 'lamaminer_admin', (process.env.ADMIN_EMAIL || 'admin@lamaminer.com').toLowerCase(), hash, 'LAMA' + crypto.randomBytes(3).toString('hex').toUpperCase()]
  );
  console.log('Admin seeded.');
  await pool.end();
}
seedAdmin().catch((e) => { console.error(e); process.exit(1); });
