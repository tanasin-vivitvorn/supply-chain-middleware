import {
  BlockfrostProvider,
  MeshTxBuilder,
  MeshWallet,
} from '@meshsdk/core';
import crypto from 'crypto';
import logger from '../utils/logger';

// ── Provider & Wallet Singletons ──────────────────────────────────────────
let _provider: BlockfrostProvider | null = null;
let _wallet: any = null;

function getProvider(): BlockfrostProvider {
  if (!_provider) {
    _provider = new BlockfrostProvider(process.env.BLOCKFROST_PROJECT_ID!);
  }
  return _provider;
}

async function getWallet() {
  if (!_wallet) {
    const mnemonic = process.env.WALLET_MNEMONIC!.split(' ');
    _wallet = new MeshWallet({
      networkId: process.env.BLOCKFROST_NETWORK === 'mainnet' ? 1 : 0,
      fetcher:   getProvider(),
      submitter: getProvider(),
      key: {
        type:  'mnemonic',
        words: mnemonic,
      },
    });
  }
  return _wallet;
}

// ── Winter Protocol Event Types ───────────────────────────────────────────
export type WinterEventType = 'minting' | 'recreation' | 'spending';

export interface WinterEventResult {
  txHash:  string;
  assetId: string;
  network: string;
}

/**
 * Hash the IPFS CID into a deterministic metadata key.
 * Winter Protocol stores the CID hash in transaction metadata (label 721).
 */
function buildWinterMetadata(
  cid: string,
  trigger: string,
  eventType: WinterEventType,
  resModel: string,
  resId: number,
): Record<string, unknown> {
  const cidHash = crypto.createHash('sha256').update(cid).digest('hex');
  return {
    721: {
      winter_protocol: {
        version:    '1.0',
        event_type: eventType,
        trigger,
        source:     'odoo19-supply-chain',
        res_model:  resModel,
        res_id:     resId,
        ipfs_cid:   cid,
        cid_hash:   cidHash,
        timestamp:  new Date().toISOString(),
      }
    }
  };
}

/**
 * MINTING — Create a new traceable on-chain object.
 * Used for: PO confirmed, SO confirmed, Goods receipt (first event).
 */
export async function mintWinterObject(params: {
  cid:      string;
  trigger:  string;
  resModel: string;
  resId:    number;
}): Promise<WinterEventResult> {
  const provider = getProvider();
  const wallet   = await getWallet();

  const changeAddress = await wallet.getChangeAddress();
  const utxos         = await wallet.getUtxos();
  const metadata      = buildWinterMetadata(params.cid, params.trigger, 'minting', params.resModel, params.resId);

  // Build a metadata transaction anchoring the IPFS CID on-chain
  // In full Winter Protocol: this would use the Plutus minting script
  // For MVP: we use metadata-only transaction (no smart contract)
  // to establish the on-chain record. Upgrade to Plutus script in Phase 2.
  const txBuilder = new MeshTxBuilder({ fetcher: provider, submitter: provider });

  const unsignedTx = await txBuilder
    .txOut(changeAddress, [{ unit: 'lovelace', quantity: '2000000' }])
    .metadataValue('721', metadata[721])
    .changeAddress(changeAddress)
    .selectUtxosFrom(utxos)
    .complete();

  const signedTx = await wallet.signTx(unsignedTx);
  const txHash   = await wallet.submitTx(signedTx);

  logger.info(`[Winter] MINTING tx submitted: ${txHash}`);

  return {
    txHash,
    assetId: `${txHash}#minting`,
    network: process.env.BLOCKFROST_NETWORK || 'preprod',
  };
}

/**
 * RECREATION — Update state of an existing traceable object.
 * Used for: delivery dispatched, invoice posted, production complete.
 */
export async function recreateWinterObject(params: {
  cid:            string;
  trigger:        string;
  resModel:       string;
  resId:          number;
  previousTxHash?: string;
}): Promise<WinterEventResult> {
  const provider = getProvider();
  const wallet   = await getWallet();

  const changeAddress = await wallet.getChangeAddress();
  const utxos         = await wallet.getUtxos();
  const metadata      = buildWinterMetadata(params.cid, params.trigger, 'recreation', params.resModel, params.resId);

  // Include previous tx hash in metadata for chain linkage
  if (params.previousTxHash) {
    (metadata[721] as any).winter_protocol.previous_tx = params.previousTxHash;
  }

  const txBuilder = new MeshTxBuilder({ fetcher: provider, submitter: provider });
  const unsignedTx = await txBuilder
    .txOut(changeAddress, [{ unit: 'lovelace', quantity: '2000000' }])
    .metadataValue('721', metadata[721])
    .changeAddress(changeAddress)
    .selectUtxosFrom(utxos)
    .complete();

  const signedTx = await wallet.signTx(unsignedTx);
  const txHash   = await wallet.submitTx(signedTx);

  logger.info(`[Winter] RECREATION tx submitted: ${txHash}`);

  return {
    txHash,
    assetId: `${txHash}#recreation`,
    network: process.env.BLOCKFROST_NETWORK || 'preprod',
  };
}

/**
 * SPENDING — Finalize/close a traceable object.
 * Used for: invoice fully paid, production order closed.
 */
export async function spendWinterObject(params: {
  cid:            string;
  trigger:        string;
  resModel:       string;
  resId:          number;
  previousTxHash?: string;
}): Promise<WinterEventResult> {
  const provider = getProvider();
  const wallet   = await getWallet();

  const changeAddress = await wallet.getChangeAddress();
  const utxos         = await wallet.getUtxos();
  const metadata      = buildWinterMetadata(params.cid, params.trigger, 'spending', params.resModel, params.resId);

  if (params.previousTxHash) {
    (metadata[721] as any).winter_protocol.previous_tx = params.previousTxHash;
    (metadata[721] as any).winter_protocol.finalized   = true;
  }

  const txBuilder = new MeshTxBuilder({ fetcher: provider, submitter: provider });
  const unsignedTx = await txBuilder
    .txOut(changeAddress, [{ unit: 'lovelace', quantity: '2000000' }])
    .metadataValue('721', metadata[721])
    .changeAddress(changeAddress)
    .selectUtxosFrom(utxos)
    .complete();

  const signedTx = await wallet.signTx(unsignedTx);
  const txHash   = await wallet.submitTx(signedTx);

  logger.info(`[Winter] SPENDING tx submitted: ${txHash}`);

  return {
    txHash,
    assetId: `${txHash}#spending`,
    network: process.env.BLOCKFROST_NETWORK || 'preprod',
  };
}

/**
 * Route to correct Winter event type based on event_type field.
 */
export async function submitWinterEvent(params: {
  eventType:      WinterEventType;
  cid:            string;
  trigger:        string;
  resModel:       string;
  resId:          number;
  previousTxHash?: string;
}): Promise<WinterEventResult> {
  switch (params.eventType) {
    case 'minting':
      return mintWinterObject(params);
    case 'recreation':
      return recreateWinterObject(params);
    case 'spending':
      return spendWinterObject(params);
    default:
      throw new Error(`Unknown Winter event type: ${params.eventType}`);
  }
}
