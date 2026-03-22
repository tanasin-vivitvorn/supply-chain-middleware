import axios from 'axios';
import logger from '../utils/logger';

const ODOO_URL      = process.env.ODOO_URL!;
const ODOO_DB       = process.env.ODOO_DB!;
const ODOO_USERNAME = process.env.ODOO_USERNAME!;
const ODOO_PASSWORD = process.env.ODOO_PASSWORD!;

let _sessionId: string | null = null;

// ── Odoo Authentication ───────────────────────────────────────────────────
async function authenticate(): Promise<string> {
  const response = await axios.post(`${ODOO_URL}/web/session/authenticate`, {
    jsonrpc: '2.0', method: 'call',
    params: { db: ODOO_DB, login: ODOO_USERNAME, password: ODOO_PASSWORD },
  });
  const sessionId = response.headers['set-cookie']
    ?.find((c: string) => c.startsWith('session_id='))
    ?.split(';')[0]?.replace('session_id=', '');
  if (!sessionId) throw new Error('Odoo authentication failed — no session cookie');
  _sessionId = sessionId;
  logger.info('[Odoo] Authenticated successfully');
  return sessionId;
}

async function getSession(): Promise<string> {
  if (!_sessionId) await authenticate();
  return _sessionId!;
}

async function callKw(model: string, method: string, args: any[], kwargs: any = {}) {
  const sessionId = await getSession();
  try {
    const response = await axios.post(
      `${ODOO_URL}/web/dataset/call_kw`,
      { jsonrpc: '2.0', method: 'call', params: { model, method, args, kwargs } },
      { headers: { Cookie: `session_id=${sessionId}` }, timeout: 15_000 }
    );
    if (response.data.error) {
      if (response.data.error.code === 100) { _sessionId = null; return callKw(model, method, args, kwargs); }
      throw new Error(JSON.stringify(response.data.error));
    }
    return response.data.result;
  } catch (error: any) {
    if (error?.response?.status === 401) { _sessionId = null; return callKw(model, method, args, kwargs); }
    throw error;
  }
}

// ── Update blockchain.event in Odoo ──────────────────────────────────────
export async function updateBlockchainEvent(
  eventId: number,
  data: {
    ipfsCid?:      string;
    txHash?:       string;
    assetId?:      string;
    state:         'submitted' | 'confirmed' | 'failed';
    errorMessage?: string;
  }
): Promise<void> {
  const vals: Record<string, any> = { state: data.state };
  if (data.ipfsCid)      vals.ipfs_cid        = data.ipfsCid;
  if (data.txHash)       vals.cardano_tx_hash  = data.txHash;
  if (data.assetId)      vals.cardano_asset_id = data.assetId;
  if (data.errorMessage) vals.error_message    = data.errorMessage;
  if (data.state === 'confirmed') {
    const now = new Date();
    vals.confirmed_at = now.toISOString().replace('T', ' ').replace('Z', '').split('.')[0];
  }
  await callKw('blockchain.event', 'write', [[eventId], vals]);
  logger.info(`[Odoo] Event #${eventId} → ${data.state}`);
}

// ── Blockfrost: check if tx is confirmed on-chain (pure axios, no SDK) ───
export async function checkTxConfirmed(txHash: string): Promise<boolean> {
  try {
    const projectId = process.env.BLOCKFROST_PROJECT_ID!;
    const network   = process.env.BLOCKFROST_NETWORK === 'mainnet' ? '' : '-preprod';
    const url = `https://cardano${network}.blockfrost.io/api/v0/txs/${txHash}`;
    const res = await axios.get(url, {
      headers: { project_id: projectId },
      timeout: 10_000,
    });
    return typeof res.data?.block_height === 'number';
  } catch (err: any) {
    if (err?.response?.status === 404) return false;
    logger.warn(`[Blockfrost] checkTxConfirmed error for ${txHash}: ${err.message}`);
    return false;
  }
}

export { callKw };
