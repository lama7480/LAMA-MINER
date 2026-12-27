import 'dotenv/config';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { pool } from '../src/config/db.js';

async function seedAdmin() {
  try {
    const password = process.env.ADMIN_PASSWORD;

    if (!password || password.length < 12) {
      throw new Error('Set ADMIN_PASSWORD (minimum 12 characters).');
    }

    const username = process.env.ADMIN_USERNAME || 'lamaminer_admin';
    const email = (
      process.env.ADMIN_EMAIL || 'admin@lamaminer.com'
    ).trim().toLowerCase();

    if (!email || !username) {
      throw new Error('ADMIN_EMAIL and ADMIN_USERNAME are required.');
    }

    const hash = await bcrypt.hash(password, 12);

    const referralCode =
      'LAMA' + crypto.randomBytes(3).toString('hex').toUpperCase();

    await pool.query(
      `INSERT INTO users (
        username,
        email,
        password_hash,
        role,
        referral_code,
        age_confirmed,
        terms_accepted_at
      )
      VALUES ($1, $2, $3, 'admin', $4, TRUE, NOW())
      ON CONFLICT (email)
      DO UPDATE SET
        role = 'admin',
        password_hash = EXCLUDED.password_hash,
        username = EXCLUDED.username`,
      [username, email, hash, referralCode]
    );

    console.log('Admin seeded successfully.');
  } catch (error) {
    console.error('Admin seeding failed:', error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

seedAdmin();
