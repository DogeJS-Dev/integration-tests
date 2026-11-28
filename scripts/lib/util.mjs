// Small helpers shared by the harness. No dependencies beyond Node built-ins.

export const KOINU = 100_000_000n;

export function toHex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

export function fromHex(s) {
  if (typeof s !== 'string' || s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) {
    throw new Error('not a hex string');
  }
  return new Uint8Array(Buffer.from(s, 'hex'));
}

export function bytesEqual(a, b) {
  return a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
}

/**
 * A JSON number that must stay exact. Dogecoin Core prints amounts as "%d.%08d"
 * (src/rpc/server.cpp:137, ValueFromAmount), so we keep the source text instead of
 * converting to a double.
 */
export class Dec {
  constructor(text) {
    this.text = text;
  }
  toString() {
    return this.text;
  }
}

/** Dec | integer number | decimal string -> bigint koinu. Throws on anything inexact. */
export function toKoinu(x) {
  if (typeof x === 'bigint') return x;
  if (typeof x === 'number') {
    if (!Number.isSafeInteger(x)) throw new Error(`not an exact integer: ${x}`);
    return BigInt(x) * KOINU;
  }
  const text = x instanceof Dec ? x.text : x;
  if (typeof text !== 'string') throw new Error(`cannot read an amount from ${typeof x}`);
  const m = /^(-?)(\d+)(?:\.(\d{1,8}))?$/.exec(text);
  if (!m) throw new Error(`not a plain decimal amount: ${text}`);
  const frac = (m[3] ?? '').padEnd(8, '0');
  const v = BigInt(m[2]) * KOINU + BigInt(frac);
  return m[1] === '-' ? -v : v;
}

/** bigint koinu -> "12.34000000" (the form Core's AmountFromValue/ParseFixedPoint accepts as a string). */
export function koinuToDecimal(k) {
  const neg = k < 0n;
  const a = neg ? -k : k;
  return `${neg ? '-' : ''}${a / KOINU}.${(a % KOINU).toString().padStart(8, '0')}`;
}

export function doge(n) {
  return BigInt(Math.round(n * 1e8)); // only used with small literal values such as 2.5
}

export function fmtKoinu(k) {
  return `${koinuToDecimal(k)} DOGE (${k} koinu)`;
}

export function short(s, n = 16) {
  s = String(s);
  return s.length <= n * 2 + 3 ? s : `${s.slice(0, n)}...${s.slice(-n)}`;
}

export class SkipSignal extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'SkipSignal';
  }
}

export class AssertAbort extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'AssertAbort';
  }
}

/** Fatal precondition failure (for example "node is not regtest"): the run stops with exit code 2. */
export class FatalError extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'FatalError';
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls `fn` until it returns a truthy value or `timeoutMs` passes. Returns the value, or undefined on timeout. */
export async function waitUntil(fn, timeoutMs = 15_000, stepMs = 100) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= end) return undefined;
    await sleep(stepMs);
  }
}

/**
 * Splits a push-only script (a scriptSig) into its pushes, for diagnostics. Returns [{op, len, hex}] where `op` is a
 * name for OP_0 / OP_1..16 / pushdata, or null when the script is not push-only. Never throws.
 */
export function listPushes(script) {
  const out = [];
  let i = 0;
  while (i < script.length) {
    const op = script[i++];
    let len;
    if (op === 0) {
      out.push({ op: 'OP_0', len: 0, hex: '' });
      continue;
    }
    if (op >= 0x51 && op <= 0x60) {
      out.push({ op: `OP_${op - 0x50}`, len: 0, hex: '' });
      continue;
    }
    if (op >= 1 && op <= 75) len = op;
    else if (op === 0x4c && i < script.length) len = script[i++];
    else if (op === 0x4d && i + 1 < script.length) {
      len = script[i] | (script[i + 1] << 8);
      i += 2;
    } else return null;
    if (i + len > script.length) return null;
    out.push({ op: `PUSH${len}`, len, hex: toHex(script.subarray(i, i + len)) });
    i += len;
  }
  return out;
}

/** One-line description of a scriptSig for failure messages: "OP_0, PUSH71(30440220..01), PUSH105(5221..)". */
export function describePushes(script) {
  const p = listPushes(script);
  if (p === null) return `not push-only (${script.length} bytes: ${short(toHex(script), 24)})`;
  if (p.length === 0) return 'empty scriptSig';
  return p.map((x) => (x.len === 0 ? x.op : `${x.op}(${short(x.hex, 6)})`)).join(', ');
}
