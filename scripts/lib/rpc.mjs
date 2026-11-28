// Minimal JSON-RPC client for Dogecoin Core, written independently of @dogejs/backends so that a bug
// in the backend cannot hide a bug elsewhere. Amounts are kept exact (see Dec in util.mjs).
// Credentials are never printed: they are only used to build the Authorization header.
import { readFileSync } from 'node:fs';
import { Dec, FatalError } from './util.mjs';

export class RpcError extends Error {
  constructor(method, code, message, httpStatus) {
    super(`${method}: RPC error ${code}: ${message}`);
    this.name = 'RpcError';
    this.method = method;
    this.code = code;
    this.rpcMessage = message;
    this.httpStatus = httpStatus;
  }
}

/** Parses JSON, returning numbers with a fraction/exponent (or beyond 2^53) as Dec so no amount loses precision. */
export function parseJsonDec(text) {
  let i = 0;
  const ws = () => {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
  };
  const numRe = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  function value(depth) {
    if (depth > 64) throw new SyntaxError('JSON nested too deeply');
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const o = Object.create(null);
      ws();
      if (text[i] === '}') {
        i++;
        return o;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') throw new SyntaxError(`expected string key at ${i}`);
        const k = string();
        ws();
        if (text[i++] !== ':') throw new SyntaxError(`expected ':' at ${i - 1}`);
        o[k] = value(depth + 1);
        ws();
        const d = text[i++];
        if (d === '}') return o;
        if (d !== ',') throw new SyntaxError(`expected ',' or '}' at ${i - 1}`);
      }
    }
    if (c === '[') {
      i++;
      const a = [];
      ws();
      if (text[i] === ']') {
        i++;
        return a;
      }
      for (;;) {
        a.push(value(depth + 1));
        ws();
        const d = text[i++];
        if (d === ']') return a;
        if (d !== ',') throw new SyntaxError(`expected ',' or ']' at ${i - 1}`);
      }
    }
    if (c === '"') return string();
    if (text.startsWith('true', i)) return (i += 4), true;
    if (text.startsWith('false', i)) return (i += 5), false;
    if (text.startsWith('null', i)) return (i += 4), null;
    numRe.lastIndex = i;
    const m = numRe.exec(text);
    if (!m) throw new SyntaxError(`unexpected character at ${i}`);
    i += m[0].length;
    const tok = m[0];
    if (/[.eE]/.test(tok)) return new Dec(tok);
    const n = Number(tok);
    return Number.isSafeInteger(n) ? n : new Dec(tok);
  }
  function string() {
    const start = i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) throw new SyntaxError('unterminated string');
    i++;
    return JSON.parse(text.slice(start, i));
  }
  const v = value(0);
  ws();
  if (i !== text.length) throw new SyntaxError(`trailing data at ${i}`);
  return v;
}

/** JSON.stringify that writes Dec values as bare numbers (used by the fake node in --self-test). */
export function stringifyDec(v) {
  if (v instanceof Dec) return v.text;
  if (Array.isArray(v)) return `[${v.map(stringifyDec).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .map(([k, x]) => `${JSON.stringify(k)}:${stringifyDec(x)}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

// Methods whose parameters or results carry private keys: never logged, even in --verbose.
const SENSITIVE = new Set(['importprivkey', 'dumpprivkey', 'signmessagewithprivkey', 'signrawtransaction']);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function resolveCredentials({ user, password, passwordFile, cookieFile }) {
  if (cookieFile) {
    // Cookie format "__cookie__:<hex>" (src/rpc/protocol.cpp:69-85, GenerateAuthCookie).
    const raw = readFileSync(cookieFile, 'utf8').trim();
    const idx = raw.indexOf(':');
    if (idx < 1) throw new FatalError('cookie file is not in the user:password format');
    return { user: raw.slice(0, idx), password: raw.slice(idx + 1) };
  }
  if (passwordFile) password = readFileSync(passwordFile, 'utf8').replace(/[\r\n]+$/, '');
  if (!user || !password) {
    throw new FatalError(
      'RPC credentials missing: set DOGE_RPC_USER and DOGE_RPC_PASSWORD (or --user with --password-file, or --cookie-file).',
    );
  }
  return { user, password };
}

export class RpcClient {
  /**
   * @param {{url:string,user:string,password:string,timeoutMs?:number,allowRemote?:boolean,verbose?:boolean,log?:(s:string)=>void,fetchImpl?:typeof fetch}} o
   */
  constructor(o) {
    let u;
    try {
      u = new URL(o.url);
    } catch {
      throw new FatalError('RPC URL is not a valid URL (expected like http://127.0.0.1:18332/).');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new FatalError('RPC URL must be http:// or https://');
    if (u.username || u.password) {
      throw new FatalError('Do not put credentials in the URL (they could end up in logs). Use DOGE_RPC_USER / DOGE_RPC_PASSWORD.');
    }
    if (!o.allowRemote && !LOOPBACK.has(u.hostname)) {
      throw new FatalError(
        `Refusing non-local RPC host "${u.hostname}": RPC passwords travel unencrypted. Use 127.0.0.1, or pass --allow-remote if you really mean it.`,
      );
    }
    this.url = u.toString();
    this.hostLabel = `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
    this.auth = 'Basic ' + Buffer.from(`${o.user}:${o.password}`, 'utf8').toString('base64');
    this.secrets = [o.user, o.password, this.auth].filter((s) => s && s.length >= 4);
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.verbose = !!o.verbose;
    this.log = o.log ?? (() => {});
    this.fetchImpl = o.fetchImpl ?? globalThis.fetch;
    this.nextId = 1;
    this.chainVerified = false; // set by verifyRegtest(); every other RPC is refused until then
    this.callCount = 0;
  }

  scrub(s) {
    let out = String(s);
    for (const secret of this.secrets) out = out.split(secret).join('[redacted]');
    return out;
  }

  /**
   * The chain guard. Calls getblockchaininfo and refuses (FatalError) unless the node says chain "regtest"
   * (src/rpc/blockchain.cpp:1181 getblockchaininfo, "chain" = Params().NetworkIDString(); regtest is "regtest",
   * src/chainparams.cpp:383). A second guard compares the genesis block hash with the regtest genesis
   * (src/chainparams.cpp:450).
   */
  async verifyRegtest() {
    let info;
    for (let attempt = 0; ; attempt++) {
      try {
        info = await this.call('getblockchaininfo', [], { unguarded: true });
        break;
      } catch (e) {
        // -28 = RPC_IN_WARMUP: the node is still loading (src/rpc/protocol.h). Wait for it, at most about a minute.
        if (e instanceof RpcError && e.code === -28 && attempt < 60) {
          if (attempt === 0) this.log('node is still starting up (RPC warm-up), waiting...');
          await new Promise((r) => setTimeout(r, this.warmupDelayMs ?? 1000));
          continue;
        }
        if (e instanceof RpcError) throw new FatalError(`the node answered getblockchaininfo with an error: ${e.message}`);
        throw e;
      }
    }
    if (!info || info.chain !== 'regtest') {
      throw new FatalError(
        `REFUSING TO RUN: the node reports chain "${info && info.chain}", not "regtest". This harness only ever talks to a regtest node. ` +
          'Nothing was sent to it besides getblockchaininfo.',
      );
    }
    const genesis = await this.call('getblockhash', [0], { unguarded: true });
    if (genesis !== REGTEST_GENESIS) {
      throw new FatalError(`REFUSING TO RUN: genesis block hash ${genesis} is not the regtest genesis ${REGTEST_GENESIS}.`);
    }
    this.chainVerified = true;
    return info;
  }

  async call(method, params = [], opts = {}) {
    if (!opts.unguarded && !this.chainVerified) {
      throw new FatalError(`internal guard: ${method} attempted before the chain was verified as regtest`);
    }
    if (!/^[a-z][a-z0-9]{0,63}$/.test(method)) throw new Error(`bad RPC method name: ${method}`);
    const sensitive = SENSITIVE.has(method);
    const id = `harness-${this.nextId++}`;
    const t0 = Date.now();
    let res;
    this.callCount++;
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', authorization: this.auth },
        body: JSON.stringify({ jsonrpc: '1.0', id, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (e) {
      const cause = e && e.cause && e.cause.code ? ` (${e.cause.code})` : '';
      if (e && e.name === 'TimeoutError') throw new FatalError(`RPC ${method} timed out after ${this.timeoutMs} ms`);
      throw new FatalError(`cannot reach the node at ${this.hostLabel}${cause}: ${this.scrub(e && e.message)}. Is it running with server=1?`);
    }
    const bodyText = await res.text();
    if (res.status === 401) throw new FatalError(`HTTP 401: the node rejected the RPC username/password (host ${this.hostLabel}).`);
    if (res.status === 403) throw new FatalError('HTTP 403: the node refused this client address (rpcallowip).');
    let reply;
    try {
      reply = parseJsonDec(bodyText);
    } catch {
      throw new Error(`${method}: HTTP ${res.status} with a non-JSON body: ${this.scrub(bodyText.slice(0, 120))}`);
    }
    if (this.verbose) {
      const p = sensitive ? '[params redacted]' : this.scrub(JSON.stringify(params, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).slice(0, 160);
      const r = sensitive ? '[result redacted]' : this.scrub(stringifyDec(reply.result ?? reply.error)).slice(0, 160);
      this.log(`    rpc ${method} ${p} -> ${r} (${Date.now() - t0} ms)`);
    }
    if (reply && reply.error) {
      throw new RpcError(method, reply.error.code, this.scrub(String(reply.error.message)), res.status);
    }
    if (!reply || !('result' in reply)) throw new Error(`${method}: reply has no result`);
    return reply.result;
  }
}

export const REGTEST_GENESIS = '3d2160a3b5dc4a9d62e7e66a295f70313ac808440ef7400d6c0772171ce973a5';
