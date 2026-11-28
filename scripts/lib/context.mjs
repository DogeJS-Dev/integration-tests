// Shared test context: assertion recorder (T) and helper operations against the node (Ctx).
import { pathToFileURL } from 'node:url';
import { resolve as resolvePath } from 'node:path';
import { RpcError } from './rpc.mjs';
import { AssertAbort, SkipSignal, KOINU, Dec, fromHex, toHex, toKoinu, koinuToDecimal, short } from './util.mjs';

/** Records assertions for one check. Without --keep-going the first failed assertion aborts that check. */
export class T {
  constructor({ keepGoing, log, verbose = false }) {
    this.keepGoing = keepGoing;
    this.log = log;
    this.verbose = verbose;
    this.assertions = [];
    this.notes = [];
    this.warnings = [];
    this.skippedParts = []; // parts of a check that could not run ({part, reason}); the rest of the check still ran
  }
  ok(cond, label, detail) {
    if (!cond && typeof detail === 'function') detail = detail(); // lazy: built only when the assertion fails
    const rec = { ok: !!cond, label, detail: cond ? undefined : detail };
    this.assertions.push(rec);
    if (cond && this.verbose) this.log(`    ok: ${label}`);
    if (!cond) {
      this.log(`    FAILED: ${label}${detail ? ` -- ${detail}` : ''}`);
      if (!this.keepGoing) throw new AssertAbort(`${label}${detail ? ` -- ${detail}` : ''}`);
    }
    return !!cond;
  }
  eq(actual, expected, label) {
    const same = typeof actual === 'bigint' || typeof expected === 'bigint' ? actual === expected : String(actual) === String(expected);
    return this.ok(same, label, `expected ${short(expected, 40)} but got ${short(actual, 40)}`);
  }
  /** Informational line shown in the report. */
  note(msg) {
    this.notes.push(msg);
    this.log(`    note: ${msg}`);
  }
  /** Something unexpected that does not make DogeJS wrong (reported, does not fail the check). */
  warn(msg) {
    this.warnings.push(msg);
    this.log(`    WARN: ${msg}`);
  }
  skip(reason) {
    throw new SkipSignal(reason);
  }
  /** One part of a check cannot run here (for example the CLI cannot do it with a Core node). The check goes on. */
  skipPart(part, reason) {
    this.skippedParts.push({ part, reason });
    this.log(`    SKIP (part): ${part} -- ${reason}`);
  }
}

export class Ctx {
  constructor({ rpc, core, backends, opts, log }) {
    this.rpc = rpc;
    this.core = core;
    this.backends = backends;
    this.opts = opts;
    this.log = log;
    this.net = core.regtest;
    this._sink = undefined;
    this._std = undefined;
    this.info = {};
  }

  /** The built @dogejs/node (light node) package: --node-dist <file>, else the installed package. Throws if it cannot be imported. */
  async loadNodePackage() {
    if (!this._nodePkg) {
      const d = this.opts.nodeDist;
      this._nodePkg = await import(d ? pathToFileURL(resolvePath(d)).href : '@dogejs/node');
    }
    return this._nodePkg;
  }

  // ---------- chain / wallet helpers ----------
  async height() {
    return this.rpc.call('getblockcount');
  }

  /** generate = mine to a wallet address (src/rpc/mining.cpp:175). Regtest difficulty is trivial. */
  async mine(n = 1) {
    const out = [];
    for (let left = n; left > 0; ) {
      const batch = Math.min(left, 50);
      out.push(...(await this.rpc.call('generate', [batch])));
      left -= batch;
    }
    return out;
  }

  /**
   * Mines until the wallet has at least `min` koinu of mature funds. Regtest coinbase maturity is 60
   * (src/chainparams.cpp:423); the wallet counts a coinbase as spendable at depth 61
   * (src/auxpow.cpp:64-69, GetBlocksToMaturity), so a fresh chain needs about 61 blocks.
   */
  async ensureFunds(min) {
    let mined = 0;
    for (;;) {
      let bal;
      try {
        bal = toKoinu(await this.rpc.call('getbalance'));
      } catch (e) {
        // -32601 = RPC_METHOD_NOT_FOUND (src/rpc/protocol.h:37): the node was built or started without a wallet.
        if (e instanceof RpcError && e.code === -32601) throw new SkipSignal('the node has no wallet (-disablewallet or a wallet-less build); this check needs the node wallet to fund and mine');
        throw e;
      }
      if (bal >= min) return { balance: bal, mined };
      if (mined >= 400) throw new Error(`wallet balance still below ${koinuToDecimal(min)} after mining ${mined} blocks`);
      const h = await this.height();
      const n = mined === 0 ? Math.max(10, 62 - h) : 10;
      await this.mine(n);
      mined += n;
    }
  }

  /** One wallet address of the node that receives outputs we do not care about. */
  async sink() {
    if (!this._sink) this._sink = await this.rpc.call('getnewaddress');
    return this._sink;
  }

  // ---------- keys ----------
  newKey(compressed = true) {
    const c = this.core;
    const priv = c.generatePrivateKey();
    const pub = c.getPublicKey(priv, compressed);
    const wif = c.encodeWif(priv, { network: this.net, compressed });
    const address = c.p2pkhAddress(pub, this.net);
    return { priv, pub, wif, compressed, address, script: c.addressToScript(address, this.net) };
  }

  // ---------- funding / spending ----------
  /**
   * Sends `amount` koinu from the node wallet (sendtoaddress, src/wallet/rpcwallet.cpp:380), mines one block, and returns
   * the new output as a DogeJS builder Utxo. The output is found by scanning getrawtransaction's vout
   * (src/rpc/rawtransaction.cpp:127); no address index is needed.
   */
  async fund(address, amount, extra = {}) {
    const txid = await this.rpc.call('sendtoaddress', [address, koinuToDecimal(amount)]);
    await this.mine(1);
    const tx = await this.rpc.call('getrawtransaction', [txid, true]);
    const hits = tx.vout.filter((o) => (o.scriptPubKey.addresses || []).includes(address) && toKoinu(o.value) === amount);
    if (hits.length !== 1) throw new Error(`expected exactly one output of ${koinuToDecimal(amount)} to ${address} in ${txid}, found ${hits.length}`);
    const out = hits[0];
    return {
      utxo: { txid, vout: out.n, value: amount, script: fromHex(out.scriptPubKey.hex), ...extra },
      confirmations: tx.confirmations,
      rawHex: tx.hex,
    };
  }

  /**
   * Like fund(), but the returned builder Utxo also carries `prevTxHex` (the node's raw funding transaction), so that
   * DogeJS authenticates the value and script against it (requirePrevTx).
   */
  async fundWithPrev(address, amount, extra = {}) {
    const f = await this.fund(address, amount, extra);
    return { ...f, utxo: { ...f.utxo, prevTxHex: f.rawHex } };
  }

  /** getrawtransaction verbose (needs txindex for spent, confirmed transactions). */
  async txVerbose(txid) {
    return this.rpc.call('getrawtransaction', [txid, true]);
  }

  /**
   * What the NODE says about a transaction's money: for every input the value of the output it spends (looked up in the
   * funding transactions with getrawtransaction verbose), and the sum of its outputs. Used to compare fees.
   */
  async nodeMoney(hex) {
    const dec = await this.decode(hex);
    let inTotal = 0n;
    for (const vin of dec.vin) {
      const prev = await this.txVerbose(vin.txid);
      inTotal += toKoinu(prev.vout[vin.vout].value);
    }
    const outTotal = dec.vout.reduce((s, o) => s + toKoinu(o.value), 0n);
    return { inTotal, outTotal, fee: inTotal - outTotal, size: dec.size, dec };
  }

  /** Unsigned transaction made without the builder's guards (used to test the node's rules directly). */
  rawTx({ utxos, outputs, version = 1, locktime = 0 }) {
    return {
      version,
      locktime,
      inputs: utxos.map((u) => ({ txid: u.txid, vout: u.vout, scriptSig: new Uint8Array(), sequence: 0xffffffff })),
      outputs: outputs.map((o) => ({ value: o.value, script: o.script })),
    };
  }

  /** Signs every input with the given keys (WIF strings) using DogeJS and returns {tx, hex, size}. */
  signAll(tx, utxos, keys) {
    const c = this.core;
    const prevouts = utxos.map((u) => ({ script: u.script, value: u.value, ...(u.redeemScript ? { redeemScript: u.redeemScript } : {}) }));
    const signed = c.signInputs(tx, prevouts, keys);
    return { tx: signed, hex: c.encodeTransactionHex(signed), size: c.getTransactionSize(signed), prevouts };
  }

  /**
   * Builds a 1-input, 2-output P2PKH spend whose fee is exactly feeOf(finalSize): payment output `pay` and change
   * back to `changeScript`. A signature is 71 or 72 bytes depending on its content, so the final size is only known
   * after signing; a fixed point of fee(size) may not exist. Instead we pick a target size, set the fee for it, and vary
   * the locktime (which changes the sighash and therefore the signature, but not the size or the fee; every input is
   * final so the locktime has no effect) until the signed size equals the target.
   */
  exactFeeSpend({ utxo, key, payScript, pay, changeScript, feeOf, version = 1 }) {
    const attempt = (fee, locktime) => {
      const change = utxo.value - pay - fee;
      if (change <= 0n) throw new Error('exactFeeSpend: input too small');
      const tx = this.rawTx({ utxos: [utxo], outputs: [{ value: pay, script: payScript }, { value: change, script: changeScript }], version, locktime });
      return { ...this.signAll(tx, [utxo], [key.wif]), fee, change };
    };
    const probe = attempt(feeOf(226), 0);
    const target = probe.size;
    const fee = feeOf(target);
    for (let locktime = 0; locktime < 400; locktime++) {
      const s = attempt(fee, locktime);
      if (s.size === target) return s;
    }
    throw new Error('exactFeeSpend: could not reach the target size');
  }

  async trySend(hex) {
    try {
      return { ok: true, txid: await this.rpc.call('sendrawtransaction', [hex]) };
    } catch (e) {
      if (e instanceof RpcError) return { ok: false, error: e };
      throw e;
    }
  }

  /** Decodes via the node (src/rpc/rawtransaction.cpp:467 decoderawtransaction). */
  async decode(hex) {
    return this.rpc.call('decoderawtransaction', [hex]);
  }

  /**
   * Does this node enforce standardness? Dogecoin regtest defaults to fRequireStandard=false
   * (src/chainparams.cpp:458; src/init.cpp:1063), so IsStandardTx (src/policy/policy.cpp:60) only runs when the node was
   * started with acceptnonstdtxn=0. We probe with a version-3 transaction, which IsStandardTx rejects with reason
   * "version" (policy.cpp:63). Returns true / false / null (inconclusive).
   */
  async standardnessEnforced() {
    if (this._std !== undefined) return this._std;
    const k = this.newKey();
    const { utxo } = await this.fund(k.address, 3n * KOINU);
    const sink = this.core.addressToScript(await this.sink(), this.net);
    const tx = this.rawTx({ utxos: [utxo], outputs: [{ value: 2n * KOINU, script: sink }], version: 3 });
    const s = this.signAll(tx, [utxo], [k.wif]);
    const r = await this.trySend(s.hex);
    if (r.ok) {
      await this.mine(1);
      this._std = false;
    } else if (/version/.test(r.error.rpcMessage)) {
      this._std = true;
    } else {
      this._std = null;
      this.info.standardnessProbe = r.error.message;
    }
    return this._std;
  }

  /** Rough relay-priority estimate (src/validation.cpp:790, AllowFree threshold src/txmempool.h:47-50). */
  priorityEstimate(value, confirmations, size) {
    return (Number(value) * Math.max(confirmations, 1)) / Math.max(size - 148, 1);
  }
}

export const ALLOW_FREE_THRESHOLD = (Number(KOINU) * 144) / 250; // src/txmempool.h:49

export { Dec, toHex };
