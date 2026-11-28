// FAKE Dogecoin node for `--self-test` ONLY.
//
// Everything here is a canned or simulated response. It is implemented with DogeJS itself (signing, verifying,
// decoding), so a harness run against it proves that the harness LOGIC works (argument handling, chain refusal,
// error handling, reporting, control flow). It proves nothing about whether DogeJS agrees with a real Dogecoin
// node: that is exactly the gap the real regtest run closes.
//
// The simulated rules mirror what the Core source says (cited in comments) so that the control flow of the
// fee/dust/standardness checks is exercised, but they are the harness author's reading of the source, not a node.
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { Dec, KOINU, fromHex, koinuToDecimal, toHex, toKoinu } from './util.mjs';
import { parseJsonDec, stringifyDec, REGTEST_GENESIS } from './rpc.mjs';

class Rpc extends Error {
  constructor(code, message) {
    super(message);
    this.rpcCode = code;
  }
}
const D = (k) => new Dec(koinuToDecimal(k));
const core_genesisMerkle = (hd) => Buffer.from(hd.merkleRoot).reverse().toString('hex');

export async function startFakeNode({ core, chain = 'regtest', genesis = REGTEST_GENESIS, enforceStandard = true, txindex = true, relaxMinFee = false, inject = {}, headers = null, reorgRpcs = true, user = 'selftest-user', password = 'selftest-FAKE-password' }) {
  const net = core.regtest;
  const state = {
    height: 0,
    blocks: [{ hash: genesis, height: 0, time: 1296688602, txids: [] }],
    blockCallbacks: [], // called after every mined block (the FAKE P2P peer announces it)
    proofs: new Map(), // proof hex -> txids it commits to (for verifytxoutproof)
    utxos: new Map(), // "txid:n" -> {value, script, height|null, coinbase}
    txs: new Map(), // txid -> {tx, hex, height|null, blockhash}
    mempool: new Map(), // txid -> {tx, fee, size}
    keys: new Map(), // address -> {priv, compressed, wif}
    cscripts: new Map(), // p2sh address -> redeem script bytes (wallet scripts)
    requests: [],
    stopped: false,
  };
  const blockHash = (h) => state.blocks[h].hash;
  const addKey = (priv, compressed) => {
    const pub = core.getPublicKey(priv, compressed);
    const address = core.p2pkhAddress(pub, net);
    const wif = core.encodeWif(priv, { network: net, compressed });
    if (!state.keys.has(address)) state.keys.set(address, { priv, compressed, wif, pub });
    return address;
  };
  const newWalletAddress = () => addKey(core.generatePrivateKey(), true);
  const scriptOwned = (script) => {
    const c = core.classifyScript(script);
    return c.type === 'pubkeyhash' && state.keys.has(core.scriptToAddress(script, net));
  };

  const txOf = (txid) => state.txs.get(txid);
  const addTx = (tx, height, extra = {}) => {
    const txid = core.getTxid(tx);
    state.txs.set(txid, { tx, hex: core.encodeTransactionHex(tx), height, blockhash: height === null ? undefined : blockHash(height), coinbase: !!extra.coinbase });
    tx.outputs.forEach((o, n) => state.utxos.set(`${txid}:${n}`, { value: o.value, script: o.script, height, coinbase: !!extra.coinbase }));
    return txid;
  };
  const confirmations = (height) => (height === null ? 0 : state.height - height + 1);

  function mineBlock(auxpow = false) {
    const h = state.height + 1;
    const addr = newWalletAddress();
    const subsidy = (h < 150 ? 500000n : 10000n) * KOINU;
    const cb = {
      version: 1,
      locktime: 0,
      inputs: [{ txid: '00'.repeat(32), vout: 0xffffffff, scriptSig: Uint8Array.from([4, h & 255, (h >> 8) & 255, 0, 0, ...randomBytes(4)]), sequence: 0xffffffff }],
      outputs: [{ value: subsidy, script: core.addressToScript(addr, net) }],
    };
    const cbTxid = core.getTxid(cb);
    const txids = [cbTxid, ...state.mempool.keys()];
    let hash;
    let time = 1296688602 + h;
    if (headers) {
      hash = headers.add(txids, { auxpow });
      time = headers.header(h).time;
    } else hash = createHash('sha256').update(`fake-block-${h}-${cbTxid}`).digest('hex');
    state.height = h;
    state.blocks.push({ hash, height: h, time, txids, auxpow });
    addTx(cb, h, { coinbase: true });
    const moved = [];
    for (const [txid, m] of state.mempool) {
      const rec = state.txs.get(txid);
      rec.height = h;
      rec.blockhash = hash;
      m.tx.outputs.forEach((_o, n) => (state.utxos.get(`${txid}:${n}`).height = h));
      moved.push([txid, m]);
    }
    state.blocks[h].moved = moved;
    state.mempool.clear();
    for (const cbk of state.blockCallbacks) cbk(h);
    return hash;
  }

  // invalidateblock for the TIP block only (the FAKE supports nothing else): its transactions go back to the mempool
  // like Core's DisconnectTip does (src/validation.cpp:2266), its coinbase disappears.
  function invalidateTip(hash) {
    const tip = state.blocks[state.height];
    if (!state.blocks.some((b) => b.hash === hash)) throw new Rpc(-5, 'Block not found');
    if (tip.hash !== hash || state.height === 0) throw new Rpc(-1, 'FAKE node: invalidateblock supports only the tip block');
    const h = state.height;
    for (const txid of tip.txids) {
      const rec = state.txs.get(txid);
      if (rec.coinbase) {
        state.txs.delete(txid);
        rec.tx.outputs.forEach((_o, n) => state.utxos.delete(`${txid}:${n}`));
      } else {
        rec.height = null;
        rec.blockhash = undefined;
        rec.tx.outputs.forEach((_o, n) => (state.utxos.get(`${txid}:${n}`).height = null));
        state.mempool.set(txid, (tip.moved || []).find(([id]) => id === txid)[1]);
      }
    }
    state.blocks.pop();
    state.height = h - 1;
    if (headers) headers.pop();
    return null;
  }

  const walletUtxos = () => {
    const out = [];
    for (const [k, u] of state.utxos) {
      if (u.height === null || !scriptOwned(u.script)) continue;
      if (u.coinbase && state.height - u.height + 1 < 61) continue; // src/auxpow.cpp:64-69 (maturity 60, +1)
      const [txid, n] = k.split(':');
      out.push({ txid, vout: Number(n), ...u });
    }
    return out;
  };

  function prevoutOf(inp) {
    return state.utxos.get(`${inp.txid}:${inp.vout}`);
  }

  function txJson(tx, rec) {
    const txid = core.getTxid(tx);
    const o = {
      txid,
      hash: txid,
      size: core.getTransactionSize(tx),
      vsize: core.getTransactionSize(tx),
      version: tx.version,
      locktime: tx.locktime,
      // a coinbase input has "coinbase" (hex) and no txid/vout (src/rpc/rawtransaction.cpp:72-96)
      vin: tx.inputs.map((i) => (i.vout === 0xffffffff && /^0+$/.test(i.txid) ? { coinbase: toHex(i.scriptSig), sequence: i.sequence } : { txid: i.txid, vout: i.vout, scriptSig: { asm: '', hex: toHex(i.scriptSig) }, sequence: i.sequence })),
      vout: tx.outputs.map((out, n) => {
        const c = core.classifyScript(out.script);
        const spk = { asm: '', hex: toHex(out.script), type: c.type };
        if (c.type === 'pubkeyhash' || c.type === 'scripthash') {
          spk.reqSigs = 1;
          spk.addresses = [core.scriptToAddress(out.script, net)];
        }
        return { value: D(out.value), n, scriptPubKey: spk };
      }),
    };
    if (rec && rec.height !== null && rec.height !== undefined) {
      o.blockhash = rec.blockhash;
      o.confirmations = confirmations(rec.height);
      o.time = state.blocks[rec.height].time;
      o.blocktime = o.time;
    }
    return o;
  }

  // Simulated AcceptToMemoryPool for sendrawtransaction (fLimitFree=false), reading of src/validation.cpp:607-805
  // and src/rpc/rawtransaction.cpp:863-925.
  function acceptToMempool(hex) {
    let tx;
    try {
      tx = core.decodeTransaction(hex);
    } catch {
      throw new Rpc(-22, 'TX decode failed');
    }
    const txid = core.getTxid(tx);
    if (state.mempool.has(txid)) return txid;
    const rec = state.txs.get(txid);
    if (rec && rec.height !== null) throw new Rpc(-27, 'transaction already in block chain');
    if (enforceStandard) {
      const v = core.checkStandardTx(tx);
      if (!v.standard) throw new Rpc(-26, `64: ${v.reason}`);
    }
    const prevs = tx.inputs.map(prevoutOf);
    if (prevs.some((p) => !p)) throw new Rpc(-25, 'Missing inputs');
    let inValue = 0n;
    for (const p of prevs) inValue += p.value;
    const outValue = tx.outputs.reduce((s, o) => s + o.value, 0n);
    const fee = inValue - outValue;
    if (fee < 0n) throw new Rpc(-26, '16: bad-txns-in-belowout');
    const ver = core.verifyTransaction(tx, prevs.map((p, i) => ({ script: p.script, value: p.value, redeemScript: undefined })), {});
    // verifyTransaction needs redeem scripts only to sign; checking P2SH uses the scriptSig's last push.
    if (!ver.valid) throw new Rpc(-26, '16: mandatory-script-verify-flag-failed (Script failed an OP_CHECKSIG/CHECKMULTISIG)');
    const size = core.getTransactionSize(tx);
    if (!relaxMinFee && fee < BigInt(size) * 100n) {
      // src/validation.cpp:790-793 "insufficient priority" unless the input priority exceeds COIN*144/250
      let prio = 0;
      prevs.forEach((p) => (prio += Number(p.value) * Math.max(confirmations(p.height), 1)));
      prio /= Math.max(size - 148 * tx.inputs.length, 1);
      if (prio <= (Number(KOINU) * 144) / 250) throw new Rpc(-26, '66: insufficient priority');
    }
    if (fee > 100n * KOINU) throw new Rpc(-26, '256: absurdly-high-fee');
    state.mempool.set(txid, { tx, fee, size });
    prevs.forEach((_p, i) => state.utxos.delete(`${tx.inputs[i].txid}:${tx.inputs[i].vout}`));
    addTx(tx, null);
    return txid;
  }

  const splitVariants = (hex) => {
    // signrawtransaction accepts several serialized transactions concatenated (src/rpc/rawtransaction.cpp:667-672).
    try {
      return [core.decodeTransaction(hex)];
    } catch {
      /* try splitting */
    }
    for (let cut = 20; cut < hex.length - 20; cut += 2) {
      try {
        const a = core.decodeTransaction(hex.slice(0, cut));
        const rest = splitVariants(hex.slice(cut));
        return [a, ...rest];
      } catch {
        /* keep looking */
      }
    }
    throw new Rpc(-22, 'TX decode failed');
  };

  const HASHTYPES = { ALL: 1, NONE: 2, SINGLE: 3, 'ALL|ANYONECANPAY': 0x81, 'NONE|ANYONECANPAY': 0x82, 'SINGLE|ANYONECANPAY': 0x83 };

  function signRaw([hex, prevtxs, privkeys, sighash]) {
    const variants = splitVariants(hex);
    let tx = variants[0];
    const given = Array.isArray(privkeys);
    const keyList = given ? privkeys.map((w) => core.decodeWif(w, net)) : [...state.keys.values()].map((k) => ({ privateKey: k.priv, compressed: k.compressed }));
    const redeems = new Map(); // p2sh script hex -> redeem
    const supplied = new Map();
    for (const p of prevtxs || []) {
      supplied.set(`${p.txid}:${p.vout}`, { script: fromHex(p.scriptPubKey), value: toKoinu(p.amount ?? '0') });
      if (given && p.redeemScript) redeems.set(p.scriptPubKey, fromHex(p.redeemScript));
    }
    if (!given) for (const r of state.cscripts.values()) redeems.set(toHex(core.p2shScriptForRedeemScript(r)), r);
    const hashType = sighash ? HASHTYPES[sighash] : 1;
    if (hashType === undefined) throw new Rpc(-8, 'Invalid sighash param');
    const errors = [];
    tx.inputs.forEach((inp, i) => {
      const prev = supplied.get(`${inp.txid}:${inp.vout}`) || prevoutOf(inp);
      if (!prev) return errors.push({ txid: inp.txid, vout: inp.vout, error: 'Input not found or already spent' });
      const c = core.classifyScript(prev.script);
      if (c.type === 'pubkeyhash') {
        const k = keyList.find((kk) => toHex(core.hash160(core.getPublicKey(kk.privateKey, kk.compressed))) === toHex(c.hash));
        if (k) tx = core.signP2pkhInput(tx, i, k.privateKey, prev.script, { hashType, compressed: k.compressed });
        else for (const v of variants) if (v.inputs[i] && v.inputs[i].scriptSig.length) tx = core.withScriptSig(tx, i, v.inputs[i].scriptSig);
      } else if (c.type === 'scripthash') {
        const redeem = redeems.get(toHex(prev.script));
        if (!redeem) return errors.push({ txid: inp.txid, vout: inp.vout, error: 'Operation not valid with the current stack size' });
        const ms = core.classifyScript(redeem);
        for (const kk of keyList) {
          const pub = core.getPublicKey(kk.privateKey, true);
          if (ms.pubkeys.some((p) => toHex(p) === toHex(pub))) tx = core.signP2shMultisigInput(tx, i, kk.privateKey, redeem, prev.script, { hashType });
        }
        const sigs = variants.filter((v) => v.inputs[i] && v.inputs[i].scriptSig.length).map((v) => v.inputs[i].scriptSig);
        if (sigs.length) tx = core.combineMultisigInput(tx, i, [tx.inputs[i].scriptSig, ...sigs].filter((s) => s.length), redeem, prev.script);
      }
      const v = core.verifyInput(tx, i, prev.script);
      if (!v.valid) errors.push({ txid: inp.txid, vout: inp.vout, scriptSig: toHex(tx.inputs[i].scriptSig), sequence: inp.sequence, error: 'Operation not valid with the current stack size' });
    });
    const r = { hex: core.encodeTransactionHex(tx), complete: errors.length === 0 };
    if (errors.length) r.errors = errors;
    return r;
  }

  const handlers = {
    getblockchaininfo: () => ({ chain, blocks: state.height, headers: state.height, bestblockhash: blockHash(state.height), difficulty: D(0n), pruned: false }),
    getblockhash: ([h]) => {
      if (!state.blocks[h]) throw new Rpc(-8, 'Block height out of range');
      return blockHash(h);
    },
    getblockcount: () => state.height,
    getbestblockhash: () => blockHash(state.height),
    getnetworkinfo: () => ({ version: 1149900, subversion: '/Shibetoshi:1.14.99/ (FAKE)', relayfee: D(100_000n), incrementalfee: D(10_000n), softdustlimit: D(1_000_000n), harddustlimit: D(100_000n), connections: 0 }),
    getwalletinfo: () => ({ walletversion: 130000, balance: handlers.getbalance([]) }),
    getbalance: () => D(walletUtxos().reduce((s, u) => s + u.value, 0n)),
    generate: ([n, _maxtries, auxpow]) => Array.from({ length: n }, () => mineBlock(!!auxpow)),
    getnewaddress: () => newWalletAddress(),
    dumpprivkey: ([a]) => {
      const k = state.keys.get(a);
      if (!k) throw new Rpc(-4, `Private key for address ${a} is not known`);
      return k.wif;
    },
    importprivkey: ([wif]) => {
      let d;
      try {
        d = core.decodeWif(wif, net);
      } catch {
        throw new Rpc(-5, 'Invalid private key encoding');
      }
      addKey(d.privateKey, d.compressed);
      return null;
    },
    validateaddress: ([a]) => {
      if (!core.isValidAddress(a, net)) return { isvalid: false };
      const dec = core.decodeAddress(a, net);
      const o = { isvalid: true, address: a, scriptPubKey: toHex(core.addressToScript(a, net)), ismine: state.keys.has(a) || state.cscripts.has(a), iswatchonly: false, isscript: dec.type === 'p2sh' };
      const k = state.keys.get(a);
      if (k) Object.assign(o, { pubkey: toHex(k.pub), iscompressed: k.compressed });
      return o;
    },
    signmessage: ([a, m]) => {
      const k = state.keys.get(a);
      if (!k) throw new Rpc(-4, 'Private key not available');
      return core.signMessage(m, k.wif);
    },
    signmessagewithprivkey: ([wif, m]) => core.signMessage(m, wif),
    verifymessage: ([a, sig, m]) => {
      if (!core.isValidAddress(a, net)) throw new Rpc(-3, 'Invalid address');
      return core.verifyMessage(m, a, sig, net);
    },
    createmultisig: ([n, keys]) => {
      const redeem = core.multisigScript(n, keys.map(fromHex));
      return { address: core.p2shAddressFromScript(redeem, net), redeemScript: toHex(redeem) };
    },
    addmultisigaddress: ([n, keys]) => {
      const redeem = core.multisigScript(n, keys.map(fromHex));
      const a = core.p2shAddressFromScript(redeem, net);
      state.cscripts.set(a, redeem);
      return a;
    },
    decodescript: ([h]) => {
      const s = fromHex(h);
      const c = core.classifyScript(s);
      const o = { asm: '', type: c.type };
      if (c.type === 'multisig') {
        o.reqSigs = c.m;
        o.addresses = c.pubkeys.map((p) => core.p2pkhAddress(p, net));
      }
      if (c.type !== 'scripthash') o.p2sh = core.p2shAddressFromScript(s, net);
      return o;
    },
    decoderawtransaction: ([h]) => {
      try {
        return txJson(core.decodeTransaction(h), null);
      } catch {
        throw new Rpc(-22, 'TX decode failed');
      }
    },
    getrawtransaction: ([txid, verbose]) => {
      const rec = txOf(txid);
      if (!rec) {
        throw new Rpc(-5, txindex ? 'No such mempool or blockchain transaction. Use gettransaction for wallet transactions.' : 'No such mempool transaction. Use -txindex to enable blockchain transaction queries');
      }
      return verbose ? { hex: rec.hex, ...txJson(rec.tx, rec) } : rec.hex;
    },
    gettxout: ([txid, n]) => {
      const u = state.utxos.get(`${txid}:${n}`);
      if (!u) return null;
      const c = core.classifyScript(u.script);
      return {
        bestblock: blockHash(state.height),
        confirmations: confirmations(u.height),
        value: D(u.value),
        scriptPubKey: { asm: '', hex: toHex(u.script), type: c.type, reqSigs: 1, addresses: c.type === 'pubkeyhash' || c.type === 'scripthash' ? [core.scriptToAddress(u.script, net)] : [] },
        version: 1,
        coinbase: u.coinbase,
      };
    },
    listunspent: ([minconf]) => walletUtxos().filter((u) => confirmations(u.height) >= (minconf ?? 1)).map((u) => ({ txid: u.txid, vout: u.vout, address: core.scriptToAddress(u.script, net), scriptPubKey: toHex(u.script), amount: D(u.value), confirmations: confirmations(u.height), spendable: true })),
    getblockheader: ([hash]) => {
      const b = state.blocks.find((x) => x.hash === hash);
      if (!b) throw new Rpc(-5, 'Block not found');
      const out = { hash, confirmations: state.height - b.height + 1, height: b.height, version: 536870912, versionHex: '00000001', merkleroot: 'ab'.repeat(32), time: b.time, mediantime: b.time, nonce: 0, bits: '207fffff' };
      if (headers) {
        const hd = headers.header(b.height);
        Object.assign(out, { version: hd.version, versionHex: (hd.version >>> 0).toString(16).padStart(8, '0'), merkleroot: b.height === 0 ? core_genesisMerkle(hd) : headers.merkleRootHex(b.txids), time: hd.time, nonce: hd.nonce, bits: hd.bits.toString(16) });
      } else if (b.height === 0) Object.assign(out, { version: 1, versionHex: '00000001', merkleroot: '5b2a3f53f605d62c53e62932dac6925e3d74afa5a4b459745c36d42d0ed26a69', time: 1296688602, nonce: 2 });
      if (b.height > 0) out.previousblockhash = state.blocks[b.height - 1].hash;
      return out;
    },
    getblock: ([hash]) => {
      const b = state.blocks.find((x) => x.hash === hash);
      if (!b) throw new Rpc(-5, 'Block not found');
      return { hash, confirmations: state.height - b.height + 1, height: b.height, tx: b.txids, time: b.time };
    },
    gettxoutproof: ([txids, blockhash]) => {
      if (!headers) throw new Rpc(-1, 'FAKE node: gettxoutproof needs the FAKE header service (@dogejs/node must be built)');
      const first = state.txs.get(txids[0]);
      if (!first || first.height === null || first.height === undefined) throw new Rpc(-5, 'Transaction not yet in block');
      const b = state.blocks[first.height];
      if (blockhash && blockhash !== b.hash) throw new Rpc(-5, '(Not all) transactions not found in specified block');
      if (!txids.every((x) => b.txids.includes(x))) throw new Rpc(-5, '(Not all) transactions not found in specified block');
      const proof = headers.proof(b.height, b.txids, txids);
      state.proofs.set(proof, txids);
      return proof;
    },
    verifytxoutproof: ([proof]) => state.proofs.get(proof) || [],
    invalidateblock: ([hash]) => (reorgRpcs ? invalidateTip(hash) : (() => { throw new Rpc(-32601, 'Method not found'); })()),
    reconsiderblock: ([hash]) => {
      if (!reorgRpcs) throw new Rpc(-32601, 'Method not found');
      if (!state.blocks.some((x) => x.hash === hash) && !/^[0-9a-f]{64}$/.test(hash)) throw new Rpc(-8, 'blockhash must be of length 64');
      return null; // the FAKE keeps the new chain (equal work, first seen wins in Core too)
    },
    getrawmempool: () => [...state.mempool.keys()],
    getmempoolinfo: () => ({ size: state.mempool.size, bytes: 0 }),
    estimatesmartfee: ([n]) => ({ feerate: new Dec('-1.00000000'), blocks: n }),
    sendtoaddress: ([addr, amountText]) => {
      const amount = toKoinu(amountText);
      const pick = walletUtxos().sort((a, b) => (a.value < b.value ? 1 : -1))[0];
      if (!pick || pick.value < amount + 2n * KOINU / 100n) throw new Rpc(-6, 'Insufficient funds');
      const change = newWalletAddress();
      const fee = 1_000_000n; // 0.01 DOGE
      const tx = {
        version: 1,
        locktime: 0,
        inputs: [{ txid: pick.txid, vout: pick.vout, scriptSig: new Uint8Array(), sequence: 0xffffffff }],
        outputs: [{ value: amount, script: core.addressToScript(addr, net) }, { value: pick.value - amount - fee, script: core.addressToScript(change, net) }],
      };
      const k = state.keys.get(core.scriptToAddress(pick.script, net));
      const signed = core.signP2pkhInput(tx, 0, k.priv, pick.script, { compressed: k.compressed });
      return acceptToMempool(core.encodeTransactionHex(signed));
    },
    sendrawtransaction: ([hex]) => acceptToMempool(hex),
    signrawtransaction: (p) => signRaw(p),
    stop: () => {
      state.stopped = true;
      return 'FAKE node stopping';
    },
  };

  const expectedAuth = 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(stringifyDec(obj));
      };
      if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401);
        return res.end();
      }
      let msg;
      try {
        msg = parseJsonDec(body);
      } catch {
        return send(400, { result: null, error: { code: -32700, message: 'Parse error' }, id: null });
      }
      const { method, params = [], id } = msg;
      state.requests.push(method);
      try {
        if (inject[method]) {
          const r = inject[method](params);
          if (r !== undefined && r.error) return send(r.error.code === -32601 ? 404 : 500, { result: null, error: r.error, id });
          if (r !== undefined) return send(200, { result: r.result ?? null, error: null, id });
        }
        const h = handlers[method];
        if (!h) throw new Rpc(-32601, 'Method not found');
        return send(200, { result: h(params), error: null, id });
      } catch (e) {
        if (e instanceof Rpc) return send(e.rpcCode === -32601 ? 404 : 500, { result: null, error: { code: e.rpcCode, message: e.message }, id });
        // Any other exception inside the fake is a bug in the FAKE; surface it as an RPC misc error.
        return send(500, { result: null, error: { code: -1, message: `FAKE node internal error: ${e && e.message}` }, id });
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/`,
    user,
    password,
    state,
    handlers,
    onBlock: (cb) => state.blockCallbacks.push(cb),
    close: () => new Promise((r) => server.close(r)),
  };
}
