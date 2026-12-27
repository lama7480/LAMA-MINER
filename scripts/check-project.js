import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pool } from '../src/config/db.js';

async function runBackup() {
  let client;
  let transactionStarted = false;

  try {
    client = await pool.connect();

    await client.query(
      'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
    );
    transactionStarted = true;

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
    transactionStarted = false;

    const backupDir = path.resolve('backups');
    await fs.mkdir(backupDir, { recursive: true });

    const filename = `lama-miner-backup-${Date.now()}.json`;
    const file = path.join(backupDir, filename);
    const temporaryFile = `${file}.tmp`;

    try {
      await fs.writeFile(
        temporaryFile,
        JSON.stringify(snapshot, null, 2),
        { encoding: 'utf8', mode: 0o600, flag: 'wx' }
      );

      await fs.rename(temporaryFile, file);
    } catch (error) {
      await fs.rm(temporaryFile, { force: true });
      throw error;
    }

    console.log(`Backup saved: ${file}`);
    console.log(`Tables exported: ${tables.length}`);
  } catch (error) {
    if (client && transactionStarted) {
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
