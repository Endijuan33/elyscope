/**
 * The small part of MessagePack that Hyperliquid action hashing needs, byte
 * for byte the same as Python's msgpack.packb (the official SDK): maps keep
 * their key order, integers take the smallest form, strings are str8/16/32,
 * plus booleans, null and arrays. Floats are refused on purpose: every price
 * and size goes on the wire as a string.
 */

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function u(bytes: number[]): Uint8Array {
  return Uint8Array.from(bytes);
}

function be(n: bigint, size: number): number[] {
  const out: number[] = [];
  for (let i = size - 1; i >= 0; i--) out.push(Number((n >> BigInt(i * 8)) & 0xffn));
  return out;
}

function int(v: number | bigint): Uint8Array {
  const n = BigInt(v);
  if (n >= 0n) {
    if (n < 0x80n) return u([Number(n)]);
    if (n < 0x100n) return u([0xcc, Number(n)]);
    if (n < 0x10000n) return u([0xcd, ...be(n, 2)]);
    if (n < 0x100000000n) return u([0xce, ...be(n, 4)]);
    if (n < 0x10000000000000000n) return u([0xcf, ...be(n, 8)]);
    throw new Error('msgpack: integer too large');
  }
  if (n >= -32n) return u([Number(n & 0xffn)]);
  if (n >= -128n) return u([0xd0, Number(n & 0xffn)]);
  if (n >= -32768n) return u([0xd1, ...be(n & 0xffffn, 2)]);
  if (n >= -2147483648n) return u([0xd2, ...be(n & 0xffffffffn, 4)]);
  if (n >= -9223372036854775808n) return u([0xd3, ...be(n & 0xffffffffffffffffn, 8)]);
  throw new Error('msgpack: integer too small');
}

function str(s: string): Uint8Array {
  const b = new TextEncoder().encode(s);
  const n = b.length;
  const head = n < 32 ? [0xa0 | n] : n < 0x100 ? [0xd9, n] : n < 0x10000 ? [0xda, ...be(BigInt(n), 2)] : [0xdb, ...be(BigInt(n), 4)];
  return concat([u(head), b]);
}

function len(n: number, fix: number, fixMax: number, c16: number, c32: number): Uint8Array {
  if (n < fixMax) return u([fix | n]);
  if (n < 0x10000) return u([c16, ...be(BigInt(n), 2)]);
  return u([c32, ...be(BigInt(n), 4)]);
}

export function packb(v: unknown): Uint8Array {
  if (v === null || v === undefined) return u([0xc0]);
  if (v === true) return u([0xc3]);
  if (v === false) return u([0xc2]);
  if (typeof v === 'bigint') return int(v);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('msgpack: only safe integers (send prices and sizes as strings)');
    return int(v);
  }
  if (typeof v === 'string') return str(v);
  if (Array.isArray(v)) return concat([len(v.length, 0x90, 16, 0xdc, 0xdd), ...v.map(packb)]);
  if (typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
    return concat([len(entries.length, 0x80, 16, 0xde, 0xdf), ...entries.flatMap(([k, x]) => [str(k), packb(x)])]);
  }
  throw new Error(`msgpack: unsupported type ${typeof v}`);
}
