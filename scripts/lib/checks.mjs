// The numbered checks (a-i first, j-r added for core 0.3 and backends 0.2). Each takes (t, ctx): t records assertions, ctx talks to the node and to DogeJS.
// Every RPC used is listed with its Dogecoin Core source location in docs/RPC-REFERENCE.md.
import { RpcError } from './rpc.mjs';
import { ALLOW_FREE_THRESHOLD } from './context.mjs';
import { checkJ, checkK, checkL, checkM } from './checks-tx.mjs';
import { checkN, checkO, checkP } from './checks-backends.mjs';
import { checkQ } from './checks-cli.mjs';
import { checkR } from './checks-node.mjs';
import { KOINU, bytesEqual, fromHex, koinuToDecimal, toHex, toKoinu, fmtKoinu } from './util.mjs';

const doge = (n) => BigInt(n) * KOINU;

// ---------------------------------------------------------------------------------------------------------------
async function checkA(t, ctx) {
  const { rpc, core } = ctx;
  const info = await rpc.call('getblockchaininfo');
  t.eq(info.chain, 'regtest', 'node chain is regtest (src/rpc/blockchain.cpp:1181)');
  const net = await rpc.call('getnetworkinfo');
  t.note(`node version ${net.version} ${net.subversion}`);
  if (Number(net.version) !== 1149900) {
    t.note(
      'the Core source used to write this harness is 1.14.99 (master, src/clientversion.h:18-21). A released binary (for example 1.14.9) can differ: ' +
        'if checks fail on RPC names/fields, compare against your binary\'s `help` output.',
    );
  }
  const h0 = await ctx.height();
  const { balance, mined } = await ctx.ensureFunds(doge(1000));
  const h1 = await ctx.height();
  t.ok(balance >= doge(1000), `wallet has mature funds (${fmtKoinu(balance)})`);
  t.note(`height ${h0} -> ${h1} (${mined} blocks mined by this run). Regtest coinbase maturity is 60 (src/chainparams.cpp:423); wallet counts a coinbase as spendable at depth 61 (src/auxpow.cpp:64-69).`);

  // Observe maturity directly: every coinbase output that listunspent offers must be at least 61 deep.
  const unspent = await rpc.call('listunspent', [1]);
  let coinbaseSeen = 0;
  for (const u of unspent.slice(0, 8)) {
    const o = await rpc.call('gettxout', [u.txid, u.vout]);
    if (o && o.coinbase === true) {
      coinbaseSeen++;
      t.ok(o.confirmations >= 61, `coinbase output ${u.txid.slice(0, 8)}:${u.vout} offered by the wallet has >= 61 confirmations`, `confirmations=${o.confirmations}`);
    }
  }
  t.note(`${coinbaseSeen} coinbase outputs inspected for maturity`);

  // getrawtransaction on an unknown txid tells us whether -txindex is on (src/rpc/rawtransaction.cpp:225-226, error text differs).
  try {
    await rpc.call('getrawtransaction', ['11'.repeat(32)]);
    t.warn('getrawtransaction found a made-up txid: unexpected');
  } catch (e) {
    if (!(e instanceof RpcError)) throw e;
    if (/txindex/i.test(e.rpcMessage)) t.warn('the node runs WITHOUT txindex=1: getrawtransaction cannot find confirmed transactions whose outputs are all spent, and the CoreRpcBackend reports "not found" lookups as UNSUPPORTED. Add txindex=1 to dogecoin.conf (a fresh regtest datadir is needed to change it).');
    else t.note(`txindex appears to be on (unknown txid error: ${e.rpcMessage})`);
  }

  // The node's own wallet address must be recognised as a regtest P2PKH address by DogeJS.
  const addr = await ctx.sink();
  t.ok(core.isValidAddress(addr, core.regtest), 'DogeJS accepts the node wallet address as a regtest address', addr);
  const dec = core.decodeAddress(addr, core.regtest);
  t.eq(dec.type, 'p2pkh', 'node getnewaddress returns a P2PKH address');
  t.ok(!core.isValidAddress(addr, core.mainnet), 'DogeJS does not accept the regtest address as mainnet');
}

// ---------------------------------------------------------------------------------------------------------------
async function checkB(t, ctx) {
  const { rpc, core } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(1));

  // (1) DogeJS addresses -> node validateaddress (src/rpc/misc.cpp:152)
  for (const compressed of [true, false]) {
    const k = ctx.newKey(compressed);
    const v = await rpc.call('validateaddress', [k.address]);
    const tag = compressed ? 'compressed' : 'uncompressed';
    t.eq(v.isvalid, true, `node validates DogeJS ${tag} P2PKH address`);
    t.eq(v.scriptPubKey, toHex(k.script), `${tag}: node scriptPubKey equals DogeJS addressToScript`);
    t.eq(v.isscript, false, `${tag}: node says not a script address`);
    t.eq(v.ismine, false, `${tag}: address is not yet in the node wallet`);
  }
  // P2SH
  const pubs = [0, 1, 2].map(() => ctx.newKey().pub);
  const redeem = core.multisigScript(2, pubs);
  const p2sh = core.p2shAddressFromScript(redeem, net);
  const vs = await rpc.call('validateaddress', [p2sh]);
  t.eq(vs.isvalid, true, 'node validates DogeJS P2SH address');
  t.eq(vs.isscript, true, 'node says the P2SH address is a script address');
  t.eq(vs.scriptPubKey, toHex(core.p2shScriptForRedeemScript(redeem)), 'node scriptPubKey equals DogeJS p2shScriptForRedeemScript');
  // Wrong-network addresses are invalid for a regtest node and for DogeJS (P2PKH only: regtest and testnet share the P2SH byte 0xc4).
  const k0 = ctx.newKey();
  const mainAddr = core.p2pkhAddress(k0.pub, core.mainnet);
  const testAddr = core.p2pkhAddress(k0.pub, core.testnet);
  for (const [name, a] of [['mainnet', mainAddr], ['testnet', testAddr]]) {
    t.eq((await rpc.call('validateaddress', [a])).isvalid, false, `node rejects a ${name} P2PKH address on regtest`);
    t.eq(core.isValidAddress(a, net), false, `DogeJS rejects a ${name} P2PKH address for regtest`);
  }

  // (2) DogeJS WIF -> node importprivkey (src/wallet/rpcdump.cpp:83), node must derive the same address
  for (const compressed of [true, false]) {
    const k = ctx.newKey(compressed);
    const tag = compressed ? 'compressed' : 'uncompressed';
    t.ok(core.isValidWif(k.wif, net) && !core.isValidWif(k.wif, core.mainnet), `${tag}: WIF is valid for regtest only`);
    await rpc.call('importprivkey', [k.wif, '', false]); // rescan=false: the key is new, nothing to find
    const v = await rpc.call('validateaddress', [k.address]);
    t.eq(v.ismine, true, `${tag}: node wallet owns the DogeJS address after importprivkey`);
    t.eq(v.iscompressed, compressed, `${tag}: node reports the same compression flag`);
    t.eq(v.pubkey, toHex(k.pub), `${tag}: node pubkey equals DogeJS pubkey`);
    // dumpprivkey (src/wallet/rpcdump.cpp:551) must give back exactly the WIF we imported.
    const back = await rpc.call('dumpprivkey', [k.address]);
    t.ok(back === k.wif, `${tag}: dumpprivkey returns the imported WIF unchanged`);
  }

  // (3) node key -> DogeJS
  const nodeAddr = await rpc.call('getnewaddress');
  const nodeWif = await rpc.call('dumpprivkey', [nodeAddr]);
  const dw = core.decodeWif(nodeWif, net);
  const pub = core.getPublicKey(dw.privateKey, dw.compressed);
  t.eq(core.p2pkhAddress(pub, net), nodeAddr, 'DogeJS derives the node address from the node\'s dumped key');
  t.eq(dw.compressed, true, 'node wallet keys are compressed (Core default)');
  const vn = await rpc.call('validateaddress', [nodeAddr]);
  t.eq(vn.pubkey, toHex(pub), 'node pubkey equals DogeJS pubkey derived from the dumped key');
  t.eq(core.encodeWif(dw.privateKey, { network: net, compressed: dw.compressed }), nodeWif, 'DogeJS re-encodes the node WIF identically');
}

// ---------------------------------------------------------------------------------------------------------------
const MESSAGES = [
  ['ascii', 'hello dogecoin'],
  ['empty', ''],
  ['unicode', 'Such Wow \u{1F415} — Ünïcödé ✓ 日本語 ℵ'],
  ['whitespace', 'line1\nline2 \t end '],
  ['len-252', 'a'.repeat(252)],
  ['len-253 (CompactSize 0xfd boundary)', 'b'.repeat(253)],
  ['len-300', 'c'.repeat(300)],
];

async function checkC(t, ctx) {
  const { rpc, core } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(1));
  // One secret, imported twice: once as a compressed key and once as an uncompressed key (two different addresses).
  const priv = core.generatePrivateKey();
  const forms = [true, false].map((compressed) => {
    const pub = core.getPublicKey(priv, compressed);
    return { compressed, wif: core.encodeWif(priv, { network: net, compressed }), address: core.p2pkhAddress(pub, net), tag: compressed ? 'compressed' : 'uncompressed' };
  });
  for (const f of forms) await rpc.call('importprivkey', [f.wif, '', false]);
  const other = (await ctx.sink()); // a different, valid address for negative tests
  const nodeOwn = await rpc.call('getnewaddress');
  const nodeOwnWif = await rpc.call('dumpprivkey', [nodeOwn]);
  forms.push({ compressed: true, wif: nodeOwnWif, address: nodeOwn, tag: 'node-generated' });

  const b64first = (sig) => Buffer.from(sig, 'base64')[0];
  let identical = 0;
  let different = 0;
  for (const f of forms) {
    for (const [mname, msg] of MESSAGES) {
      const lab = `${f.tag}/${mname}`;
      // node -> DogeJS: signmessage (src/wallet/rpcwallet.cpp:489)
      const nodeSig = await rpc.call('signmessage', [f.address, msg]);
      t.ok(core.verifyMessage(msg, f.address, nodeSig, net), `${lab}: node signmessage -> DogeJS verifyMessage`);
      const rec = core.recoverMessageSigner(msg, nodeSig, net);
      t.eq(rec.address, f.address, `${lab}: DogeJS recovers the signer address from the node signature`);
      t.eq(rec.compressed, f.compressed, `${lab}: recovered compression flag matches (header byte ${b64first(nodeSig)})`);
      t.ok(!core.verifyMessage(msg + 'x', f.address, nodeSig, net), `${lab}: tampered message fails in DogeJS`);
      t.ok(!core.verifyMessage(msg, other, nodeSig, net), `${lab}: wrong address fails in DogeJS`);
      // signmessagewithprivkey (src/rpc/misc.cpp:389) needs no wallet; must equal signmessage
      const viaKey = await rpc.call('signmessagewithprivkey', [f.wif, msg]);
      t.ok(viaKey === nodeSig, `${lab}: node signmessage and signmessagewithprivkey agree`);
      // DogeJS -> node: verifymessage (src/rpc/misc.cpp:335)
      const mySig = core.signMessage(msg, f.wif);
      t.eq(await rpc.call('verifymessage', [f.address, mySig, msg]), true, `${lab}: DogeJS signMessage -> node verifymessage`);
      t.eq(await rpc.call('verifymessage', [f.address, mySig, msg + 'x']), false, `${lab}: node rejects tampered message`);
      t.eq(await rpc.call('verifymessage', [other, mySig, msg]), false, `${lab}: node rejects wrong address`);
      if (mySig === nodeSig) identical++;
      else different++;
    }
  }
  if (different === 0) t.note(`DogeJS and node signatures were byte-identical in all ${identical} cases (expected: both use RFC 6979 without extra entropy; src/key.cpp:198-212 SignCompact passes NULL extra data)`);
  else t.warn(`${different} of ${identical + different} signatures differed byte-wise although every one verified in both directions (RFC 6979 determinism was expected to make them equal)`);

  // Compression is part of the signature: a compressed-key signature must not verify for the uncompressed address, either side.
  const [comp, uncomp] = forms;
  const m = 'compression matters';
  const sigC = core.signMessage(m, comp.wif);
  t.eq(core.verifyMessage(m, uncomp.address, sigC, net), false, 'DogeJS: compressed-key signature does not verify for the uncompressed address');
  t.eq(await rpc.call('verifymessage', [uncomp.address, sigC, m]), false, 'node: compressed-key signature does not verify for the uncompressed address');
  // Raw-key API gives the same signature as the WIF API
  t.eq(core.signMessage(m, priv, { compressed: false }), core.signMessage(m, uncomp.wif), 'DogeJS raw key + compressed:false equals the uncompressed WIF signature');
}

// ---------------------------------------------------------------------------------------------------------------
async function compareDecoded(t, ctx, hex, signedTx, label) {
  const { core } = ctx;
  const d = await ctx.decode(hex);
  t.eq(d.txid, core.getTxid(signedTx), `${label}: node txid equals DogeJS getTxid`);
  t.eq(d.version, signedTx.version, `${label}: version`);
  t.eq(d.locktime, signedTx.locktime, `${label}: locktime`);
  t.eq(d.size, core.getTransactionSize(signedTx), `${label}: node size equals DogeJS getTransactionSize`);
  t.eq(d.vin.length, signedTx.inputs.length, `${label}: input count`);
  t.eq(d.vout.length, signedTx.outputs.length, `${label}: output count`);
  signedTx.inputs.forEach((inp, i) => {
    t.eq(d.vin[i].txid, inp.txid, `${label}: vin[${i}].txid`);
    t.eq(d.vin[i].vout, inp.vout, `${label}: vin[${i}].vout`);
    t.eq(d.vin[i].sequence, inp.sequence, `${label}: vin[${i}].sequence`);
    t.eq(d.vin[i].scriptSig.hex, toHex(inp.scriptSig), `${label}: vin[${i}].scriptSig bytes`);
  });
  signedTx.outputs.forEach((out, i) => {
    t.eq(toKoinu(d.vout[i].value), out.value, `${label}: vout[${i}].value`);
    t.eq(d.vout[i].scriptPubKey.hex, toHex(out.script), `${label}: vout[${i}].scriptPubKey`);
    const cls = core.classifyScript(out.script);
    t.eq(d.vout[i].scriptPubKey.type, cls.type, `${label}: vout[${i}] script type (node vs DogeJS classifyScript)`);
    if (cls.type === 'pubkeyhash' || cls.type === 'scripthash') {
      t.eq((d.vout[i].scriptPubKey.addresses || [])[0], core.scriptToAddress(out.script, core.regtest), `${label}: vout[${i}] address (node vs DogeJS scriptToAddress)`);
    }
  });
  return d;
}

async function checkD(t, ctx) {
  const { rpc, core } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(100));
  const dest = await ctx.sink();
  for (const compressed of [true, false]) {
    const tag = compressed ? 'compressed' : 'uncompressed';
    const key = ctx.newKey(compressed);
    const change = ctx.newKey();
    const amount = doge(5);
    const { utxo: u0, confirmations, rawHex } = await ctx.fund(key.address, amount);
    const utxo = { ...u0, compressed };
    t.eq(confirmations, 1, `${tag}: funding output has 1 confirmation`);

    // gettxout (src/rpc/blockchain.cpp:1008) must agree with getrawtransaction and with DogeJS
    const out = await rpc.call('gettxout', [utxo.txid, utxo.vout]);
    t.ok(out !== null, `${tag}: gettxout finds the unspent output`);
    t.eq(toKoinu(out.value), amount, `${tag}: gettxout value`);
    t.eq(out.scriptPubKey.hex, toHex(core.addressToScript(key.address, net)), `${tag}: node scriptPubKey equals DogeJS addressToScript`);
    const decodedFunding = core.decodeTransaction(rawHex);
    t.eq(core.getTxid(decodedFunding), utxo.txid, `${tag}: DogeJS decodes the node's raw funding tx and recomputes the same txid`);
    t.eq(core.encodeTransactionHex(decodedFunding), rawHex, `${tag}: DogeJS re-serialises the node's funding tx byte for byte`);

    // build + sign with DogeJS
    const built = core.buildTransaction({
      network: net,
      utxos: [utxo],
      outputs: [{ address: dest, value: doge(2) }],
      changeAddress: change.address,
    });
    const signed = core.signInputs(built.tx, built.prevouts, [key.wif]);
    const ver = core.verifyTransaction(signed, built.prevouts);
    t.ok(ver.valid, `${tag}: DogeJS verifyTransaction accepts its own signature`, JSON.stringify(ver.inputs));
    const hex = core.encodeTransactionHex(signed);
    const size = core.getTransactionSize(signed);
    t.ok(size <= built.estimatedSize, `${tag}: signed size ${size} <= estimate ${built.estimatedSize}`);
    t.note(`${tag}: builder fee ${fmtKoinu(built.fee)}, size ${size}, estimate ${built.estimatedSize}`);

    // testmempoolaccept does not exist in this Core tree (no hit in src/); probe anyway for newer binaries.
    try {
      const tma = await rpc.call('testmempoolaccept', [[hex]]);
      const first = Array.isArray(tma) ? tma[0] : undefined;
      t.ok(first && first.allowed === true, `${tag}: testmempoolaccept allows the transaction`, JSON.stringify(first));
    } catch (e) {
      if (e instanceof RpcError && e.code === -32601) t.note('testmempoolaccept is not available on this node (not present in the Core 1.14.99 source); using sendrawtransaction directly');
      else throw e;
    }

    // DogeJS decode vs node decode
    await compareDecoded(t, ctx, hex, signed, tag);

    // broadcast
    const sent = await rpc.call('sendrawtransaction', [hex]);
    t.eq(sent, core.getTxid(signed), `${tag}: sendrawtransaction returns the DogeJS txid`);
    const pool = await rpc.call('getrawmempool');
    t.ok(pool.includes(sent), `${tag}: transaction is in the mempool`);
    await ctx.mine(1);
    const conf = await rpc.call('getrawtransaction', [sent, true]);
    t.ok(conf.confirmations >= 1, `${tag}: transaction is confirmed`, `confirmations=${conf.confirmations}`);
    t.eq(conf.hex, hex, `${tag}: node stored exactly the bytes DogeJS produced`);

    // outputs / values / fee exactly as the builder reported
    t.eq(conf.vout.length, built.tx.outputs.length, `${tag}: output count as built`);
    built.tx.outputs.forEach((o, i) => t.eq(toKoinu(conf.vout[i].value), o.value, `${tag}: confirmed vout[${i}] value as built`));
    const outTotal = conf.vout.reduce((s, o) => s + toKoinu(o.value), 0n);
    t.eq(amount - outTotal, built.fee, `${tag}: fee seen on chain (input - outputs) equals builder fee`);
    t.eq(outTotal, built.outputTotal, `${tag}: output total equals builder outputTotal`);
    t.eq(await rpc.call('gettxout', [utxo.txid, utxo.vout]), null, `${tag}: input is spent`);
    const chg = await rpc.call('gettxout', [sent, built.changeIndex]);
    t.ok(chg !== null && toKoinu(chg.value) === built.tx.outputs[built.changeIndex].value, `${tag}: change output is unspent with the built value`);
    // the wallet considers the destination received
    const nodeFee = amount - outTotal;
    t.ok(nodeFee >= BigInt(size) * 100n, `${tag}: fee >= node minimum relay fee for ${size} bytes (0.001 DOGE/kB)`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
async function checkE(t, ctx) {
  const { rpc, core } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(400));
  const sink = core.addressToScript(await ctx.sink(), net);

  // --- node's own policy numbers vs DogeJS constants (getnetworkinfo: src/rpc/net.cpp:437 and its pushKV lines) ---
  const ni = await rpc.call('getnetworkinfo');
  const cmp = (field, expected, name) => {
    if (ni[field] === undefined) return t.note(`getnetworkinfo has no "${field}" on this node: ${name} not cross-checked`);
    t.eq(toKoinu(ni[field]), expected, `node ${field} equals DogeJS ${name}`);
  };
  cmp('relayfee', core.MIN_RELAY_FEE_RATE, 'MIN_RELAY_FEE_RATE');
  cmp('incrementalfee', core.INCREMENTAL_RELAY_FEE_RATE, 'INCREMENTAL_RELAY_FEE_RATE');
  cmp('softdustlimit', core.SOFT_DUST_LIMIT, 'SOFT_DUST_LIMIT');
  cmp('harddustlimit', core.HARD_DUST_LIMIT, 'HARD_DUST_LIMIT');

  const std = await ctx.standardnessEnforced();
  if (std === true) t.note('node enforces standardness (acceptnonstdtxn=0): dust/standardness sub-checks run');
  else if (std === false) t.warn('node does NOT enforce standardness (regtest default: fRequireStandard=false, src/chainparams.cpp:458). Start it with acceptnonstdtxn=0 to run the dust/standardness sub-checks; they are skipped.');
  else t.warn(`standardness probe inconclusive (${ctx.info.standardnessProbe}); dust/standardness sub-checks skipped`);

  const freshKey = async (amount) => {
    const key = ctx.newKey();
    const { utxo, confirmations } = await ctx.fund(key.address, amount);
    return { key, utxo, confirmations };
  };
  const minRelayOf = (size, outs) => core.minRelayFee(size, outs);
  const spend = (f, extra) => ctx.exactFeeSpend({ utxo: f.utxo, key: f.key, payScript: sink, changeScript: sink, ...extra });

  // 1. builder at exactly the minimum relay rate is accepted
  {
    const f = await freshKey(doge(3));
    const built = core.buildTransaction({ network: net, utxos: [f.utxo], outputs: [{ address: await ctx.sink(), value: doge(1) }], changeAddress: await ctx.sink(), feeRate: core.MIN_RELAY_FEE_RATE });
    const signed = core.signInputs(built.tx, built.prevouts, [f.key.wif]);
    const size = core.getTransactionSize(signed);
    t.eq(built.fee, core.feeForSize(built.estimatedSize, core.MIN_RELAY_FEE_RATE), '1: builder fee is exactly feeForSize(estimate, MIN_RELAY_FEE_RATE)');
    t.ok(built.fee >= minRelayOf(size, built.tx.outputs), `1: builder fee ${built.fee} >= DogeJS minRelayFee(${size}) = ${minRelayOf(size, built.tx.outputs)}`);
    const r = await ctx.trySend(core.encodeTransactionHex(signed));
    t.ok(r.ok, '1: node accepts a builder transaction at the minimum relay rate', r.error && r.error.message);
    await ctx.mine(1);
  }

  // 2. one koinu below the node minimum is rejected; exactly the minimum is accepted (same UTXO, re-signed)
  {
    const f = await freshKey(doge(3));
    const feeOf = (size) => core.feeForSize(size, core.MIN_RELAY_FEE_RATE);
    const ok = spend(f, { pay: doge(1), feeOf });
    const bad = spend(f, { pay: doge(1), feeOf: (s) => feeOf(s) - 1n });
    const outs = ok.tx.outputs;
    t.ok(minRelayOf(bad.size, outs) > bad.fee, `2: DogeJS minRelayFee(${bad.size}) = ${minRelayOf(bad.size, outs)} exceeds the under-paying fee ${bad.fee}`);
    t.ok(core.isStandardTx(bad.tx), '2: the under-paying transaction is otherwise standard');
    const prio = ctx.priorityEstimate(f.utxo.value, f.confirmations, bad.size);
    t.note(`2: estimated relay priority ${prio.toExponential(2)} vs free threshold ${ALLOW_FREE_THRESHOLD.toExponential(2)} (src/txmempool.h:47-56); a high-priority tx may be exempt from the fee check`);
    const rb = await ctx.trySend(bad.hex);
    if (rb.ok) {
      t.ok(false, '2: node rejects a fee one koinu below the minimum', `accepted; priority estimate ${prio.toExponential(2)}${prio > ALLOW_FREE_THRESHOLD ? ' EXCEEDS the exemption threshold, so this may be the priority exemption (src/validation.cpp:790), not a DogeJS error' : ''}`);
    } else {
      t.eq(rb.error.code, -26, '2: rejection is RPC_VERIFY_REJECTED (-26, src/rpc/protocol.h:52)');
      t.ok(/insufficient (priority|fee)/.test(rb.error.rpcMessage), `2: rejection reason mentions insufficient fee/priority (got "${rb.error.rpcMessage}"; src/validation.cpp:792 and rawtransaction.cpp:911)`);
    }
    const ra = await ctx.trySend(ok.hex);
    t.ok(ra.ok, `2: node accepts exactly the minimum fee ${ok.fee} for ${ok.size} bytes`, ra.error && ra.error.message);
    await ctx.mine(1);
  }

  // 3. soft dust (0.001 <= output < 0.01 DOGE): standard, DogeJS predicts an extra 0.01 DOGE relay fee
  {
    const dust = 500_000n; // 0.005 DOGE
    const outProbe = { value: dust, script: sink };
    t.ok(core.isDust(outProbe, core.SOFT_DUST_LIMIT) && !core.isDust(outProbe, core.HARD_DUST_LIMIT), '3: DogeJS: 0.005 DOGE is soft dust but not hard dust');
    const f1 = await freshKey(doge(3));
    const withPenalty = spend(f1, { pay: dust, feeOf: (s) => minRelayOf(s, [outProbe, { value: 1n << 40n, script: sink }]) });
    t.ok(core.isStandardTx(withPenalty.tx), '3: DogeJS: soft-dust transaction is standard');
    const r1 = await ctx.trySend(withPenalty.hex);
    t.ok(r1.ok, `3: node accepts soft-dust tx paying DogeJS minRelayFee (${fmtKoinu(withPenalty.fee)})`, r1.error && r1.error.message);
    await ctx.mine(1);
    // Source says the soft-dust surcharge is applied only on the peer-relay path (fLimitFree=true), not for sendrawtransaction.
    const f2 = await freshKey(doge(3));
    const baseOnly = spend(f2, { pay: dust, feeOf: (s) => core.feeForSize(s, core.MIN_RELAY_FEE_RATE) });
    const r2 = await ctx.trySend(baseOnly.hex);
    if (r2.ok) {
      t.note('3: INFO node accepted the soft-dust tx WITHOUT the 0.01 DOGE surcharge via sendrawtransaction. Expected from source: the surcharge sits behind fLimitFree (src/validation.cpp:798) and sendrawtransaction passes fLimitFree=false (src/rpc/rawtransaction.cpp:896). DogeJS minRelayFee() is therefore the peer-relay requirement, stricter than what RPC submission enforces.');
      await ctx.mine(1);
    } else {
      t.warn(`3: node REJECTED the soft-dust tx without the surcharge (${r2.error.rpcMessage}); the source analysis predicted acceptance via RPC`);
    }
  }

  // 4. hard dust and other standardness rules (only when the node enforces standardness)
  if (std === true) {
    const hard = core.HARD_DUST_LIMIT;
    for (const [label, value, expectDust] of [['hard limit - 1 koinu', hard - 1n, true], ['exactly the hard limit', hard, false]]) {
      const f = await freshKey(doge(3));
      const out = { value, script: sink };
      t.eq(core.isDust(out, hard), expectDust, `4: DogeJS isDust(${label})`);
      const s = spend(f, { pay: value, feeOf: (sz) => minRelayOf(sz, [out, { value: 1n << 40n, script: sink }]) });
      const verdict = core.checkStandardTx(s.tx);
      t.eq(verdict.standard, !expectDust, `4: DogeJS checkStandardTx(${label}) standard=${!expectDust}${verdict.standard ? '' : ` (${verdict.reason})`}`);
      if (!verdict.standard) t.eq(verdict.reason, 'dust', `4: DogeJS reason for ${label}`);
      const r = await ctx.trySend(s.hex);
      if (expectDust) {
        t.ok(!r.ok, `4: node rejects an output of ${value} koinu (${label})`, 'node accepted it');
        if (!r.ok) t.ok(/dust/.test(r.error.rpcMessage), `4: node reason mentions dust (got "${r.error.rpcMessage}"; src/policy/policy.cpp:109-110)`);
      } else {
        t.ok(r.ok, `4: node accepts an output of exactly the hard dust limit`, r.error && r.error.message);
        if (r.ok) await ctx.mine(1);
      }
    }
    // version 3: predicted non-standard, rejected with "version"
    {
      const f = await freshKey(doge(3));
      const s = spend(f, { pay: doge(1), feeOf: (sz) => core.feeForSize(sz, core.RECOMMENDED_FEE_RATE), version: 3 });
      const v = core.checkStandardTx(s.tx);
      t.ok(!v.standard && v.reason === 'version', `4: DogeJS predicts non-standard "version" for tx version 3 (got ${JSON.stringify(v)})`);
      const r = await ctx.trySend(s.hex);
      t.ok(!r.ok && /version/.test(r.error.rpcMessage), '4: node rejects tx version 3 as "version"', r.error ? r.error.rpcMessage : 'accepted');
    }
  } else {
    t.note('4: hard-dust / version standardness sub-checks SKIPPED (node does not enforce standardness)');
  }

  // 5. absurd fee: node refuses fee > maxtxfee (default 100 DOGE) without allowhighfees; exactly 100 DOGE passes
  {
    t.eq(core.DEFAULT_MAX_TX_FEE, doge(100), '5: DogeJS DEFAULT_MAX_TX_FEE is 100 DOGE (src/validation.h:62)');
    const f = await freshKey(doge(150));
    const over = spend(f, { pay: doge(10), feeOf: () => doge(100) + 1n });
    const r = await ctx.trySend(over.hex);
    t.ok(!r.ok, '5: node rejects a fee of 100 DOGE + 1 koinu', 'accepted');
    if (!r.ok) t.ok(/absurdly-high-fee/.test(r.error.rpcMessage), `5: reason is absurdly-high-fee (got "${r.error.rpcMessage}"; src/validation.cpp:818-821)`);
    const at = spend(f, { pay: doge(10), feeOf: () => doge(100) });
    const r2 = await ctx.trySend(at.hex);
    t.ok(r2.ok, '5: node accepts a fee of exactly 100 DOGE (the comparison is strict, src/validation.cpp:818)', r2.error && r2.error.message);
    await ctx.mine(1);
    // and the builder refuses a fee rate above its ceiling by default
    let code = null;
    try {
      core.buildTransaction({ network: net, utxos: [f.utxo], outputs: [{ address: await ctx.sink(), value: doge(10) }], changeAddress: await ctx.sink(), feeRate: core.HIGH_FEE_RATE + 1n });
    } catch (e) {
      code = e.code;
    }
    t.eq(code, 'FEE_TOO_HIGH', '5: DogeJS builder refuses a fee rate above 10 DOGE/kB by default');
  }
}

// ---------------------------------------------------------------------------------------------------------------
async function checkF(t, ctx) {
  const { rpc, core } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(100));
  const keys = [ctx.newKey(), ctx.newKey(), ctx.newKey()];
  const pubs = keys.map((k) => k.pub);
  const redeem = core.multisigScript(2, pubs);
  const address = core.p2shAddressFromScript(redeem, net);
  const prevScript = core.p2shScriptForRedeemScript(redeem);

  // node createmultisig (src/rpc/misc.cpp:292): keys as hex public keys, order preserved
  const cm = await rpc.call('createmultisig', [2, pubs.map(toHex)]);
  t.eq(cm.redeemScript, toHex(redeem), 'node createmultisig redeemScript equals DogeJS multisigScript');
  t.eq(cm.address, address, 'node createmultisig address equals DogeJS p2shAddressFromScript');
  const ds = await rpc.call('decodescript', [toHex(redeem)]);
  t.eq(ds.type, 'multisig', 'node decodescript: type multisig (src/rpc/rawtransaction.cpp:536)');
  t.eq(ds.reqSigs, 2, 'node decodescript: reqSigs 2');
  t.eq(ds.p2sh, address, 'node decodescript: p2sh address equals DogeJS');
  const sc = core.classifyScript(redeem);
  t.ok(sc.type === 'multisig' && sc.m === 2 && sc.n === 3, 'DogeJS classifyScript reads the node-agreed redeem script as 2-of-3');

  const dest = await ctx.sink();
  const change = ctx.newKey();
  const fundP2sh = async () => {
    const f = await ctx.fund(address, doge(5), { redeemScript: redeem });
    return f.utxo;
  };
  const buildFor = (utxo) =>
    core.buildTransaction({ network: net, utxos: [utxo], outputs: [{ address: dest, value: doge(1) }], changeAddress: change.address });
  const prevoutOf = (utxo) => ({ txid: utxo.txid, vout: utxo.vout, scriptPubKey: toHex(prevScript), redeemScript: toHex(redeem), amount: koinuToDecimal(utxo.value) });
  const confirm = async (txid, label) => {
    await ctx.mine(1);
    const c = await rpc.call('getrawtransaction', [txid, true]);
    t.ok(c.confirmations >= 1, `${label}: confirmed`, `confirmations=${c.confirmations}`);
    return c;
  };
  const sendSigned = async (tx, utxo, label) => {
    const v = core.verifyTransaction(tx, [{ script: prevScript, value: utxo.value, redeemScript: redeem }]);
    t.ok(v.valid, `${label}: DogeJS verifyTransaction accepts the final transaction`, JSON.stringify(v.inputs));
    const hex = core.encodeTransactionHex(tx);
    const r = await ctx.trySend(hex);
    t.ok(r.ok, `${label}: node accepts the transaction`, r.error && r.error.message);
    if (r.ok) {
      t.eq(r.txid, core.getTxid(tx), `${label}: node txid equals DogeJS txid`);
      await confirm(r.txid, label);
    }
    return hex;
  };

  // Case 1: DogeJS signs with keys 1 and 3
  {
    const utxo = await fundP2sh();
    const built = buildFor(utxo);
    const signed = core.signInputs(built.tx, built.prevouts, [keys[0].wif, keys[2].wif]);
    t.eq(JSON.stringify(core.multisigSignatureCount(signed, 0, redeem, prevScript)), JSON.stringify({ have: 2, need: 2 }), '1: two signatures present, two needed');
    const hex = await sendSigned(signed, utxo, '1 (DogeJS keys 1+3)');
    await compareDecoded(t, ctx, hex, signed, '1');
  }

  // Cases 2-4 use the node's signrawtransaction (src/rpc/rawtransaction.cpp:597). Key 2 lives on the node side.
  await rpc.call('importprivkey', [keys[1].wif, '', false]);
  const nodeSign = async (hex, utxo, withKeys) => rpc.call('signrawtransaction', withKeys ? [hex, [prevoutOf(utxo)], withKeys] : [hex, [prevoutOf(utxo)]]);

  // Case 2: DogeJS signs first (key 1), node completes with key 2
  {
    const utxo = await fundP2sh();
    const built = buildFor(utxo);
    const partial = core.signP2shMultisigInput(built.tx, 0, keys[0].wif, redeem, prevScript);
    t.eq(JSON.stringify(core.multisigSignatureCount(partial, 0, redeem, prevScript)), JSON.stringify({ have: 1, need: 2 }), '2: DogeJS partial has 1 of 2 signatures');
    const res = await nodeSign(core.encodeTransactionHex(partial), utxo, [keys[1].wif]);
    t.eq(res.complete, true, `2: node signrawtransaction completes DogeJS's partial signature (errors: ${JSON.stringify(res.errors || [])})`);
    const done = core.decodeTransaction(res.hex);
    await sendSigned(done, utxo, '2 (DogeJS first, node second)');
  }

  // Case 3: node signs first (key 2), DogeJS adds key 3; DogeJS must parse Core's partial scriptSig format
  {
    const utxo = await fundP2sh();
    const built = buildFor(utxo);
    const res = await nodeSign(core.encodeTransactionHex(built.tx), utxo, [keys[1].wif]);
    t.eq(res.complete, false, '3: node alone cannot complete a 2-of-3 with one key');
    const partial = core.decodeTransaction(res.hex);
    let count;
    try {
      count = core.multisigSignatureCount(partial, 0, redeem, prevScript);
    } catch (e) {
      t.ok(false, "3: DogeJS reads Core's partially signed multisig scriptSig", `${e.code || ''} ${e.message}`);
    }
    t.eq(JSON.stringify(count), JSON.stringify({ have: 1, need: 2 }), "3: DogeJS counts Core's single signature");
    const done = core.signP2shMultisigInput(partial, 0, keys[2].wif, redeem, prevScript);
    t.eq(JSON.stringify(core.multisigSignatureCount(done, 0, redeem, prevScript)), JSON.stringify({ have: 2, need: 2 }), '3: after DogeJS adds key 3 there are 2 signatures');
    await sendSigned(done, utxo, '3 (node first, DogeJS second)');
  }

  // Case 4: two independent partials (DogeJS key 1, node key 2) merged in both orders, by DogeJS and by the node
  {
    const utxo = await fundP2sh();
    const built = buildFor(utxo);
    const unsignedHex = core.encodeTransactionHex(built.tx);
    const p1 = core.signP2shMultisigInput(built.tx, 0, keys[0].wif, redeem, prevScript);
    const nres = await nodeSign(unsignedHex, utxo, [keys[1].wif]);
    t.eq(nres.complete, false, '4: node partial (key 2) is incomplete');
    const p2 = core.decodeTransaction(nres.hex);
    const merged12 = core.combineMultisigInput(built.tx, 0, [p1.inputs[0].scriptSig, p2.inputs[0].scriptSig], redeem, prevScript);
    const merged21 = core.combineMultisigInput(built.tx, 0, [p2.inputs[0].scriptSig, p1.inputs[0].scriptSig], redeem, prevScript);
    const h12 = core.encodeTransactionHex(merged12);
    const h21 = core.encodeTransactionHex(merged21);
    t.eq(h12, h21, '4: DogeJS combineMultisigInput gives the same transaction in both orders');
    for (const [name, h] of [['1,2', h12], ['2,1', h21]]) {
      const v = core.verifyTransaction(core.decodeTransaction(h), [{ script: prevScript, value: utxo.value, redeemScript: redeem }]);
      t.ok(v.valid, `4: DogeJS-merged (${name}) verifies`, JSON.stringify(v.inputs));
    }
    // Node merge: signrawtransaction accepts several serialized variants concatenated in one hex string
    // (src/rpc/rawtransaction.cpp:667-672, the "txVariants" loop) and merges their signatures (CombineSignatures).
    const hp1 = core.encodeTransactionHex(p1);
    const hp2 = nres.hex;
    const nm12 = await rpc.call('signrawtransaction', [hp1 + hp2, [prevoutOf(utxo)], []]);
    const nm21 = await rpc.call('signrawtransaction', [hp2 + hp1, [prevoutOf(utxo)], []]);
    t.eq(nm12.complete, true, `4: node merges the two partials (1,2) into a complete signature (errors: ${JSON.stringify(nm12.errors || [])})`);
    t.eq(nm21.complete, true, `4: node merges the two partials (2,1) into a complete signature (errors: ${JSON.stringify(nm21.errors || [])})`);
    if (nm12.hex === h12) t.note('4: node merge (1,2) is byte-identical to the DogeJS merge');
    else t.note('4: node merge differs byte-wise from the DogeJS merge (both complete); comparing validity only');
    for (const [name, h] of [['node 1,2', nm12.hex], ['node 2,1', nm21.hex]]) {
      const v = core.verifyTransaction(core.decodeTransaction(h), [{ script: prevScript, value: utxo.value, redeemScript: redeem }]);
      t.ok(v.valid, `4: DogeJS verifies the ${name} merged transaction`, JSON.stringify(v.inputs));
    }
    await sendSigned(merged12, utxo, '4 (merged partials)');
  }

  // Case 5: node signs through its wallet (addmultisigaddress + imported key, no privkeys argument)
  {
    const wa = await rpc.call('addmultisigaddress', [2, pubs.map(toHex)]);
    t.eq(wa, address, '5: node addmultisigaddress returns the same P2SH address (src/wallet/rpcwallet.cpp:1076)');
    const utxo = await fundP2sh();
    const built = buildFor(utxo);
    const res = await nodeSign(core.encodeTransactionHex(built.tx), utxo, undefined);
    t.eq(res.complete, false, '5: wallet signing with one imported key leaves 2-of-3 incomplete');
    const viaKeys = await nodeSign(core.encodeTransactionHex(built.tx), utxo, [keys[1].wif]);
    t.eq(res.hex, viaKeys.hex, '5: wallet-mode and privkeys-mode node signatures are identical');
    // spend it to leave no dangling UTXO assumptions: finish with DogeJS
    const done = core.signP2shMultisigInput(core.decodeTransaction(res.hex), 0, keys[0].wif, redeem, prevScript);
    await sendSigned(done, utxo, '5 (node wallet first, DogeJS second)');
  }
}

// ---------------------------------------------------------------------------------------------------------------
async function checkG(t, ctx) {
  const { rpc, core } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(100));
  const std = await ctx.standardnessEnforced();
  const dest = await ctx.sink();
  const mk = async () => {
    const key = ctx.newKey();
    const { utxo } = await ctx.fund(key.address, doge(3));
    return { key, utxo };
  };
  const fee = (size) => core.feeForSize(size, core.RECOMMENDED_FEE_RATE) + 1000n;
  const dataSpend = (f, scripts) => {
    const pay = doge(1);
    const sizeGuess = 400;
    const change = f.utxo.value - pay - fee(sizeGuess);
    const tx = ctx.rawTx({
      utxos: [f.utxo],
      outputs: [{ value: pay, script: core.addressToScript(dest, net) }, ...scripts.map((s) => ({ value: 0n, script: s })), { value: change, script: core.addressToScript(dest, net) }],
    });
    return ctx.signAll(tx, [f.utxo], [f.key.wif]);
  };

  // Maximum standard size: 80 data bytes -> script of 83 bytes (src/script/standard.h:30 MAX_OP_RETURN_RELAY = 83)
  const data80 = Uint8Array.from({ length: 80 }, (_, i) => i);
  {
    const f = await mk();
    const built = core.buildTransaction({ network: net, utxos: [f.utxo], outputs: [{ address: dest, value: doge(1) }, { data: data80 }], changeAddress: dest });
    const signed = core.signInputs(built.tx, built.prevouts, [f.key.wif]);
    const script = built.tx.outputs.find((o) => o.script[0] === 0x6a).script;
    t.eq(script.length, 83, '80-byte payload: OP_RETURN script is 83 bytes');
    t.ok(core.isStandardTx(signed), 'DogeJS: transaction with an 80-byte OP_RETURN is standard');
    const hex = core.encodeTransactionHex(signed);
    const r = await ctx.trySend(hex);
    t.ok(r.ok, 'node accepts an OP_RETURN output of 80 data bytes (max standard)', r.error && r.error.message);
    if (r.ok) {
      await ctx.mine(1);
      const d = await ctx.decode(hex);
      const o = d.vout.find((v) => v.scriptPubKey.type === 'nulldata');
      t.ok(!!o, 'node decodes the output as nulldata');
      if (o) {
        t.eq(toKoinu(o.value), 0n, 'OP_RETURN output value is 0');
        t.eq(o.scriptPubKey.hex, toHex(script), 'OP_RETURN script bytes match DogeJS nullDataScript');
        t.eq(o.scriptPubKey.hex, toHex(core.nullDataScript(data80)), 'DogeJS nullDataScript(80 bytes) matches');
      }
    }
  }

  // One byte over: 81 data bytes -> 84-byte script. DogeJS refuses in the builder and flags it non-standard.
  {
    const f = await mk();
    const data81 = new Uint8Array(81).fill(7);
    let builderCode = null;
    try {
      core.buildTransaction({ network: net, utxos: [f.utxo], outputs: [{ address: dest, value: doge(1) }, { data: data81 }], changeAddress: dest });
    } catch (e) {
      builderCode = e.code || e.name;
    }
    t.ok(builderCode !== null, `DogeJS builder refuses an 81-byte OP_RETURN (${builderCode})`);
    const script84 = core.compileScript([core.OPS.OP_RETURN, data81]);
    t.eq(script84.length, 84, '81-byte payload: raw OP_RETURN script is 84 bytes');
    const s = dataSpend(f, [script84]);
    const verdict = core.checkStandardTx(s.tx);
    t.ok(!verdict.standard && verdict.reason === 'scriptpubkey', `DogeJS checkStandardTx flags it non-standard "scriptpubkey" (got ${JSON.stringify(verdict)})`);
    t.ok(!core.isStandardScriptPubKey(script84), 'DogeJS isStandardScriptPubKey is false for the 84-byte script');
    if (std === true) {
      const r = await ctx.trySend(s.hex);
      t.ok(!r.ok, 'node rejects an 81-byte OP_RETURN output', 'accepted');
      if (!r.ok) t.ok(/scriptpubkey/.test(r.error.rpcMessage), `node reason is scriptpubkey (got "${r.error.rpcMessage}"; src/policy/policy.cpp:51,100)`);
    } else {
      t.note('81-byte node rejection NOT tested: node does not enforce standardness (start with acceptnonstdtxn=0)');
    }
  }

  // Two OP_RETURN outputs: non-standard "multi-op-return" (policy.cpp:117)
  {
    const f = await mk();
    const s = dataSpend(f, [core.nullDataScript(new Uint8Array(4).fill(1)), core.nullDataScript(new Uint8Array(4).fill(2))]);
    const verdict = core.checkStandardTx(s.tx);
    t.ok(!verdict.standard && verdict.reason === 'multi-op-return', `DogeJS flags two OP_RETURN outputs as "multi-op-return" (got ${JSON.stringify(verdict)})`);
    if (std === true) {
      const r = await ctx.trySend(s.hex);
      t.ok(!r.ok && /multi-op-return/.test(r.error.rpcMessage), 'node rejects two OP_RETURN outputs', r.error ? r.error.rpcMessage : 'accepted');
    } else t.note('multi-OP_RETURN node rejection NOT tested: node does not enforce standardness');
  }
}

// ---------------------------------------------------------------------------------------------------------------
async function checkH(t, ctx) {
  const { rpc, core, backends } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(100));
  const { url, user, password } = ctx.opts.conn;
  const mkBackend = (pw = password) => new backends.CoreRpcBackend({ url, username: user, password: pw, timeoutMs: 20_000, name: 'regtest-node' });
  const be = mkBackend();

  const rejects = async (fn) => {
    try {
      await fn();
    } catch (e) {
      return e;
    }
    return null;
  };

  t.ok(!be.name.includes(password) && !be.name.includes(user) && !be.name.includes(url), 'backend name contains no credentials or URL');
  t.eq(JSON.stringify(be.capabilities), JSON.stringify({ getTipHeight: true, getAddressUtxos: false, getAddressTransactions: false, getTransaction: true, getRawTransaction: true, broadcastTransaction: true, getFeeEstimates: true, getNetwork: true, getUtxo: true }), 'capabilities as documented (backends 0.2 adds getNetwork and getUtxo)');

  // getTipHeight vs getblockcount (src/rpc/blockchain.cpp:196)
  t.eq(await be.getTipHeight(), await rpc.call('getblockcount'), 'getTipHeight equals getblockcount');
  const before = await be.getTipHeight();
  await ctx.mine(1);
  t.eq(await be.getTipHeight(), before + 1, 'getTipHeight increases by one after mining a block');

  // confirmed transaction
  const key = ctx.newKey();
  const { utxo, rawHex } = await ctx.fund(key.address, doge(4));
  const direct = await rpc.call('getrawtransaction', [utxo.txid, true]);
  const tx = await be.getTransaction(utxo.txid);
  t.ok(tx !== null, 'getTransaction finds a confirmed transaction');
  if (tx) {
    t.eq(tx.txid, utxo.txid, 'getTransaction txid');
    t.eq(tx.status.confirmed, true, 'status.confirmed');
    const hdr = await rpc.call('getblockheader', [direct.blockhash, true]);
    t.eq(tx.status.blockHash, direct.blockhash, 'status.blockHash equals getrawtransaction.blockhash');
    t.eq(tx.status.blockHeight, hdr.height, 'status.blockHeight equals getblockheader.height (src/rpc/blockchain.cpp:679)');
    t.eq(tx.status.blockTime, direct.blocktime, 'status.blockTime equals getrawtransaction.blocktime');
    t.eq(tx.outputs.length, direct.vout.length, 'output count');
    direct.vout.forEach((o, i) => {
      t.eq(tx.outputs[i].index, o.n, `output ${i} index`);
      t.eq(tx.outputs[i].valueKoinu, toKoinu(o.value), `output ${i} value is the exact koinu amount`);
      t.eq(tx.outputs[i].scriptPubKeyHex, o.scriptPubKey.hex, `output ${i} scriptPubKey`);
      const addrs = o.scriptPubKey.addresses || [];
      t.eq(tx.outputs[i].address, addrs.length === 1 ? addrs[0] : undefined, `output ${i} address (single address only)`);
    });
  }
  t.eq(await be.getRawTransaction(utxo.txid), rawHex, 'getRawTransaction equals node hex');
  const unknown = '11'.repeat(32);
  for (const [name, fn] of [['getTransaction', () => be.getTransaction(unknown)], ['getRawTransaction', () => be.getRawTransaction(unknown)]]) {
    let got;
    try {
      got = await fn();
    } catch (e) {
      got = `threw ${e.code || e.name}: ${e.message}`;
    }
    t.ok(got === null, `${name} of an unknown txid is null`, `${got}${/txindex/i.test(String(got)) ? ' (start the node with txindex=1)' : ''}`);
  }

  // unconfirmed transaction (mempool): confirmed=false
  const pendingId = await rpc.call('sendtoaddress', [await ctx.sink(), '1.00000000']);
  const pending = await be.getTransaction(pendingId);
  t.ok(pending !== null && pending.status.confirmed === false, 'a mempool transaction reports confirmed=false');
  t.eq(core.getTxid(core.decodeTransaction((await be.getRawTransaction(pendingId)) || '')), pendingId, 'getRawTransaction of a mempool tx hashes to its txid');
  await ctx.mine(1);

  // broadcastTransaction: success, repeat, already-confirmed, missing inputs, garbage
  const dest = await ctx.sink();
  const change = ctx.newKey();
  const built = core.buildTransaction({ network: net, utxos: [utxo], outputs: [{ address: dest, value: doge(1) }, { data: new TextEncoder().encode('dogejs regtest') }], changeAddress: change.address });
  const signed = core.signInputs(built.tx, built.prevouts, [key.wif]);
  const hex = core.encodeTransactionHex(signed);
  const txid = core.getTxid(signed);
  t.eq(await be.broadcastTransaction(hex), txid, 'broadcastTransaction returns the txid');
  const again = await rejects(() => be.broadcastTransaction(hex));
  if (again === null) t.note('re-broadcasting a mempool transaction returns the txid without error (src/rpc/rawtransaction.cpp:903: fHaveMempool skips AcceptToMemoryPool)');
  else t.note(`re-broadcast of a mempool transaction threw ${again.code} (rpcCode ${again.rpcCode})`);
  await ctx.mine(1);
  const dup = await rejects(() => be.broadcastTransaction(hex));
  t.ok(dup && backends.isBackendError(dup) && dup.code === 'REJECTED' && dup.rpcCode === -27, `already-confirmed broadcast -> REJECTED with rpcCode -27 (got ${dup && dup.code}/${dup && dup.rpcCode})`);
  // missing inputs
  const ghost = { txid: '22'.repeat(32), vout: 0, value: doge(1), script: key.script };
  const gtx = ctx.signAll(ctx.rawTx({ utxos: [ghost], outputs: [{ value: 50_000_000n, script: key.script }] }), [ghost], [key.wif]);
  const miss = await rejects(() => be.broadcastTransaction(gtx.hex));
  t.ok(miss && backends.isBackendError(miss) && miss.code === 'REJECTED' && miss.rpcCode === -25, `missing-inputs broadcast -> REJECTED with rpcCode -25 (got ${miss && miss.code}/${miss && miss.rpcCode}; src/rpc/rawtransaction.cpp:909-917)`);
  const junk = await rejects(() => be.broadcastTransaction('abcd'));
  t.ok(junk && backends.isBackendError(junk) && junk.code === 'REJECTED' && junk.rpcCode === -22, `undecodable broadcast -> REJECTED with rpcCode -22 (got ${junk && junk.code}/${junk && junk.rpcCode})`);
  t.ok((await rejects(() => be.broadcastTransaction('not hex'))) instanceof TypeError, 'non-hex broadcast input throws TypeError before any request');

  // The OP_RETURN output has no single address
  const conf = await be.getTransaction(txid);
  t.ok(conf !== null && conf.status.confirmed, 'the broadcast transaction is confirmed per getTransaction');
  if (conf) {
    const dataIdx = signed.outputs.findIndex((o) => o.script[0] === 0x6a);
    t.eq(conf.outputs[dataIdx].address, undefined, 'OP_RETURN output has no address');
    t.eq(conf.outputs[dataIdx].valueKoinu, 0n, 'OP_RETURN output value 0');
    signed.outputs.forEach((o, i) => t.eq(conf.outputs[i].valueKoinu, o.value, `broadcast tx output ${i} value matches what DogeJS built`));
  }

  // fee estimates (src/rpc/mining.cpp:887): compare with direct estimatesmartfee
  const targets = [1, 2, 6];
  const fe = await be.getFeeEstimates({ targets });
  for (const n of targets) {
    const d = await rpc.call('estimatesmartfee', [n]);
    const neg = d.feerate instanceof Object ? String(d.feerate.text).startsWith('-') : d.feerate < 0;
    if (neg) t.ok(!(n in fe.koinuPerKb), `target ${n}: no estimate on the node -> backend omits it`);
    else t.eq(fe.koinuPerKb[n], toKoinu(d.feerate), `target ${n}: backend koinu/kB equals node feerate`);
  }
  t.note(`fee estimate targets with data: ${Object.keys(fe.koinuPerKb).join(',') || 'none (normal on a fresh regtest chain)'}`);

  // UNSUPPORTED methods
  for (const [name, fn] of [['getAddressUtxos', () => be.getAddressUtxos(dest)], ['getAddressTransactions', () => be.getAddressTransactions(dest)]]) {
    const e = await rejects(fn);
    t.ok(e && backends.isBackendError(e) && e.code === 'UNSUPPORTED', `${name} fails with BackendError UNSUPPORTED (got ${e && e.code})`);
  }

  // call / callExact
  t.eq(await be.call('getblockcount'), await rpc.call('getblockcount'), 'call("getblockcount") equals direct RPC');
  const exact = await be.callExact('getbalance');
  const directBal = await rpc.call('getbalance');
  t.eq(String(exact.text), directBal.text, 'callExact keeps the balance as exact decimal text');
  t.note(`wallet balance is ${directBal.text} DOGE (the exactness of amounts above 2^53 koinu, about 9.0e7 DOGE, is only exercised on a long-running chain)`);
  const nf = await rejects(() => be.call('nosuchmethodxyz'));
  t.ok(nf && backends.isBackendError(nf) && nf.rpcCode === -32601, `unknown method -> BackendError with rpcCode -32601 (got ${nf && nf.rpcCode}; src/rpc/protocol.h:37)`);

  // wrong password -> HTTP 401 (src/httprpc.cpp:179,193)
  const bad = await rejects(() => mkBackend(password + 'x').getTipHeight());
  t.ok(bad && backends.isBackendError(bad) && bad.status === 401, `wrong RPC password -> BackendError HTTP 401 (got ${bad && bad.code}/${bad && bad.status})`);
  if (bad) t.ok(!String(bad.message).includes(password), 'the error message does not contain the password');
}

// ---------------------------------------------------------------------------------------------------------------
async function checkI(t, ctx) {
  const { rpc, core } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(100));
  const dest = await ctx.sink();
  const change = ctx.newKey();
  const prevtx = (u) => ({ txid: u.txid, vout: u.vout, scriptPubKey: toHex(u.script), amount: koinuToDecimal(u.value) });
  let same = 0;
  let diff = 0;

  // signature comparison across hash types, one and two inputs, compressed and uncompressed keys
  const names = { [core.SIGHASH_ALL]: 'ALL', [core.SIGHASH_NONE]: 'NONE', [core.SIGHASH_SINGLE]: 'SINGLE', [core.SIGHASH_ALL | core.SIGHASH_ANYONECANPAY]: 'ALL|ANYONECANPAY', [core.SIGHASH_NONE | core.SIGHASH_ANYONECANPAY]: 'NONE|ANYONECANPAY', [core.SIGHASH_SINGLE | core.SIGHASH_ANYONECANPAY]: 'SINGLE|ANYONECANPAY' };
  const kc = ctx.newKey(true);
  const ku = ctx.newKey(false);
  const f1 = await ctx.fund(kc.address, doge(3));
  const f2 = await ctx.fund(ku.address, doge(3));
  const utxos = [{ ...f1.utxo, compressed: true }, { ...f2.utxo, compressed: false }];
  const built = core.buildTransaction({ network: net, utxos, outputs: [{ address: dest, value: doge(2) }], changeAddress: change.address, coinSelection: 'all' });
  t.eq(built.tx.inputs.length, 2, 'two-input transaction (one compressed, one uncompressed key)');
  const unsignedHex = core.encodeTransactionHex(built.tx);
  const ordered = built.prevouts; // input order as built
  const keyFor = (u) => (bytesEqual(u.script, kc.script) ? kc : ku);
  for (const [ht, name] of Object.entries(names)) {
    const hashType = Number(ht);
    const mine = core.signInputs(built.tx, ordered, ordered.map((u) => keyFor(u).wif), { hashType });
    const res = await rpc.call('signrawtransaction', [unsignedHex, ordered.map(prevtx), ordered.map((u) => keyFor(u).wif), name]);
    t.eq(res.complete, true, `${name}: node signs both inputs (errors: ${JSON.stringify(res.errors || [])})`);
    const nodeTx = core.decodeTransaction(res.hex);
    const ver = core.verifyTransaction(nodeTx, ordered);
    t.ok(ver.valid, `${name}: DogeJS verifyTransaction accepts the NODE's signatures`, JSON.stringify(ver.inputs));
    const identical = res.hex === core.encodeTransactionHex(mine);
    if (identical) same++;
    else diff++;
    if (!identical) t.warn(`${name}: DogeJS and node produced different (both valid) signed bytes`);
  }
  if (diff === 0) t.note(`all ${same} DogeJS/node signed transactions are byte-identical. Expected: Core signs with RFC 6979 and no extra entropy (src/key.cpp:169-182, extra_entropy only when test_case != 0) and secp256k1 produces low-S; DogeJS (noble) does the same.`);
  else t.warn(`${diff} of ${same + diff} signed variants differed byte-wise. Both were valid, but the source predicted identical RFC 6979 signatures.`);

  // acceptance: broadcast one node-signed and one DogeJS-signed spend (separate UTXOs)
  for (const who of ['node', 'dogejs']) {
    const k = ctx.newKey();
    const f = await ctx.fund(k.address, doge(3));
    const b = core.buildTransaction({ network: net, utxos: [f.utxo], outputs: [{ address: dest, value: doge(1) }], changeAddress: change.address });
    let hex;
    if (who === 'node') {
      const r = await rpc.call('signrawtransaction', [core.encodeTransactionHex(b.tx), b.prevouts.map(prevtx), [k.wif]]);
      t.eq(r.complete, true, 'acceptance: node signs the transaction');
      hex = r.hex;
    } else {
      hex = core.encodeTransactionHex(core.signInputs(b.tx, b.prevouts, [k.wif]));
    }
    const r = await ctx.trySend(hex);
    t.ok(r.ok, `acceptance: node accepts the ${who}-signed spend`, r.error && r.error.message);
    await ctx.mine(1);
  }
}

// ---------------------------------------------------------------------------------------------------------------
export const CHECKS = [
  { id: 'a', num: 1, name: 'connectivity-and-chain', title: 'Connectivity, regtest chain, mature funds', fn: checkA },
  { id: 'b', num: 2, name: 'keys-and-addresses', title: 'Keys and addresses agree with the node', fn: checkB },
  { id: 'c', num: 3, name: 'message-signing', title: 'Message signing in both directions', fn: checkC },
  { id: 'd', num: 4, name: 'p2pkh-spend', title: 'P2PKH spend: build, sign, broadcast, confirm', fn: checkD },
  { id: 'e', num: 5, name: 'fee-and-dust-policy', title: 'Fee, dust and standardness policy', fn: checkE },
  { id: 'f', num: 6, name: 'p2sh-multisig', title: '2-of-3 P2SH multisig, including mixed DogeJS/node signing', fn: checkF },
  { id: 'g', num: 7, name: 'op-return', title: 'OP_RETURN at and over the standard size', fn: checkG },
  { id: 'h', num: 8, name: 'core-rpc-backend', title: 'CoreRpcBackend methods vs direct RPC', fn: checkH },
  { id: 'i', num: 9, name: 'cross-signing', title: 'Node vs DogeJS signatures on the same spend', fn: checkI },
  // added for core 0.3, backends 0.2, cli 0.2 and node 0.1 (checks-*.mjs)
  { id: 'j', num: 10, name: 'subtract-fee-and-sweep', title: 'Builder subtractFeeFrom and sweep: on-chain amounts and fee equal the builder report', fn: checkJ },
  { id: 'k', num: 11, name: 'check-transaction-fee', title: 'checkTransactionFee agrees with the node', fn: checkK },
  { id: 'l', num: 12, name: 'multisig-inspection', title: 'inspectMultisigInput on partial and full multisig signatures made by the node', fn: checkL },
  { id: 'm', num: 13, name: 'file-formats-v2', title: 'dogejs-tx and dogejs-multisig v2 files against the node', fn: checkM },
  { id: 'n', num: 14, name: 'backend-network-utxo-inputs', title: 'CoreRpcBackend 0.2: getNetwork, assertNetwork, getUtxo, transaction inputs', fn: checkN },
  { id: 'o', num: 15, name: 'watch-and-reorg', title: 'watchTransaction through confirmation and a reorg (invalidateblock)', fn: checkO },
  { id: 'p', num: 16, name: 'genesis-hashes', title: 'Genesis hash: node, core and backends agree', fn: checkP },
  { id: 'q', num: 17, name: 'cli-end-to-end', title: 'The built command-line tool against the node', fn: checkQ },
  { id: 'r', num: 18, name: 'light-node-p2p', title: 'Light node: P2P header sync and gettxoutproof verification', fn: checkR },
];
