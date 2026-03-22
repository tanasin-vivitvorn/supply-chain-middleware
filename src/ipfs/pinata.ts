import axios from 'axios';
import logger from '../utils/logger';

const PINATA_BASE = 'https://api.pinata.cloud';

interface PinataResponse {
  IpfsHash: string;
  PinSize: number;
  Timestamp: string;
}

/**
 * Upload a supply chain event payload to Pinata IPFS.
 * Returns the CID (Content Identifier) for anchoring on Cardano.
 */
export async function uploadToIPFS(
  payload: Record<string, unknown>,
  name: string
): Promise<string> {
  const apiKey    = process.env.PINATA_API_KEY!;
  const secretKey = process.env.PINATA_SECRET_API_KEY!;

  const body = {
    pinataOptions: {
      cidVersion: 1,
    },
    pinataMetadata: {
      name,
      keyvalues: {
        source:    'odoo19-supply-chain',
        timestamp: new Date().toISOString(),
      },
    },
    pinataContent: payload,
  };

  try {
    const response = await axios.post<PinataResponse>(
      `${PINATA_BASE}/pinning/pinJSONToIPFS`,
      body,
      {
        headers: {
          'Content-Type':       'application/json',
          'pinata_api_key':     apiKey,
          'pinata_secret_api_key': secretKey,
        },
        timeout: 30_000,
      }
    );

    const cid = response.data.IpfsHash;
    logger.info(`IPFS upload success — CID: ${cid} — Name: ${name}`);
    return cid;
  } catch (error: any) {
    logger.error('Pinata upload failed:', error?.response?.data || error.message);
    throw new Error(`IPFS upload failed: ${error?.response?.data?.error || error.message}`);
  }
}

/**
 * Unpin a CID from Pinata (cleanup if blockchain write fails).
 */
export async function unpinFromIPFS(cid: string): Promise<void> {
  const apiKey    = process.env.PINATA_API_KEY!;
  const secretKey = process.env.PINATA_SECRET_API_KEY!;

  try {
    await axios.delete(`${PINATA_BASE}/pinning/unpin/${cid}`, {
      headers: {
        'pinata_api_key':        apiKey,
        'pinata_secret_api_key': secretKey,
      },
    });
    logger.info(`Unpinned CID: ${cid}`);
  } catch (error: any) {
    logger.warn(`Unpin failed for ${cid}:`, error?.response?.data || error.message);
  }
}

/**
 * Verify a CID exists on Pinata.
 */
export async function verifyCID(cid: string): Promise<boolean> {
  const apiKey    = process.env.PINATA_API_KEY!;
  const secretKey = process.env.PINATA_SECRET_API_KEY!;

  try {
    const response = await axios.get(
      `${PINATA_BASE}/pinning/pinList?hashContains=${cid}`,
      {
        headers: {
          'pinata_api_key':        apiKey,
          'pinata_secret_api_key': secretKey,
        },
      }
    );
    return response.data.count > 0;
  } catch {
    return false;
  }
}
