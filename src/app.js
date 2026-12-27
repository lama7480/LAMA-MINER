import express from 'express';
import path from 'node:path';
import helmet from 'helmet';
import cors from 'cors';

import { checkDbHealth } from './config/db.js';
import { checkMaintenanceMode } from './middleware/auth.js';

import authRoutes from './routes/auth.routes.js';
import adsRoutes from './routes/ads.routes.js';
import tasksRoutes from './routes/tasks.routes.js';
import referralsRoutes from './routes/referrals.routes.js';
import walletRoutes from './routes/wallet.routes.js';
import miningRoutes from './routes/mining.routes.js';
import paymentsRoutes, { btcpayWebhookHandler } from './routes/payments.routes.js';
import complianceRoutes from './routes/compliance.routes.js';
import advertisersRoutes from './routes/advertisers.routes.js';
import mediaRoutes from './routes/media.routes.js';
import engagementRoutes from './routes/engagement.routes.js';
import adminRoutes from './routes/admin.routes.js';

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.CORS_ORIGIN || false }));

app.post(
  '/api/payments/webhook/btcpay',
  express.raw({ type: 'application/json', limit: '200kb' }),
  btcpayWebhookHandler
);

app.use(express.json({ limit: '200kb' }));

app.get('/health', async (_req, res) => {
  try {
    const ok = await checkDbHealth();
    res.status(ok ? 200 : 503).json({
      ok,
      service: 'LAMA MINER API'
    });
  } catch {
    res.status(503).json({
      ok: false,
      service: 'LAMA MINER API'
    });
  }
});

app.use(checkMaintenanceMode);

app.use('/api/auth', authRoutes);
app.use('/api/ads', adsRoutes);
app.use('/api/tasks', tasksRoutes);
app.use('/api/referrals', referralsRoutes);
app.use('/api/wallet', walletRoutes);
app.use('/api/mining', miningRoutes);
app.use('/api/payments', paymentsRoutes);
app.use('/api/compliance', complianceRoutes);
app.use('/api/advertisers', advertisersRoutes);
app.use('/api/media', mediaRoutes);
app.use('/api/engagement', engagementRoutes);
app.use('/api/admin', adminRoutes);

app.use(express.static(path.resolve('public')));

app.use('/api', (req, res) =>
  res.status(404).json({
    error: 'API endpoint not found',
    path: req.path
  })
);

app.use((err, _req, res, _next) => {
  if (err?.name === 'ZodError') {
    return res.status(400).json({
      error: 'Invalid request',
      details: err.issues
    });
  }

  const status = err.status || 500;

  if (status >= 500) console.error(err);

  res.status(status).json({
    error: status >= 500
      ? 'Internal server error'
      : err.message
  });
});

export default app;
