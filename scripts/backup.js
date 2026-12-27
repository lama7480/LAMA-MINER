
import fs from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import { pool } from '../src/config/db.js';

dotenv.config();

async function runBackup() {
  let client;

  try {
    client = await pool.connect();

    await client.query(
      'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
    );

    const { rows: tables } = await client.query(`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public'
      ORDER BY tablename
    `);

    const snapshot = {
      exportedAt: new Date().toISOString(),
      schema: 'public',
      tables: {}
    };

    for (const { tablename } of tables) {
      const safeName = tablename.replace(/"/g, '""');

      const { rows } = await client.query(
        `SELECT * FROM public."${safeName}"`
      );

      snapshot.tables[tablename] = rows;
    }

    await client.query('COMMIT');

    const backupDir = path.resolve('backups');
    await fs.mkdir(backupDir, { recursive: true });

    const filename =
      `lama-miner-backup-${Date.now()}.json`;

    const file = path.join(backupDir, filename);
    const temporaryFile = `${file}.tmp`;

    await fs.writeFile(
      temporaryFile,
      JSON.stringify(snapshot, null, 2),
      { encoding: 'utf8', mode: 0o600 }
    );

    await fs.rename(temporaryFile, file);

    console.log(`Backup saved: ${file}`);
    console.log(`Tables exported: ${tables.length}`);
  } catch (error) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Transaction may already be closed.
      }
    }

    console.error('Backup failed:', error.message);
    process.exitCode = 1;
  } finally {
    client?.release();

    try {
      await pool.end();
    } catch (error) {
      console.error('Database pool shutdown failed:', error.message);
      process.exitCode = 1;
    }
  }
}

runBackup();
