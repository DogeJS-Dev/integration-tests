// Checks j-m: what core 0.3 added around transactions (builder modes, fee check, multisig inspection, file formats).
// Each check is independent. Every RPC used is in docs/RPC-REFERENCE.md.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RpcError } from './rpc.mjs';
import { KOINU, describePushes, fromHex, koinuToDecimal, listPushes, short, toHex, toKoinu } from './util.mjs';

const doge = (n) => BigInt(n) * KOINU;
const codeOf = (e) => (e && e.code) || (e && e.name) || 'unknown error';

/** Assertion whose failure detail needs an await (the multisig diagnostics ask the node): built only when it fails. */
async function okx(t, cond, label, diagFn) {
  return t.ok(cond, label, cond ? undefined : await diagFn());
}

/** Runs fn and returns the thrown error (or null). */
async function thrown(fn) {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  return null;
}

/** Prevouts for core.checkTransactionFee, as the NODE reports them (getrawtransaction verbose + gettxout before spend). */
async function nodePrevouts(t, ctx, tx, label) {
  const out = [];
  for (const inp of tx.inputs) {
    const prev = await ctx.txVerbose(inp.txid);
    const vo = prev.vout[inp.vout];
    const live = await ctx.rpc.call('gettxout', [inp.txid, inp.vout]);
    if (live !== null) t.eq(toKoinu(live.value), toKoinu(vo.value), `${label}: gettxout value equals getrawtransaction value for ${short(inp.txid, 6)}:${inp.vout}`);
    out.push({ value: toKoinu(vo.value), script: fromHex(vo.scriptPubKey.hex), prevTxHex: prev.hex });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// j / 10: builder subtractFeeFrom and sweep, broadcast and confirmed on chain
export async function checkJ(t, ctx) {
  const { rpc, core } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(300));
  const sendMine = async (signed, label) => {
    const hex = core.encodeTransactionHex(signed);
    const r = await ctx.trySend(hex);
    t.ok(r.ok, `${label}: node accepts the transaction`, r.error && r.error.message);
    if (!r.ok) return null;
    t.eq(r.txid, core.getTxid(signed), `${label}: node txid equals DogeJS txid`);
    await ctx.mine(1);
    const conf = await ctx.txVerbose(r.txid);
    t.ok(conf.confirmations >= 1, `${label}: confirmed`, `confirmations=${conf.confirmations}`);
    t.eq(conf.hex, hex, `${label}: node stored exactly the bytes DogeJS produced`);
    return { conf, hex, txid: r.txid };
  };
  const onChainEqualsBuilt = async (conf, built, inTotal, label) => {
    t.eq(conf.vout.length, built.tx.outputs.length, `${label}: output count equals the builder's`);
    built.tx.outputs.forEach((o, i) => t.eq(toKoinu(conf.vout[i].value), o.value, `${label}: on-chain vout[${i}] equals the builder's output ${i}`));
    const outTotal = conf.vout.reduce((s, o) => s + toKoinu(o.value), 0n);
    t.eq(inTotal - outTotal, built.fee, `${label}: fee on chain (inputs - outputs) equals the fee the builder reported`);
    t.eq(built.fee, built.expectedFee, `${label}: builder fee equals its expectedFee (nothing discarded in this mode)`);
    t.eq(built.discardedChange, 0n, `${label}: discardedChange is 0`);
    t.eq(outTotal, built.outputTotal, `${label}: output total equals the builder's outputTotal`);
  };

  // --- 1. subtractFeeFrom [0, 1] with change: recipients pay the fee, split equally, remainder on the lowest index
  {
    const label = 'subtract-fee 2 outputs + change';
    const key = ctx.newKey();
    const change = ctx.newKey();
    const d1 = ctx.newKey();
    const d2 = ctx.newKey();
    const { utxo } = await ctx.fundWithPrev(key.address, doge(60));
    const typed = [doge(10), doge(7) + 1n];
    const built = core.buildTransaction({
      network: net,
      utxos: [utxo],
      outputs: [{ address: d1.address, value: typed[0] }, { address: d2.address, value: typed[1] }],
      changeAddress: change.address,
      subtractFeeFrom: [0, 1],
      requirePrevTx: true,
    });
    t.eq(built.mode, 'subtract-fee', `${label}: mode`);
    t.eq(JSON.stringify(built.feeFromOutputs), '[0,1]', `${label}: feeFromOutputs`);
    t.eq(built.changeTopUp, 0n, `${label}: no change top-up with a big input`);
    const base = built.fee / 2n;
    const rem = built.fee % 2n;
    const shares = [base + rem, base]; // the lowest index also pays fee % n (core builder doc, Core wallet.cpp:2494-2534)
    const signed = core.signInputs(built.tx, built.prevouts, [key.wif]);
    t.ok(core.verifyTransaction(signed, built.prevouts).valid, `${label}: DogeJS verifies its signature`);
    const sent = await sendMine(signed, label);
    if (sent) {
      await onChainEqualsBuilt(sent.conf, built, utxo.value, label);
      typed.forEach((v, i) => t.eq(v - toKoinu(sent.conf.vout[i].value), shares[i], `${label}: output ${i} paid exactly its share ${shares[i]} koinu of the fee (typed ${v}, on chain ${sent.conf.vout[i].value})`));
      t.ok(built.changeIndex >= 0 && toKoinu(sent.conf.vout[built.changeIndex].value) === utxo.value - typed[0] - typed[1], `${label}: change is inputs minus the typed amounts`);
      t.eq(await rpc.call('gettxout', [utxo.txid, utxo.vout]), null, `${label}: input is spent`);
    }
  }

  // --- 1b. subtractFeeFrom [0] spending the whole input: no change output at all
  {
    const label = 'subtract-fee exact spend';
    const key = ctx.newKey();
    const d1 = ctx.newKey();
    const { utxo } = await ctx.fundWithPrev(key.address, doge(5));
    const built = core.buildTransaction({ network: net, utxos: [utxo], outputs: [{ address: d1.address, value: doge(5) }], changeAddress: ctx.newKey().address, subtractFeeFrom: [0], requirePrevTx: true });
    t.eq(built.changeIndex, -1, `${label}: no change output`);
    t.eq(built.tx.outputs[0].value, doge(5) - built.fee, `${label}: the only output is the input minus the fee`);
    const sent = await sendMine(core.signInputs(built.tx, built.prevouts, [key.wif]), label);
    if (sent) await onChainEqualsBuilt(sent.conf, built, utxo.value, label);
  }

  // --- 2. sweep: two keys, four UTXOs, one output that pays the fee
  {
    const label = 'sweep 2 keys / 4 UTXOs';
    const ka = ctx.newKey();
    const kb = ctx.newKey(false);
    const utxos = [];
    for (const v of [doge(3), doge(4), doge(5)]) utxos.push((await ctx.fundWithPrev(ka.address, v)).utxo);
    utxos.push({ ...(await ctx.fundWithPrev(kb.address, doge(6))).utxo, compressed: false });
    const to = ctx.newKey();
    const built = core.buildSweep({ network: net, utxos, to: to.address, requirePrevTx: true });
    t.eq(built.mode, 'sweep', `${label}: mode`);
    t.eq(built.tx.inputs.length, 4, `${label}: every UTXO is spent`);
    t.eq(built.tx.outputs.length, 1, `${label}: exactly one output (no change)`);
    t.eq(JSON.stringify(built.feeFromOutputs), '[0]', `${label}: the destination output pays the fee`);
    const total = utxos.reduce((s, u) => s + u.value, 0n);
    t.eq(built.tx.outputs[0].value, total - built.fee, `${label}: output equals the sum of the inputs minus the fee`);
    const signed = core.signInputs(built.tx, built.prevouts, [ka.wif, kb.wif]);
    const sent = await sendMine(signed, label);
    if (sent) {
      await onChainEqualsBuilt(sent.conf, built, total, label);
      t.eq(toKoinu(sent.conf.vout[0].value), total - built.fee, `${label}: destination received everything minus the fee`);
      for (const u of utxos) t.eq(await rpc.call('gettxout', [u.txid, u.vout]), null, `${label}: source ${short(u.txid, 6)}:${u.vout} is spent`);
      const dest = await rpc.call('gettxout', [sent.txid, 0]);
      t.ok(dest !== null && toKoinu(dest.value) === total - built.fee, `${label}: destination output is unspent with the full amount`);
    }
  }

  // --- 3. sweep with an OP_RETURN output, at the minimum relay fee rate
  {
    const label = 'sweep + data at the relay minimum rate';
    const k = ctx.newKey();
    const utxos = [(await ctx.fundWithPrev(k.address, doge(8))).utxo, (await ctx.fundWithPrev(k.address, doge(9))).utxo];
    const built = core.buildSweep({ network: net, utxos, to: ctx.newKey().address, data: new TextEncoder().encode('dogejs sweep'), feeRate: core.MIN_RELAY_FEE_RATE, requirePrevTx: true });
    t.eq(built.tx.outputs.length, 2, `${label}: destination plus OP_RETURN`);
    const signed = core.signInputs(built.tx, built.prevouts, [k.wif]);
    t.ok(built.fee >= core.minRelayFee(core.getTransactionSize(signed), built.tx.outputs), `${label}: fee is at least DogeJS minRelayFee`);
    const sent = await sendMine(signed, label);
    if (sent) {
      await onChainEqualsBuilt(sent.conf, built, doge(17), label);
      t.eq(sent.conf.vout[1].scriptPubKey.type, 'nulldata', `${label}: second output is nulldata on the node`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// k / 11: checkTransactionFee agrees with the node
export async function checkK(t, ctx) {
  const { rpc, core } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(700));
  const sinkAddr = await ctx.sink();
  const sink = core.addressToScript(sinkAddr, net);
  const feeOpts = (extra = {}) => ({ requirePrevTx: true, ...extra });

  // --- 1. a builder transaction: unsigned (estimate) and signed (actual size)
  {
    const label = 'builder tx with change';
    const key = ctx.newKey();
    const { utxo } = await ctx.fundWithPrev(key.address, doge(20));
    const built = core.buildTransaction({ network: net, utxos: [utxo], outputs: [{ address: sinkAddr, value: doge(5) }], changeAddress: ctx.newKey().address, requirePrevTx: true });
    const pre = await nodePrevouts(t, ctx, built.tx, label);
    const unsignedCheck = core.checkTransactionFee(built.tx, pre, feeOpts({ hasChange: true }));
    t.ok(unsignedCheck.ok, `${label}: unsigned transaction passes checkTransactionFee`, () => JSON.stringify(unsignedCheck.failures));
    t.eq(unsignedCheck.sizeIsEstimate, true, `${label}: unsigned size is an estimate`);
    t.eq(unsignedCheck.size, built.estimatedSize, `${label}: estimated size equals the builder's estimatedSize`);
    t.eq(unsignedCheck.expectedFee, built.expectedFee, `${label}: expectedFee equals the builder's expectedFee`);
    const signed = core.signInputs(built.tx, built.prevouts, [key.wif]);
    const hex = core.encodeTransactionHex(signed);
    const money = await ctx.nodeMoney(hex);
    const res = core.checkTransactionFee(signed, pre, feeOpts({ hasChange: true }));
    t.ok(res.ok, `${label}: signed transaction passes checkTransactionFee`, () => JSON.stringify(res.failures));
    t.eq(res.sizeIsEstimate, false, `${label}: signed size is the real size`);
    t.eq(res.fee, money.fee, `${label}: reported fee equals inputs minus outputs as the node sees them`);
    t.eq(res.inputTotal, money.inTotal, `${label}: input total equals the node's`);
    t.eq(res.outputTotal, money.outTotal, `${label}: output total equals the node's`);
    t.eq(res.size, money.size, `${label}: size equals the node's decoded size`);
    t.eq(JSON.stringify(res.completeInputs), '[0]', `${label}: input 0 is complete`);
    const r = await ctx.trySend(hex);
    t.ok(r.ok, `${label}: a transaction checkTransactionFee passes is accepted by the node`, r.error && r.error.message);
    await ctx.mine(1);
    const after = await ctx.nodeMoney(hex);
    t.eq(after.fee, res.fee, `${label}: fee is unchanged after confirmation (getrawtransaction verbose)`);
  }

  // --- 2. relay boundary: one koinu below the minimum is refused by both, exactly the minimum is accepted by both
  {
    const outsFor = [{ value: doge(1), script: sink }, { value: doge(1), script: sink }];
    for (const delta of [-1n, 0n]) {
      const label = `relay boundary ${delta === 0n ? 'at the minimum' : 'one koinu below'}`;
      const key = ctx.newKey();
      const { utxo } = await ctx.fundWithPrev(key.address, doge(3));
      const s = ctx.exactFeeSpend({ utxo, key, payScript: sink, pay: doge(1), changeScript: sink, feeOf: (size) => core.minRelayFee(size, outsFor) + delta });
      const pre = await nodePrevouts(t, ctx, s.tx, label);
      const res = core.checkTransactionFee(s.tx, pre, feeOpts({ hasChange: true }));
      const r = await ctx.trySend(s.hex);
      if (delta < 0n) {
        t.ok(!res.ok && res.failures.some((f) => f.guard === 'relay'), `${label}: checkTransactionFee reports the relay guard`, () => JSON.stringify(res.failures));
        t.ok(!r.ok, `${label}: the node rejects it`, 'the node accepted a fee below the minimum (priority exemption? see check e)');
        if (!r.ok) t.note(`${label}: node says ${r.error.rpcMessage}`);
      } else {
        t.ok(res.ok, `${label}: checkTransactionFee passes`, () => JSON.stringify(res.failures));
        t.ok(r.ok, `${label}: the node accepts it`, r.error && r.error.message);
        if (r.ok) await ctx.mine(1);
      }
    }
  }

  // --- 3. the fee guards: far above the size needs (relative), above 100 DOGE (absolute), outputs above inputs (funds)
  {
    const label = 'relative guard (fee 5 DOGE on a small transaction)';
    const key = ctx.newKey();
    const { utxo } = await ctx.fundWithPrev(key.address, doge(30));
    const tx = ctx.rawTx({ utxos: [utxo], outputs: [{ value: doge(1), script: sink }, { value: doge(24), script: sink }] });
    const signed = ctx.signAll(tx, [utxo], [key.wif]);
    const pre = await nodePrevouts(t, ctx, signed.tx, label);
    const res = core.checkTransactionFee(signed.tx, pre, feeOpts({ hasChange: true }));
    t.eq(res.fee, doge(5), `${label}: fee is 5 DOGE`);
    t.ok(res.failures.some((f) => f.guard === 'relative'), `${label}: relative guard fires`, () => JSON.stringify(res.failures));
    const r = await ctx.trySend(signed.hex);
    t.note(`${label}: the node ${r.ok ? 'ACCEPTS it (expected: the relative guard is DogeJS policy, Core only has -maxtxfee)' : `rejects it: ${r.error.rpcMessage}`}`);
    if (r.ok) await ctx.mine(1);
  }
  {
    const label = 'absolute guard (fee above 100 DOGE)';
    const key = ctx.newKey();
    const { utxo } = await ctx.fundWithPrev(key.address, doge(300));
    const tx = ctx.rawTx({ utxos: [utxo], outputs: [{ value: doge(150), script: sink }] }); // fee 150 DOGE
    const signed = ctx.signAll(tx, [utxo], [key.wif]);
    const pre = await nodePrevouts(t, ctx, signed.tx, label);
    const res = core.checkTransactionFee(signed.tx, pre, feeOpts());
    t.ok(res.failures.some((f) => f.guard === 'absolute'), `${label}: absolute guard fires`, () => JSON.stringify(res.failures));
    const r = await ctx.trySend(signed.hex);
    t.ok(!r.ok, `${label}: the node also refuses (absurdly high fee, src/validation.cpp:818-821)`, 'the node accepted a 150 DOGE fee');
    if (!r.ok) t.note(`${label}: node says ${r.error.rpcMessage}`);
  }
  {
    const label = 'funds guard (outputs above inputs)';
    const key = ctx.newKey();
    const { utxo } = await ctx.fundWithPrev(key.address, doge(5));
    const tx = ctx.rawTx({ utxos: [utxo], outputs: [{ value: doge(6), script: sink }] });
    const signed = ctx.signAll(tx, [utxo], [key.wif]);
    const pre = await nodePrevouts(t, ctx, signed.tx, label);
    const res = core.checkTransactionFee(signed.tx, pre, feeOpts());
    t.ok(res.failures.some((f) => f.guard === 'funds') && res.fee < 0n, `${label}: funds guard fires and the fee is negative`, () => JSON.stringify({ fee: String(res.fee), failures: res.failures }));
    const r = await ctx.trySend(signed.hex);
    t.ok(!r.ok, `${label}: the node rejects it (bad-txns-in-belowout)`, 'the node accepted outputs above inputs');
    if (!r.ok) t.note(`${label}: node says ${r.error.rpcMessage}`);
  }

  // --- 4. prevTx authentication with real node bytes
  {
    const label = 'prevTx authentication';
    const key = ctx.newKey();
    const { utxo } = await ctx.fundWithPrev(key.address, doge(5));
    const other = await ctx.fundWithPrev(key.address, doge(6));
    const tx = ctx.rawTx({ utxos: [utxo], outputs: [{ value: doge(4), script: sink }] });
    const good = { value: utxo.value, script: utxo.script, prevTxHex: utxo.prevTxHex };
    const good1 = await thrown(() => core.checkTransactionFee(tx, [good], feeOpts()));
    t.ok(good1 === null, `${label}: the node's own previous transaction authenticates (no error thrown)`, () => `threw ${good1 && codeOf(good1)}: ${good1 && good1.message}`);
    const e1 = await thrown(() => core.checkTransactionFee(tx, [{ ...good, prevTxHex: other.rawHex }], feeOpts()));
    t.ok(e1 && e1.code === 'UTXO_MISMATCH', `${label}: another transaction's bytes throw UTXO_MISMATCH (got ${e1 && codeOf(e1)})`);
    const e2 = await thrown(() => core.checkTransactionFee(tx, [{ ...good, value: utxo.value + 1n }], feeOpts()));
    t.ok(e2 && e2.code === 'UTXO_MISMATCH', `${label}: a changed value throws UTXO_MISMATCH (got ${e2 && codeOf(e2)})`);
    const e3 = await thrown(() => core.checkTransactionFee(tx, [{ value: utxo.value, script: utxo.script }], feeOpts()));
    t.ok(e3 && e3.code === 'UTXO_UNVERIFIED', `${label}: requirePrevTx without prevTxHex throws UTXO_UNVERIFIED (got ${e3 && codeOf(e3)})`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// l / 12: inspectMultisigInput against partially and fully signed transactions made by the NODE
/** Everything a person needs to find out why the DogeJS reading of a multisig input and the node's disagree. */
export async function explainMultisig(ctx, hex, redeem, prevScript, extra = '') {
  const core = ctx.core;
  const lines = [extra];
  try {
    const tx = core.decodeTransaction(hex);
    const ss = tx.inputs[0].scriptSig;
    lines.push(`scriptSig (${ss.length} bytes): ${describePushes(ss)}`);
    lines.push(`scriptSig hex: ${toHex(ss)}`);
    lines.push(`redeemScript (${redeem.length} bytes): ${toHex(redeem)}`);
    try {
      const dec = await ctx.decode(hex);
      lines.push(`node scriptSig asm: ${short(String(dec.vin[0].scriptSig.asm), 70)}`);
    } catch (e) {
      lines.push(`node decode failed: ${e.message}`);
    }
    const cls = core.classifyScript(redeem);
    lines.push(`redeemScript read by DogeJS as ${cls.type} ${cls.m}-of-${cls.n}`);
    try {
      const st = core.inspectMultisigInput(tx, 0, redeem, prevScript);
      lines.push(`inspectMultisigInput: signed keys [${st.signed.map((s) => `${s.keyIndex}(hashType ${s.hashType})`).join(', ')}], missing [${st.missing.map((m) => m.keyIndex).join(', ')}], invalid ${st.invalid.length}, complete ${st.complete}`);
    } catch (e) {
      lines.push(`inspectMultisigInput THREW ${codeOf(e)}: ${e.message}`);
    }
    try {
      lines.push(`verifyInput: ${JSON.stringify(core.verifyInput(tx, 0, prevScript))}`);
    } catch (e) {
      lines.push(`verifyInput threw ${codeOf(e)}: ${e.message}`);
    }
    // which signature verifies against which key (one CHECKSIG each): shows an order or key-set problem at a glance
    const pushes = ss.length ? listPushes(ss) : null;
    if (pushes) {
      const cls2 = core.classifyScript(redeem);
      const sigs = pushes.filter((p) => p.len >= 70 && p.len <= 73);
      sigs.forEach((p, si) => {
        const matches = cls2.pubkeys.map((pk, ki) => (core.verifyInputSignature(tx, 0, redeem, fromHex(p.hex), pk) ? ki : null)).filter((x) => x !== null);
        lines.push(`signature #${si} (${p.len} bytes) verifies against key index: ${matches.length ? matches.join(',') : 'none'}`);
      });
    }
  } catch (e) {
    lines.push(`cannot decode the transaction: ${e.message}`);
  }
  return lines.filter(Boolean).join('\n          ');
}

export async function checkL(t, ctx) {
  const { rpc, core } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(200));
  const dest = await ctx.sink();
  const change = ctx.newKey();

  for (const reversed of [false, true]) {
    const tag = reversed ? 'keys reversed in the redeem script' : 'keys in creation order';
    const created = [ctx.newKey(), ctx.newKey(), ctx.newKey()];
    const pos = reversed ? [created[2], created[1], created[0]] : created; // pos[i] is the key at redeem-script position i
    const redeem = core.multisigScript(2, pos.map((k) => k.pub));
    const address = core.p2shAddressFromScript(redeem, net);
    const prevScript = core.p2shScriptForRedeemScript(redeem);
    const cm = await rpc.call('createmultisig', [2, pos.map((k) => toHex(k.pub))]);
    t.eq(cm.redeemScript, toHex(redeem), `[${tag}] node createmultisig redeemScript equals DogeJS`);
    t.eq(cm.address, address, `[${tag}] node createmultisig address equals DogeJS`);

    const make = async () => {
      const { utxo } = await ctx.fund(address, doge(5), { redeemScript: redeem });
      const built = core.buildTransaction({ network: net, utxos: [utxo], outputs: [{ address: dest, value: doge(1) }], changeAddress: change.address });
      const prev = { txid: utxo.txid, vout: utxo.vout, scriptPubKey: toHex(prevScript), redeemScript: toHex(redeem), amount: koinuToDecimal(utxo.value) };
      return { utxo, built, prev, unsignedHex: core.encodeTransactionHex(built.tx) };
    };
    const nodeSign = (hex, prev, wifs) => rpc.call('signrawtransaction', [hex, [prev], wifs]);
    const inspect = async (hex, prev, label, why) => {
      try {
        return core.inspectMultisigInput(core.decodeTransaction(hex), 0, redeem, prevScript);
      } catch (e) {
        t.ok(false, `[${tag}] ${label}: DogeJS can read the scriptSig the node produced`, await explainMultisig(ctx, hex, redeem, prevScript, `inspectMultisigInput threw ${codeOf(e)}: ${e.message}`));
        return null;
      }
    };

    const c = await make();
    // 0) the unsigned transaction: nothing signed, three keys missing
    {
      const st = core.inspectMultisigInput(c.built.tx, 0, redeem, prevScript);
      t.ok(st.signed.length === 0 && st.missing.length === 3 && !st.complete && st.m === 2 && st.n === 3, `[${tag}] unsigned input: 0 signed, 3 missing, not complete`, () => JSON.stringify({ signed: st.signed.length, missing: st.missing.length, complete: st.complete }));
    }
    // 1) one signature from the node, for each key position
    const partial = [];
    for (let i = 0; i < 3; i++) {
      const res = await nodeSign(c.unsignedHex, c.prev, [pos[i].wif]);
      partial[i] = res.hex;
      t.eq(res.complete, false, `[${tag}] node with only key ${i}: complete is false`);
      const st = await inspect(res.hex, c.prev, `node partial, key ${i}`);
      if (!st) continue;
      const diag = () => explainMultisig(ctx, res.hex, redeem, prevScript, `node partial signed with the key at redeem position ${i}`);
      await okx(t, st.signed.length === 1 && st.signed[0].keyIndex === i, `[${tag}] node partial (key ${i}): DogeJS sees exactly key ${i} signed`, diag);
      await okx(t, st.signed.length === 1 && toHex(st.signed[0].publicKey) === toHex(pos[i].pub) && st.signed[0].hashType === 1, `[${tag}] node partial (key ${i}): public key and SIGHASH_ALL match`, diag);
      t.eq(JSON.stringify(st.missing.map((m) => m.keyIndex)), JSON.stringify([0, 1, 2].filter((k) => k !== i)), `[${tag}] node partial (key ${i}): the other two keys are missing`);
      await okx(t, st.invalid.length === 0 && st.complete === false && st.m === 2 && st.n === 3, `[${tag}] node partial (key ${i}): no invalid signatures, not complete`, diag);
      if (st.signed.length === 1) await okx(t, core.verifyInputSignature(core.decodeTransaction(res.hex), 0, redeem, st.signed[0].signature, pos[i].pub), `[${tag}] node partial (key ${i}): verifyInputSignature accepts the node's signature`, diag);
      t.eq(JSON.stringify(core.multisigSignatureCount(core.decodeTransaction(res.hex), 0, redeem, prevScript)), JSON.stringify({ have: 1, need: 2 }), `[${tag}] node partial (key ${i}): multisigSignatureCount says 1 of 2`);
    }
    // 2) the second signature added by the node in both orders: the signature order inside the scriptSig must not depend on it
    const full = {};
    for (const [a, b] of [[0, 1], [1, 0], [0, 2], [2, 0], [1, 2], [2, 1]]) {
      const res = await nodeSign(partial[a], c.prev, [pos[b].wif]);
      t.eq(res.complete, true, `[${tag}] node: key ${a} then key ${b} is complete (errors: ${JSON.stringify(res.errors || [])})`);
      const st = await inspect(res.hex, c.prev, `node full, ${a} then ${b}`);
      full[`${a}${b}`] = res.hex;
      if (!st) continue;
      const diag = () => explainMultisig(ctx, res.hex, redeem, prevScript, `node signed key ${a} first, then key ${b}`);
      const want = [a, b].sort();
      t.eq(JSON.stringify(st.signed.map((s) => s.keyIndex)), JSON.stringify(want), `[${tag}] node full (${a} then ${b}): DogeJS lists signed keys ${want} in key order`);
      await okx(t, st.complete === true && st.invalid.length === 0 && st.missing.length === 1, `[${tag}] node full (${a} then ${b}): complete, no invalid signature, one key missing`, diag);
      await okx(t, core.verifyTransaction(core.decodeTransaction(res.hex), [{ script: prevScript, value: c.utxo.value, redeemScript: redeem }]).valid, `[${tag}] node full (${a} then ${b}): DogeJS verifyTransaction accepts it`, diag);
    }
    for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) {
      t.eq(full[`${a}${b}`], full[`${b}${a}`], `[${tag}] node output is byte-identical whichever of keys ${a},${b} signed first`);
    }
    // 3) a signature in the wrong order: complete must be false (and the node must agree)
    {
      const st = core.inspectMultisigInput(core.decodeTransaction(full['01']), 0, redeem, prevScript);
      const sigs = st.signed.map((s) => s.signature);
      const swapped = core.compileScript([core.OPS.OP_0, sigs[1], sigs[0], redeem]);
      const wrong = core.withScriptSig(core.decodeTransaction(full['01']), 0, swapped);
      const sw = core.inspectMultisigInput(wrong, 0, redeem, prevScript);
      t.ok(sw.signed.length === 2 && sw.complete === false, `[${tag}] signatures in reverse key order: both are read, complete is false`, () => JSON.stringify({ signed: sw.signed.length, complete: sw.complete }));
      const r = await ctx.trySend(core.encodeTransactionHex(wrong));
      t.ok(!r.ok, `[${tag}] the node also rejects the reversed-order scriptSig`, 'the node accepted signatures in the wrong order');
    }
    // 4) a damaged signature: reported as invalid, not as signed
    {
      const tx = core.decodeTransaction(partial[1]);
      const st = core.inspectMultisigInput(tx, 0, redeem, prevScript);
      const bad = Uint8Array.from(st.signed[0].signature);
      bad[10] ^= 0x01; // inside r
      const damaged = core.withScriptSig(tx, 0, core.compileScript([core.OPS.OP_0, bad, redeem]));
      let ds = null;
      let err = null;
      try {
        ds = core.inspectMultisigInput(damaged, 0, redeem, prevScript);
      } catch (e) {
        err = e;
      }
      t.ok(ds !== null && ds.signed.length === 0 && ds.invalid.length === 1 && !ds.complete, `[${tag}] a bit flipped in a node signature: 0 signed, 1 invalid`, () => (err ? `threw ${codeOf(err)}: ${err.message}` : JSON.stringify({ signed: ds.signed.length, invalid: ds.invalid.length })));
    }
    // 5) the fully signed transaction goes through
    {
      const hex = full['02'];
      const r = await ctx.trySend(hex);
      t.ok(r.ok, `[${tag}] node accepts the fully signed multisig transaction`, r.error && r.error.message);
      if (r.ok) {
        await ctx.mine(1);
        const st = core.inspectMultisigInput(core.decodeTransaction((await ctx.txVerbose(r.txid)).hex), 0, redeem, prevScript);
        t.ok(st.complete && st.signed.length === 2, `[${tag}] the confirmed transaction (read back from the node) is complete in DogeJS`);
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// m / 13: shared file formats v2 against the node
export async function checkM(t, ctx) {
  const { rpc, core } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(200));
  const dir = mkdtempSync(join(tmpdir(), 'dogejs-files-'));
  try {
    const dest = await ctx.sink();

    // --- P2PKH transaction file: build, write, read, sign, write, read, broadcast
    {
      const label = 'P2PKH file';
      const key = ctx.newKey();
      const { utxo } = await ctx.fundWithPrev(key.address, doge(20));
      const built = core.buildTransaction({ network: net, utxos: [utxo], outputs: [{ address: dest, value: doge(4) }], changeAddress: ctx.newKey().address, requirePrevTx: true });
      const file0 = core.createTxFile({ network: net, tx: built.tx, prevouts: built.prevouts, changeIndex: built.changeIndex, feeRate: null, requirePrevTx: true });
      const text0 = core.serializeTxFile(file0);
      const path0 = join(dir, 'unsigned.json');
      writeFileSync(path0, text0);
      const read0 = readFileSync(path0, 'utf8');
      const json0 = JSON.parse(read0);
      t.ok(json0.format === 'dogejs-tx' && json0.version === 2 && json0.network === 'regtest' && json0.state === 'unsigned', `${label}: written as dogejs-tx v2, regtest, unsigned`, () => JSON.stringify({ format: json0.format, version: json0.version, network: json0.network, state: json0.state }));
      const parsed0 = core.parseTxFile(read0, { network: net, requirePrevTx: true });
      t.eq(core.serializeTxFile(parsed0), text0, `${label}: read back and serialized again, the text is byte-identical`);
      t.eq(parsed0.fee, built.fee, `${label}: file fee equals the builder fee`);
      t.eq(parsed0.summary.feeKoinu, String(built.fee), `${label}: summary fee`);
      t.eq(json0.unsignedTx, core.encodeTransactionHex(built.tx), `${label}: unsignedTx is the builder's transaction`);
      const dec = await ctx.decode(json0.unsignedTx);
      parsed0.summary.outputs.forEach((o, i) => t.eq(toKoinu(dec.vout[i].value), BigInt(o.valueKoinu), `${label}: node decodes unsignedTx output ${i} to the summary value`));
      t.eq(await rpc.call('gettxout', [utxo.txid, utxo.vout]).then((o) => toKoinu(o.value)), BigInt(json0.inputs[0].valueKoinu), `${label}: file input value equals the node's gettxout value`);
      // fee check on what was read from disk, against the node's numbers
      const fc = core.checkTransactionFee(parsed0.tx, parsed0.inputs, { feeRate: parsed0.feeRate ?? undefined, requirePrevTx: true });
      t.ok(fc.fee === (await ctx.nodeMoney(json0.unsignedTx)).fee, `${label}: checkTransactionFee on the file input equals the node's fee`);
      // sign what was read, add the signatures, write again
      const signedTx = core.signInputs(parsed0.tx, parsed0.inputs, [key.wif]);
      const file1 = core.addTxFileSignatures(parsed0, signedTx);
      t.eq(file1.state, 'signed', `${label}: after signing the state is "signed"`);
      const path1 = join(dir, 'signed.json');
      writeFileSync(path1, core.serializeTxFile(file1));
      const file2 = core.parseTxFile(readFileSync(path1, 'utf8'), { network: net, requirePrevTx: true });
      t.eq(file2.state, 'signed', `${label}: signed file reads back as signed`);
      const hex = core.encodeTransactionHex(file2.tx);
      const r = await ctx.trySend(hex);
      t.ok(r.ok, `${label}: node accepts the transaction assembled from the file`, r.error && r.error.message);
      if (r.ok) {
        t.eq(r.txid, core.getTxid(file2.tx), `${label}: node txid equals DogeJS txid`);
        await ctx.mine(1);
        const conf = await ctx.txVerbose(r.txid);
        file2.summary.outputs.forEach((o, i) => t.eq(toKoinu(conf.vout[i].value), BigInt(o.valueKoinu), `${label}: confirmed output ${i} equals the file summary`));
        t.eq((await ctx.nodeMoney(hex)).fee, BigInt(file2.summary.feeKoinu), `${label}: confirmed fee equals the file summary fee`);
      }
      // edits are caught
      const edited = { ...json0, note: 'edited by hand' };
      const e1 = await thrown(() => core.parseTxFile(JSON.stringify(edited), { network: net }));
      t.ok(e1 && e1.code === 'FILE_CHECKSUM', `${label}: an edit with the old checksum is FILE_CHECKSUM (got ${e1 && codeOf(e1)})`);
      const forged = { ...json0, inputs: json0.inputs.map((i) => ({ ...i, valueKoinu: String(BigInt(i.valueKoinu) + 1n) })) };
      delete forged.checksum;
      forged.checksum = core.jsonChecksum(forged);
      const e2 = await thrown(() => core.parseTxFile(JSON.stringify(forged), { network: net }));
      t.ok(e2 && ['UTXO_MISMATCH', 'FILE_MISMATCH'].includes(e2.code), `${label}: a forged input value with a recomputed checksum is refused (got ${e2 && codeOf(e2)})`);
      const e3 = await thrown(() => core.parseTxFile(read0, { network: core.mainnet }));
      t.ok(e3 && e3.code === 'WRONG_NETWORK', `${label}: reading a regtest file as mainnet is WRONG_NETWORK (got ${e3 && codeOf(e3)})`);
    }

    // --- multisig descriptor against the node's createmultisig
    const keys = [ctx.newKey(), ctx.newKey(), ctx.newKey()];
    const pubs = keys.map((k) => k.pub);
    const desc = core.createMultisigDescriptor({ network: net, m: 2, publicKeys: pubs });
    const cm = await rpc.call('createmultisig', [2, pubs.map(toHex)]);
    t.eq(desc.address, cm.address, 'descriptor: address equals the node createmultisig address');
    t.eq(toHex(desc.redeemScript), cm.redeemScript, 'descriptor: redeemScript equals the node createmultisig redeemScript');
    const va = await rpc.call('validateaddress', [desc.address]);
    t.eq(toHex(desc.scriptPubKey), va.scriptPubKey, 'descriptor: scriptPubKey equals the node validateaddress scriptPubKey');
    const dtext = core.serializeMultisigDescriptor(desc);
    const dpath = join(dir, 'team.multisig.json');
    writeFileSync(dpath, dtext);
    const dread = readFileSync(dpath, 'utf8');
    const dj = JSON.parse(dread);
    t.ok(dj.format === 'dogejs-multisig' && dj.version === 2 && dj.type === 'p2sh-multisig' && dj.m === 2 && dj.n === 3 && dj.network === 'regtest', 'descriptor: dogejs-multisig v2, p2sh-multisig, 2 of 3, regtest', () => JSON.stringify(dj));
    const dparsed = core.parseMultisigDescriptor(dread, { network: net });
    t.eq(core.serializeMultisigDescriptor(dparsed), dtext, 'descriptor: read back and serialized again, the text is byte-identical');
    t.eq(dparsed.address, cm.address, 'descriptor: the file read from disk still has the node address');
    t.eq(JSON.stringify(dj.publicKeys), JSON.stringify(pubs.map(toHex)), 'descriptor: public keys are listed in redeem-script order');
    const rev = await rpc.call('createmultisig', [2, [...pubs].reverse().map(toHex)]);
    const descRev = core.createMultisigDescriptor({ network: net, m: 2, publicKeys: [...pubs].reverse() });
    t.eq(descRev.address, rev.address, 'descriptor: reversed key order gives the (different) node address');
    t.ok(descRev.address !== desc.address, 'descriptor: key order changes the address');
    const dw = await thrown(() => core.parseMultisigDescriptor(dread, { network: core.mainnet }));
    t.ok(dw && dw.code === 'WRONG_NETWORK', `descriptor: reading it as mainnet is WRONG_NETWORK (got ${dw && codeOf(dw)})`);

    // --- multisig transaction file: node signs one key in Core's format, DogeJS adds another, the node's full signature is compared
    {
      const label = 'multisig file';
      const redeem = desc.redeemScript;
      const prevScript = desc.scriptPubKey;
      const { utxo } = await ctx.fundWithPrev(desc.address, doge(10), { redeemScript: redeem });
      const built = core.buildTransaction({ network: net, utxos: [utxo], outputs: [{ address: dest, value: doge(2) }], changeAddress: ctx.newKey().address, requirePrevTx: true });
      const file = core.createTxFile({ network: net, tx: built.tx, prevouts: built.prevouts, changeIndex: built.changeIndex, requirePrevTx: true });
      const unsignedHex = core.encodeTransactionHex(file.unsignedTx);
      const prev = { txid: utxo.txid, vout: utxo.vout, scriptPubKey: toHex(prevScript), redeemScript: toHex(redeem), amount: koinuToDecimal(utxo.value) };
      // (a) the node's partial signature (key 1) is accepted into the file
      const nodePartial = await rpc.call('signrawtransaction', [unsignedHex, [prev], [keys[1].wif]]);
      let f1;
      try {
        f1 = core.addTxFileSignatures(file, core.decodeTransaction(nodePartial.hex));
      } catch (e) {
        t.ok(false, `${label}: addTxFileSignatures accepts the node's partial signature`, await explainMultisig(ctx, nodePartial.hex, redeem, prevScript, `threw ${codeOf(e)}: ${e.message}`));
      }
      if (f1) {
        t.eq(f1.state, 'partial', `${label}: one node signature gives state "partial"`);
        t.ok(f1.inputs[0].signatures.length === 1 && toHex(f1.inputs[0].signatures[0].publicKey) === toHex(keys[1].pub), `${label}: the collected signature is for key 1`);
        // write, read, DogeJS adds key 2
        const ppath = join(dir, 'partial.json');
        writeFileSync(ppath, core.serializeTxFile(f1));
        const f1r = core.parseTxFile(readFileSync(ppath, 'utf8'), { network: net, requirePrevTx: true });
        const s2 = core.signP2shMultisigInput(f1r.tx, 0, keys[2].wif, redeem, prevScript);
        const f2 = core.addTxFileSignatures(f1r, s2);
        t.eq(f2.state, 'signed', `${label}: DogeJS adds key 2: state "signed"`);
        t.eq(JSON.stringify(f2.inputs[0].signatures.map((s) => toHex(s.publicKey))), JSON.stringify([toHex(keys[1].pub), toHex(keys[2].pub)]), `${label}: signatures are stored in key order`);
        // (b) the same two keys signed by the node alone give the same final transaction bytes
        const nodeFull = await rpc.call('signrawtransaction', [unsignedHex, [prev], [keys[1].wif, keys[2].wif]]);
        t.eq(nodeFull.complete, true, `${label}: node signs with keys 1 and 2 alone: complete`);
        t.eq(core.encodeTransactionHex(f2.tx), nodeFull.hex, `${label}: the transaction assembled from the file equals the node's own (scriptSig byte for byte)`);
        const fpath = join(dir, 'signed-multisig.json');
        writeFileSync(fpath, core.serializeTxFile(f2));
        const f3 = core.parseTxFile(readFileSync(fpath, 'utf8'), { network: net, requirePrevTx: true });
        const r = await ctx.trySend(core.encodeTransactionHex(f3.tx));
        t.ok(r.ok, `${label}: node accepts the multisig transaction assembled from the file`, r.error && r.error.message);
        if (r.ok) {
          await ctx.mine(1);
          t.ok((await ctx.txVerbose(r.txid)).confirmations >= 1, `${label}: confirmed`);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
