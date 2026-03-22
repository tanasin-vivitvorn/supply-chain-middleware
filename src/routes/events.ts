import { Router, Request, Response } from 'express';
import Bull from 'bull';
import { uploadToIPFS } from '../ipfs/pinata';
import { submitWinterEvent, WinterEventType } from '../winter/cardano';
import { updateBlockchainEvent, checkTxConfirmed } from '../odoo/client';
import logger from '../utils/logger';

const router = Router();

// ── Job Queue (Bull + Redis) ──────────────────────────────────────────────
const eventQueue = new Bull('blockchain-events', {
  redis: process.env.REDIS_URL || 'redis://localhost:6379',
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: 'exponential', delay: 15_000 },
    removeOnComplete: 100,
    removeOnFail:     200,
  },
});

// ── Auth ──────────────────────────────────────────────────────────────────
function verifySecret(req: Request, res: Response, next: Function) {
  if (req.headers['x-middleware-secret'] !== process.env.MIDDLEWARE_SECRET)
    return res.status(401).json({ error: 'Unauthorized' });
  next();
}

// ── Core pipeline (runs in worker) ───────────────────────────────────────
async function processEvent(job: Bull.Job) {
  const { eventId, eventType, trigger, resModel, resId, payload } = job.data;
  logger.info(`[Queue] Processing event #${eventId} attempt ${job.attemptsMade + 1} — ${trigger}`);

  // 1. Upload to Pinata IPFS
  const ipfsCid = await uploadToIPFS(payload, `${resModel}_${resId}_${trigger}_${Date.now()}`);
  logger.info(`[IPFS] CID: ${ipfsCid}`);

  // 2. Save CID to Odoo immediately
  await updateBlockchainEvent(eventId, { ipfsCid, state: 'submitted' });

  // 3. Anchor on Cardano via Winter Protocol
  const result = await submitWinterEvent({
    eventType: eventType as WinterEventType,
    cid: ipfsCid, trigger, resModel, resId,
  });
  logger.info(`[Cardano] TxHash: ${result.txHash}`);

  // 4. Update Odoo with tx hash
  await updateBlockchainEvent(eventId, {
    ipfsCid, txHash: result.txHash, assetId: result.assetId, state: 'submitted',
  });

  return { ipfsCid, txHash: result.txHash, assetId: result.assetId };
}

// ── Worker (3 concurrent) ────────────────────────────────────────────────
eventQueue.process(3, async (job) => {
  try {
    return await processEvent(job);
  } catch (err: any) {
    if (job.attemptsMade >= (job.opts.attempts || 5) - 1) {
      await updateBlockchainEvent(job.data.eventId, {
        state: 'failed', errorMessage: err.message,
      }).catch(() => {});
    }
    throw err;
  }
});

eventQueue.on('completed', (job, r) => logger.info(`[Queue] Job ${job.id} done — TxHash: ${r?.txHash}`));
eventQueue.on('failed',    (job, e) => logger.error(`[Queue] Job ${job.id} failed: ${e.message}`));

// ── POST /api/events — enqueue from Odoo ─────────────────────────────────
router.post('/events', verifySecret, async (req: Request, res: Response) => {
  const { eventId, eventType, trigger, resModel, resId, payload } = req.body;
  if (!eventId || !eventType || !payload)
    return res.status(400).json({ error: 'Missing: eventId, eventType, payload' });

  try {
    const job = await eventQueue.add(
      { eventId, eventType, trigger, resModel, resId, payload },
      { jobId: `event-${eventId}` }   // dedup: won't double-queue same event
    );
    logger.info(`[Events] Queued event #${eventId} → job ${job.id}`);
    return res.status(202).json({ queued: true, eventId, jobId: job.id });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /api/events/retry ────────────────────────────────────────────────
router.post('/events/retry', verifySecret, async (req: Request, res: Response) => {
  const { eventId, eventType, trigger, resModel, resId, payload } = req.body;
  try {
    const existing = await eventQueue.getJob(`event-${eventId}`);
    if (existing) await existing.remove();
    const job = await eventQueue.add(
      { eventId, eventType, trigger, resModel, resId, payload },
      { jobId: `event-${eventId}`, attempts: 3 }
    );
    return res.status(202).json({ queued: true, jobId: job.id });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /api/events/check-confirmation — polled by Odoo cron ────────────
router.post('/events/check-confirmation', verifySecret, async (req: Request, res: Response) => {
  const { txHash, eventId } = req.body;
  if (!txHash) return res.status(400).json({ error: 'txHash required' });
  try {
    const confirmed = await checkTxConfirmed(txHash);
    if (confirmed && eventId) {
      await updateBlockchainEvent(eventId, { state: 'confirmed' });
      logger.info(`[Confirm] Event #${eventId} confirmed. TxHash: ${txHash}`);
    }
    return res.json({ confirmed, txHash });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, confirmed: false });
  }
});

// ── POST /api/events/confirm — Blockfrost webhook push ───────────────────
router.post('/events/confirm', verifySecret, async (req: Request, res: Response) => {
  const { txHash, eventId } = req.body;
  if (!txHash && !eventId) return res.status(400).json({ error: 'Provide txHash or eventId' });
  try {
    if (eventId) await updateBlockchainEvent(eventId, { state: 'confirmed' });
    logger.info(`[Confirm] Webhook confirmed event #${eventId}. TxHash: ${txHash}`);
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /api/events/queue-stats ───────────────────────────────────────────
router.get('/events/queue-stats', verifySecret, async (_req, res) => {
  try {
    const [waiting, active, completed, failed, delayed] = await Promise.all([
      eventQueue.getWaitingCount(), eventQueue.getActiveCount(),
      eventQueue.getCompletedCount(), eventQueue.getFailedCount(), eventQueue.getDelayedCount(),
    ]);
    return res.json({ waiting, active, completed, failed, delayed });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});


// ── GET /api/wallet — return signing wallet address + balance ─────────────
router.get('/wallet', verifySecret, async (_req, res) => {
  try {
    const mnemonic   = process.env.WALLET_MNEMONIC
    const projectId  = process.env.BLOCKFROST_PROJECT_ID!
    const network    = process.env.BLOCKFROST_NETWORK || 'preprod'

    if (!mnemonic || mnemonic.includes('word1')) {
      return res.status(503).json({ error: 'WALLET_MNEMONIC not configured' })
    }

    // Get address from MeshWallet
    const { BlockfrostProvider, MeshWallet } = await import('@meshsdk/core')
    const provider = new BlockfrostProvider(projectId)
    const wallet   = new MeshWallet({
      networkId: network === 'mainnet' ? 1 : 0,
      fetcher:   provider,
      submitter: provider,
      key: { type: 'mnemonic', words: mnemonic.split(' ') },
    })
    const address = await wallet.getChangeAddress()

    // Query balance directly from Blockfrost REST API — most reliable
    const baseUrl = network === 'mainnet'
      ? 'https://cardano-mainnet.blockfrost.io/api/v0'
      : 'https://cardano-preprod.blockfrost.io/api/v0'

    const bfRes = await fetch(`${baseUrl}/addresses/${address}`, {
      headers: { project_id: projectId },
    })

    if (!bfRes.ok) {
      // 404 = address exists but has never received funds yet
      if (bfRes.status === 404) {
        return res.json({ address, balance: '0', network, funded: false })
      }
      throw new Error(`Blockfrost error: HTTP ${bfRes.status}`)
    }

    const data     = await bfRes.json()
    const lovelace = data.amount?.find((a: any) => a.unit === 'lovelace')
    const balance  = lovelace?.quantity || '0'
    const ada      = (parseInt(balance) / 1_000_000).toFixed(2)

    logger.info(`[Wallet] ${address.slice(0, 20)}… balance: ${ada} ADA`)
    return res.json({ address, balance, ada, network, funded: parseInt(balance) > 2_000_000 })

  } catch (err: any) {
    logger.error(`[Wallet] ${err.message}`)
    return res.status(500).json({ error: err.message })
  }
})

// ── GET /api/health ───────────────────────────────────────────────────────
router.get('/health', async (_req, res) => {
  const [waiting, active, failed] = await Promise.all([
    eventQueue.getWaitingCount().catch(() => -1),
    eventQueue.getActiveCount().catch(() => -1),
    eventQueue.getFailedCount().catch(() => -1),
  ]);
  res.json({
    status: 'ok', service: 'supply-chain-middleware',
    timestamp: new Date().toISOString(),
    network: process.env.BLOCKFROST_NETWORK || 'preprod',
    queue: { waiting, active, failed },
  });
});

export default router;
