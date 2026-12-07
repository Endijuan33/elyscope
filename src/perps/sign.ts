/**
 * Hyperliquid L1 action signing (EIP-712), the same bytes as the official
 * Python SDK (hyperliquid/utils/signing.py):
 *
 *   hash  = keccak256(msgpack(action) || nonce as 8 bytes big endian || vault flag (0x00, or 0x01 + address)
 *                     [|| 0x00 || expiresAfter as 8 bytes])
 *   agent = { source: 'a' (mainnet) or 'b' (testnet), connectionId: hash }
 *   EIP-712 domain { name: 'Exchange', version: '1', chainId: 1337, verifyingContract: 0x0 },
 *   primary type Agent(string source, bytes32 connectionId)
 *
 * Pure: the private key is passed in by src/perps/exchange.ts (the only caller)
 * and never stored, logged or returned. test/perps/sign.test.ts checks the
 * SDK's own published vectors.
 */
import { keccak256, toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { packb } from './msgpack.js';

export interface HlSignature {
  r: Hex;
  s: Hex;
  v: number;
}

export function actionHash(action: unknown, vaultAddress: string | null, nonce: number, expiresAfter: number | null = null): Hex {
  const parts: Uint8Array[] = [packb(action)];
  const n = new Uint8Array(8);
  new DataView(n.buffer).setBigUint64(0, BigInt(nonce));
  parts.push(n);
  if (vaultAddress === null) parts.push(Uint8Array.of(0));
  else {
    const hex = vaultAddress.replace(/^0x/, '');
    if (!/^[0-9a-fA-F]{40}$/.test(hex)) throw new Error('bad vault address');
    parts.push(Uint8Array.of(1), Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16))));
  }
  if (expiresAfter !== null) {
    const e = new Uint8Array(9);
    new DataView(e.buffer).setBigUint64(1, BigInt(expiresAfter));
    parts.push(e);
  }
  const all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return keccak256(all);
}

export const L1_DOMAIN = {
  name: 'Exchange',
  version: '1',
  chainId: 1337,
  verifyingContract: '0x0000000000000000000000000000000000000000',
} as const;

export const AGENT_TYPES = {
  Agent: [
    { name: 'source', type: 'string' },
    { name: 'connectionId', type: 'bytes32' },
  ],
} as const;

/** Signs an L1 action (order, cancel, updateLeverage) for Hyperliquid. */
export async function signL1Action(
  privateKey: Hex,
  action: unknown,
  nonce: number,
  opts: { mainnet: boolean; vaultAddress?: string | null; expiresAfter?: number | null } = { mainnet: true },
): Promise<HlSignature> {
  const connectionId = actionHash(action, opts.vaultAddress ?? null, nonce, opts.expiresAfter ?? null);
  const account = privateKeyToAccount(privateKey);
  const sig = await account.signTypedData({
    domain: L1_DOMAIN,
    types: AGENT_TYPES,
    primaryType: 'Agent',
    message: { source: opts.mainnet ? 'a' : 'b', connectionId },
  });
  return splitSignature(sig);
}

export function splitSignature(sig: Hex): HlSignature {
  const hex = sig.slice(2);
  const v = parseInt(hex.slice(128, 130), 16);
  return { r: `0x${hex.slice(0, 64)}`, s: `0x${hex.slice(64, 128)}`, v: v < 27 ? v + 27 : v };
}

/** The address a private key signs as (the API wallet address), never the key. */
export function addressOf(privateKey: Hex): Hex {
  return privateKeyToAccount(privateKey).address;
}

export { toHex };
