import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import eventsRouter from './routes/events';
import logger from './utils/logger';

const app  = express();
const PORT = process.env.PORT || 3001;

// ── Middleware ────────────────────────────────────────────────────────────
app.use(helmet());
app.use(cors({ origin: process.env.ALLOWED_ORIGINS?.split(',') || '*' }));
app.use(express.json({ limit: '5mb' }));

// ── Routes ────────────────────────────────────────────────────────────────
app.use('/api', eventsRouter);

app.get('/', (_req, res) => {
  res.json({
    service: 'Supply Chain Blockchain Middleware',
    version: '1.0.0',
    stack:   'Odoo19 ↔ Pinata IPFS ↔ Winter Protocol ↔ Cardano',
  });
});

// ── Start ─────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  logger.info(`🚀 Middleware running on port ${PORT}`);
  logger.info(`🔗 Cardano network: ${process.env.BLOCKFROST_NETWORK || 'preprod'}`);
  logger.info(`📦 IPFS: Pinata`);
});

export default app;
