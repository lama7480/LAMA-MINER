import 'dotenv/config';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { pool } from '../src/config/db.js';

async function seedAdmin() {
  try {
    const password = process.env.ADMIN_PASSWORD;

    if (!password || password.length < 12) {
      throw new Error(
        'ADMIN_PASSWORD must contain at least 12 characters.'
      );
    }

    const username = (
      process.env.ADMIN_USERNAME || 'lamaminer_admin'
    ).trim();

    const email = (
      process.env.ADMIN_EMAIL || 'admin@lamaminer.com'
    ).trim().toLowerCase();

    // Username validation
    if (
      username.length < 3 ||
      username.length > 30 ||
      !/^[a-zA-Z0-9_]+$/.test(username)
    ) {
      throw new Error(
        'Username must be 3-30 characters and contain only letters, numbers, and underscores.'
      );
    }

    // Email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (
      email.length > 254 ||
      !emailRegex.test(email)
    ) {
      throw new Error('A valid ADMIN_EMAIL address is required.');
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
    console.error(
      'Admin seeding failed:',
      error.message || error
    );
    process.exitCode = 1;
  } finally {
    try {
      await pool.end();
    } catch (closeError) {
      console.error(
        'Database connection closing failed:',
        closeError.message || closeError
      );
      process.exitCode = 1;
    }
  }
}

seedAdmin();
