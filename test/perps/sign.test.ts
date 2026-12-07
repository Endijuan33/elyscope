/**
 * Hyperliquid signing against the official Python SDK's published test vectors
 * (hyperliquid-python-sdk tests/signing_test.py): the action hash, the phantom
 * agent and the EIP-712 signatures must match byte for byte, or the exchange
 * would reject (or misread) every order.
 */
import { describe, expect, it } from 'vitest';
import { toHex } from 'viem';
import { packb } from '../../src/perps/msgpack.js';
import { actionHash, signL1Action } from '../../src/perps/sign.js';
import { floatToWire, limitOrderWire, orderAction, roundPerpPrice, roundSizeDown, triggerOrderWire } from '../../src/perps/wire.js';

// The SDK tests' throwaway key (public in the SDK repo, holds nothing).
const KEY = '0x0123456789012345678901234567890123456789012345678901234567890123' as const;
const big = (h: string): bigint => BigInt(h);

describe('msgpack (same bytes as Python msgpack.packb)', () => {
  it('encodes the basic types in their smallest form, map keys in order', () => {
    expect(toHex(packb({ a: 1, b: true }))).toBe('0x82a161' + '01' + 'a162' + 'c3');
    expect(toHex(packb(200))).toBe('0xcc' + 'c8');
    expect(toHex(packb(70000))).toBe('0xce' + '00011170');
    expect(toHex(packb(100000000000))).toBe('0xcf' + '000000174876e800');
    expect(toHex(packb(null))).toBe('0xc0');
    expect(toHex(packb([1, 'x']))).toBe('0x9201a178');
    expect(() => packb(1.5)).toThrow();
  });
});

describe('wire format (float_to_wire and rounding)', () => {
  it('matches float_to_wire', () => {
    expect(floatToWire(1670.1)).toBe('1670.1');
    expect(floatToWire(0.0147)).toBe('0.0147');
    expect(floatToWire(100)).toBe('100');
    expect(floatToWire(-0)).toBe('0');
    expect(() => floatToWire(0.123456789)).toThrow();
  });
  it('rounds a perp price to 5 significant figures and 6 - szDecimals decimals, sizes down', () => {
    expect(roundPerpPrice(47640.37, 5)).toBe(47640);
    expect(roundPerpPrice(1.234567, 0)).toBe(1.2346);
    expect(roundPerpPrice(0.0000123456, 0)).toBe(0.000012);
    expect(roundSizeDown(0.000629, 5)).toBe(0.00062);
    expect(roundSizeDown(12.9, 0)).toBe(12);
  });
});

describe('L1 action signing: the SDK vectors', () => {
  it('phantom agent hash of an ETH IOC order (test_phantom_agent_creation_matches_production)', () => {
    const action = orderAction([limitOrderWire(4, true, 1670.1, 0.0147, false, 'Ioc')]);
    expect(actionHash(action, null, 1677777606040)).toBe('0x0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908');
  });

  it('a dummy action, mainnet and testnet (test_l1_action_signing_matches)', async () => {
    const action = { type: 'dummy', num: 100000000000 };
    const m = await signL1Action(KEY, action, 0, { mainnet: true });
    expect(big(m.r)).toBe(big('0x53749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298'));
    expect(big(m.s)).toBe(big('0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8'));
    expect(m.v).toBe(27);
    const t = await signL1Action(KEY, action, 0, { mainnet: false });
    expect(big(t.r)).toBe(big('0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510'));
    expect(big(t.s)).toBe(big('0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613'));
    expect(t.v).toBe(28);
  });

  it('a GTC order (test_l1_action_signing_order_matches)', async () => {
    const action = orderAction([limitOrderWire(1, true, 100, 100, false, 'Gtc')]);
    const m = await signL1Action(KEY, action, 0, { mainnet: true });
    expect(big(m.r)).toBe(big('0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e'));
    expect(big(m.s)).toBe(big('0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e'));
    expect(m.v).toBe(28);
    const t = await signL1Action(KEY, action, 0, { mainnet: false });
    expect(big(t.r)).toBe(big('0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54'));
    expect(t.v).toBe(27);
  });

  it('an order with a cloid (test_l1_action_signing_order_with_cloid_matches)', async () => {
    const action = orderAction([limitOrderWire(1, true, 100, 100, false, 'Gtc', '0x00000000000000000000000000000001')]);
    const m = await signL1Action(KEY, action, 0, { mainnet: true });
    expect(big(m.r)).toBe(big('0x41ae18e8239a56cacbc5dad94d45d0b747e5da11ad564077fcac71277a946e3'));
    expect(big(m.s)).toBe(big('0x3c61f667e747404fe7eea8f90ab0e76cc12ce60270438b2058324681a00116da'));
    expect(m.v).toBe(27);
  });

  it('with a vault address (test_l1_action_signing_matches_with_vault)', async () => {
    const action = { type: 'dummy', num: 100000000000 };
    const m = await signL1Action(KEY, action, 0, { mainnet: true, vaultAddress: '0x1719884eb866cb12b2287399b15f7db5e7d775ea' });
    expect(big(m.r)).toBe(big('0x3c548db75e479f8012acf3000ca3a6b05606bc2ec0c29c50c515066a326239'));
    expect(big(m.s)).toBe(big('0x4d402be7396ce74fbba3795769cda45aec00dc3125a984f2a9f23177b190da2c'));
    expect(m.v).toBe(28);
  });

  it('a stop loss trigger order keeps the SDK key order', () => {
    const w = triggerOrderWire(0, false, 45000, 0.00063, 46000, 'sl');
    expect(Object.keys(w)).toEqual(['a', 'b', 'p', 's', 'r', 't']);
    expect(Object.keys(w.t.trigger)).toEqual(['isMarket', 'triggerPx', 'tpsl']);
    expect(w.r).toBe(true);
  });
});
