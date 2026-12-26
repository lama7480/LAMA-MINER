import dotenv from 'dotenv';
import app from './app.js';
import { checkDbHealth, pool, withTransaction } from './config/db.js';
import { runMigrations } from './config/migrate.js';
import { cleanupExpiredAdSessions } from './routes/ads.routes.js';

dotenv.config();

for (const key of ['DATABASE_URL', 'JWT_SECRET', 'JWT_REFRESH_SECRET']) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

const PORT = Number(process.env.PORT || 4000);

async function start() {
  if (!(await checkDbHealth())) {
    throw new Error('Database health check failed');
  }

  await runMigrations();

  const timer = setInterval(() => {
    withTransaction((c) => cleanupExpiredAdSessions(c)).catch(() => {});
  }, 60_000);

  const server = app.listen(PORT, () => {
    console.log(`LAMA MINER API running on port ${PORT}`);
  });

  const shutdown = () => {
    clearInterval(timer);
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start().catch((err) => {
  console.error('Startup failed:', err);
  process.exit(1);
});
