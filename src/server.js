import dotenv from 'dotenv';
dotenv.config();

import app from './app.js';
import { checkDbHealth, pool, withTransaction } from './config/db.js';
import { cleanupExpiredAdSessions } from './routes/ads.routes.js';

for (const key of ['DATABASE_URL', 'JWT_SECRET', 'JWT_REFRESH_SECRET']) {
  if (!process.env[key]) throw new Error(`Missing environment variable: ${key}`);
}

const port = Number(process.env.PORT || 4000);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('Invalid PORT');
}

if (!(await checkDbHealth())) {
  throw new Error('Database health check failed');
}

const timer = setInterval(
  () => withTransaction(cleanupExpiredAdSessions)
    .catch(e => console.error('Cleanup failed:', e.message)),
  60000
);

timer.unref();

const server = app.listen(port, () =>
  console.log(`LAMA MINER listening on ${port}`)
);

let closing = false;

async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(timer);

  server.close(async () => {
    await pool.end();
    process.exit(0);
  });

  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
