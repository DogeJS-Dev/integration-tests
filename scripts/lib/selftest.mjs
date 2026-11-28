// `--self-test`: proves the HARNESS LOGIC runs. It does NOT prove DogeJS agrees with a real Dogecoin node.
//  - Part 1 runs DogeJS-only assertions (no node involved): these are the DogeJS halves of the checks.
//  - Part 2 runs the harness against a FAKE in-process RPC server (fake-node.mjs, implemented with DogeJS itself,
//    therefore circular by design) to exercise argument parsing, chain refusal, error handling and reporting.
import { readFileSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeNode } from './fake-node.mjs';
import { createHeaderService, startFakeP2p } from './fake-chain.mjs';
import { DEFAULT_CLI } from './checks-cli.mjs';
import { listPushes, describePushes } from './util.mjs';
import { parseJsonDec, stringifyDec } from './rpc.mjs';
import { Dec, KOINU, koinuToDecimal, toKoinu, toHex } from './util.mjs';
import { CHECKS } from './checks.mjs';

const doge = (n) => BigInt(n) * KOINU;

function capture() {
  const lines = [];
  const errs = [];
  return { out: (s) => lines.push(String(s)), err: (s) => errs.push(String(s)), text: () => [...lines, ...errs].join('\n'), lines, errs };
}

export async function runSelfTest({ opts, io, main }) {
  const results = [];
  const test = async (name, fn) => {
    try {
      await fn();
      results.push({ name, ok: true });
      io.out(`  ok    ${name}`);
    } catch (e) {
      results.push({ name, ok: false, why: e && e.message });
      io.out(`  FAIL  ${name}\n        ${e && e.message}`);
    }
  };
  const assert = (c, m) => {
    if (!c) throw new Error(m || 'assertion failed');
  };
  const eq = (a, b, m) => assert(a === b, `${m || 'values differ'}: got ${String(a)}, expected ${String(b)}`);

  io.out('SELF-TEST: runs the harness against FAKE data. It proves harness logic, NOT agreement between DogeJS and Dogecoin Core.\n');
  let core;
  try {
    core = await import('@dogejs/core');
    await import('@dogejs/backends');
  } catch (e) {
    io.err('ERROR: cannot import @dogejs/core / @dogejs/backends (build them first).');
    return 2;
  }
  const net = core.regtest;
  let nodePkg = null;
  try {
    nodePkg = await import('@dogejs/node');
  } catch {
    io.out('NOTE: @dogejs/node is not built: checks r (and part of p) will be exercised only through their SKIP paths.');
  }
  const cliBuilt = existsSync(DEFAULT_CLI);
  if (!cliBuilt) io.out('NOTE: node_modules/@dogejs/cli/dist/cli.mjs is not built: check q will be exercised only through its SKIP path.');

  /** The FAKE node plus (when @dogejs/node is built) a FAKE header chain and a FAKE P2P peer that follows it. */
  const startFake = async (opts = {}) => {
    const { p2p: p2pOpts, ...nodeOpts } = opts;
    const headers = nodePkg && nodeOpts.genesis === undefined ? createHeaderService(nodePkg) : null;
    const fake = await startFakeNode({ core, headers, ...nodeOpts });
    let p2p = null;
    if (headers && p2pOpts !== false) {
      p2p = await startFakeP2p({ pkg: nodePkg, headers, ...(p2pOpts || {}) });
      fake.onBlock(() => p2p.announce());
    }
    fake.p2p = p2p;
    const close = fake.close;
    fake.close = async () => {
      if (p2p) await p2p.close();
      await close();
    };
    return fake;
  };

  // ------------------------------------------------------------------ part 1: DogeJS-only halves
  io.out('Part 1: DogeJS-only assertions (no node)');
  await test('amount helpers: exact parsing of Core-style decimals', () => {
    const v = parseJsonDec('{"a":1.00000001,"b":12345678901234567890,"c":[0.1,-1,5],"d":"x\\u00e9","e":null}');
    assert(v.a instanceof Dec && v.a.text === '1.00000001', 'fractional number kept as text');
    assert(v.b instanceof Dec, 'integer beyond 2^53 kept as text');
    assert(v.c[1] === -1 && v.c[2] === 5, 'small integers are numbers');
    eq(toKoinu(v.a), 100000001n);
    eq(toKoinu('21.12345678'), 2112345678n);
    eq(koinuToDecimal(1n), '0.00000001');
    eq(koinuToDecimal(-150000000n), '-1.50000000');
    eq(stringifyDec({ x: new Dec('0.10000000'), y: [1, 'a'] }), '{"x":0.10000000,"y":[1,"a"]}');
    for (const bad of ['1e8', '1.123456789', 'abc', '']) {
      let threw = false;
      try {
        toKoinu(bad);
      } catch {
        threw = true;
      }
      assert(threw, `toKoinu must reject ${bad}`);
    }
    let threw = false;
    try {
      parseJsonDec('{"a":1} x');
    } catch {
      threw = true;
    }
    assert(threw, 'trailing data rejected');
  });

  const keyOf = (compressed = true) => {
    const priv = core.generatePrivateKey();
    const pub = core.getPublicKey(priv, compressed);
    const wif = core.encodeWif(priv, { network: net, compressed });
    const address = core.p2pkhAddress(pub, net);
    return { priv, pub, wif, address, script: core.addressToScript(address, net), compressed };
  };
  const utxoFor = (k, value, n = 0) => ({ txid: (n + 1).toString(16).padStart(64, 'a'), vout: n, value, script: k.script, compressed: k.compressed });

  await test('P2PKH: build, sign, verify, serialize round trip, size within estimate (compressed and uncompressed)', () => {
    for (const compressed of [true, false]) {
      const k = keyOf(compressed);
      const dest = keyOf().address;
      const u = utxoFor(k, doge(5));
      const built = core.buildTransaction({ network: net, utxos: [u], outputs: [{ address: dest, value: doge(2) }], changeAddress: keyOf().address });
      const signed = core.signInputs(built.tx, built.prevouts, [k.wif]);
      assert(core.verifyTransaction(signed, built.prevouts).valid, 'verifies');
      const hex = core.encodeTransactionHex(signed);
      eq(core.encodeTransactionHex(core.decodeTransaction(hex)), hex, 'round trip');
      assert(core.getTransactionSize(signed) <= built.estimatedSize, 'size <= estimate');
      eq(built.inputTotal - built.outputTotal, built.fee, 'fee = inputs - outputs');
    }
  });

  await test('fees: builder at MIN_RELAY_FEE_RATE meets minRelayFee; too-high and too-low rates are refused', () => {
    const k = keyOf();
    const dest = keyOf().address;
    const u = utxoFor(k, doge(5));
    const b = core.buildTransaction({ network: net, utxos: [u], outputs: [{ address: dest, value: doge(1) }], changeAddress: dest, feeRate: core.MIN_RELAY_FEE_RATE });
    const signed = core.signInputs(b.tx, b.prevouts, [k.wif]);
    assert(b.fee >= core.minRelayFee(core.getTransactionSize(signed), b.tx.outputs), 'fee >= minRelayFee');
    for (const [rate, label] of [[core.HIGH_FEE_RATE + 1n, 'above max'], [core.MIN_RELAY_FEE_RATE - 1n, 'below min']]) {
      let code = null;
      try {
        core.buildTransaction({ network: net, utxos: [u], outputs: [{ address: dest, value: doge(1) }], changeAddress: dest, feeRate: rate });
      } catch (e) {
        code = e.code;
      }
      assert(code !== null, `builder refuses a fee rate ${label}`);
    }
    eq(core.feeForSize(226, core.MIN_RELAY_FEE_RATE), 22600n, 'fee for 226 bytes at 0.001 DOGE/kB');
    eq(core.minRelayFee(226, [{ value: 500000n, script: k.script }]), 22600n + core.SOFT_DUST_LIMIT, 'soft-dust surcharge');
  });

  await test('dust and standardness predictions (hard 0.001, soft 0.01, version, OP_RETURN 80/81, two OP_RETURN)', () => {
    const k = keyOf();
    const u = utxoFor(k, doge(5));
    const base = (outs, version = 1) => core.signInputs({ version, locktime: 0, inputs: [{ txid: u.txid, vout: 0, scriptSig: new Uint8Array(), sequence: 0xffffffff }], outputs: outs }, [{ script: u.script, value: u.value }], [k.wif]);
    const p = { value: doge(1), script: k.script };
    assert(core.isDust({ value: core.HARD_DUST_LIMIT - 1n, script: k.script }, core.HARD_DUST_LIMIT), 'hard-1 is dust');
    assert(!core.isDust({ value: core.HARD_DUST_LIMIT, script: k.script }, core.HARD_DUST_LIMIT), 'hard limit is not dust');
    assert(core.isDust({ value: core.SOFT_DUST_LIMIT - 1n, script: k.script }, core.SOFT_DUST_LIMIT), 'soft-1 is soft dust');
    eq(JSON.stringify(core.checkStandardTx(base([{ value: core.HARD_DUST_LIMIT - 1n, script: k.script }]))), JSON.stringify({ standard: false, reason: 'dust' }));
    assert(core.checkStandardTx(base([{ value: core.HARD_DUST_LIMIT, script: k.script }])).standard, 'hard limit standard');
    eq(core.checkStandardTx(base([p], 3)).reason, 'version');
    assert(core.isStandardTx(base([p, { value: 0n, script: core.nullDataScript(new Uint8Array(80)) }])), '80-byte OP_RETURN standard');
    const s84 = core.compileScript([core.OPS.OP_RETURN, new Uint8Array(81)]);
    eq(s84.length, 84, '81-byte data script length');
    eq(core.checkStandardTx(base([p, { value: 0n, script: s84 }])).reason, 'scriptpubkey');
    eq(core.checkStandardTx(base([p, { value: 0n, script: core.nullDataScript(new Uint8Array(1)) }, { value: 0n, script: core.nullDataScript(new Uint8Array(2)) }])).reason, 'multi-op-return');
    let threw = false;
    try {
      core.buildTransaction({ network: net, utxos: [u], outputs: [{ address: keyOf().address, value: doge(1) }, { data: new Uint8Array(81) }], changeAddress: keyOf().address });
    } catch {
      threw = true;
    }
    assert(threw, 'builder refuses an 81-byte OP_RETURN');
  });

  await test('2-of-3 P2SH multisig: DogeJS partials combine to the same transaction in both orders', () => {
    const ks = [keyOf(), keyOf(), keyOf()];
    const redeem = core.multisigScript(2, ks.map((k) => k.pub));
    const addr = core.p2shAddressFromScript(redeem, net);
    const prevScript = core.p2shScriptForRedeemScript(redeem);
    eq(core.scriptToAddress(prevScript, net), addr);
    const u = { txid: 'b'.repeat(64), vout: 1, value: doge(5), script: prevScript, redeemScript: redeem };
    const built = core.buildTransaction({ network: net, utxos: [u], outputs: [{ address: keyOf().address, value: doge(1) }], changeAddress: keyOf().address });
    const p1 = core.signP2shMultisigInput(built.tx, 0, ks[0].wif, redeem, prevScript);
    const p3 = core.signP2shMultisigInput(built.tx, 0, ks[2].wif, redeem, prevScript);
    eq(JSON.stringify(core.multisigSignatureCount(p1, 0, redeem, prevScript)), JSON.stringify({ have: 1, need: 2 }));
    const a = core.combineMultisigInput(built.tx, 0, [p1.inputs[0].scriptSig, p3.inputs[0].scriptSig], redeem, prevScript);
    const b = core.combineMultisigInput(built.tx, 0, [p3.inputs[0].scriptSig, p1.inputs[0].scriptSig], redeem, prevScript);
    eq(core.encodeTransactionHex(a), core.encodeTransactionHex(b), 'order independent');
    assert(core.verifyTransaction(a, [{ script: prevScript, value: u.value, redeemScript: redeem }]).valid, 'combined verifies');
    const sequential = core.signP2shMultisigInput(p1, 0, ks[2].wif, redeem, prevScript);
    eq(core.encodeTransactionHex(sequential), core.encodeTransactionHex(a), 'sequential signing equals combining');
  });

  await test('message signing: unicode, compressed and uncompressed, tamper and wrong-address detection', () => {
    for (const compressed of [true, false]) {
      const k = keyOf(compressed);
      for (const m of ['', 'hello', 'Such Wow \u{1F415} — Ünïcödé 日本語', 'a'.repeat(253)]) {
        const sig = core.signMessage(m, k.wif);
        assert(core.verifyMessage(m, k.address, sig, net), 'verifies');
        assert(!core.verifyMessage(m + 'x', k.address, sig, net), 'tamper detected');
        assert(!core.verifyMessage(m, keyOf().address, sig, net), 'wrong address detected');
        eq(core.recoverMessageSigner(m, sig, net).compressed, compressed, 'compression flag recovered');
      }
    }
  });

  await test('address helpers: regtest vs mainnet/testnet P2PKH are distinguished', () => {
    const k = keyOf();
    assert(!core.isValidAddress(core.p2pkhAddress(k.pub, core.mainnet), net));
    assert(!core.isValidAddress(core.p2pkhAddress(k.pub, core.testnet), net));
    assert(core.isValidAddress(k.address, net));
  });

  await test('core 0.3 halves: subtractFeeFrom shares, sweep, checkTransactionFee, inspectMultisigInput, shared files, genesis hashes', () => {
    // subtract-fee: the lowest index pays the odd koinu; what the builder reports equals what the harness recomputes
    const k = keyOf();
    const u = utxoFor(k, doge(60));
    const typed = [doge(10), doge(7) + 1n];
    const b = core.buildTransaction({ network: net, utxos: [u], outputs: [{ address: keyOf().address, value: typed[0] }, { address: keyOf().address, value: typed[1] }], changeAddress: keyOf().address, subtractFeeFrom: [0, 1] });
    eq(b.mode, 'subtract-fee', 'mode');
    const shares = [b.fee / 2n + (b.fee % 2n), b.fee / 2n];
    typed.forEach((v, i) => eq(v - b.tx.outputs[i].value, shares[i], `output ${i} share`));
    eq(b.fee, b.expectedFee, 'fee equals expectedFee');
    // sweep: one output, every UTXO, the destination pays
    const sw = core.buildSweep({ network: net, utxos: [utxoFor(k, doge(3), 0), utxoFor(k, doge(4), 1)], to: keyOf().address });
    eq(sw.mode, 'sweep');
    eq(sw.tx.outputs.length, 1);
    eq(sw.tx.outputs[0].value, doge(7) - sw.fee, 'sweep output = inputs - fee');
    // checkTransactionFee equals the builder and the harness's own arithmetic
    const signed = core.signInputs(b.tx, b.prevouts, [k.wif]);
    const fc = core.checkTransactionFee(signed, b.prevouts, { hasChange: true });
    assert(fc.ok, 'fee check passes');
    eq(fc.fee, b.inputTotal - b.outputTotal, 'fee = inputs - outputs');
    eq(fc.size, core.getTransactionSize(signed), 'size is the real size');
    // multisig inspection in both signing orders
    const ks = [keyOf(), keyOf(), keyOf()];
    const redeem = core.multisigScript(2, ks.map((x) => x.pub));
    const prev = core.p2shScriptForRedeemScript(redeem);
    const mu = { txid: 'c'.repeat(64), vout: 0, value: doge(5), script: prev, redeemScript: redeem };
    const mb = core.buildTransaction({ network: net, utxos: [mu], outputs: [{ address: keyOf().address, value: doge(1) }], changeAddress: keyOf().address });
    const a = core.signP2shMultisigInput(core.signP2shMultisigInput(mb.tx, 0, ks[0].wif, redeem, prev), 0, ks[2].wif, redeem, prev);
    const c = core.signP2shMultisigInput(core.signP2shMultisigInput(mb.tx, 0, ks[2].wif, redeem, prev), 0, ks[0].wif, redeem, prev);
    eq(core.encodeTransactionHex(a), core.encodeTransactionHex(c), 'signing order does not change the bytes');
    const st = core.inspectMultisigInput(a, 0, redeem, prev);
    eq(JSON.stringify(st.signed.map((x) => x.keyIndex)), '[0,2]');
    assert(st.complete && st.missing.length === 1, 'complete, one missing');
    assert(describePushes(a.inputs[0].scriptSig).startsWith('OP_0, PUSH'), `describePushes: ${describePushes(a.inputs[0].scriptSig)}`);
    eq(listPushes(a.inputs[0].scriptSig).length, 4, 'OP_0, two signatures, redeem script');
    // files
    const file = core.createTxFile({ network: net, tx: b.tx, prevouts: b.prevouts, changeIndex: b.changeIndex });
    const text = core.serializeTxFile(file);
    eq(core.serializeTxFile(core.parseTxFile(text, { network: net })), text, 'file round trip');
    const d = core.createMultisigDescriptor({ network: net, m: 2, publicKeys: ks.map((x) => x.pub) });
    eq(core.serializeMultisigDescriptor(core.parseMultisigDescriptor(core.serializeMultisigDescriptor(d))), core.serializeMultisigDescriptor(d), 'descriptor round trip');
    eq(d.address, core.p2shAddressFromScript(redeem, net), 'descriptor address');
    // genesis
    eq(core.getGenesisHash('regtest'), '3d2160a3b5dc4a9d62e7e66a295f70313ac808440ef7400d6c0772171ce973a5', 'core regtest genesis hash');
  });

  await test('backends 0.2 halves: embedded genesis hashes, assertNetwork refuses a wrong or unknown network', async () => {
    const be = await import('@dogejs/backends');
    for (const n of ['mainnet', 'testnet', 'regtest']) eq(be.GENESIS_HASHES[n], core.getGenesisHash(n), `${n} genesis hash agrees with core`);
    const fakeBackend = (net2) => ({ name: 'x', getNetwork: async () => net2 });
    await be.assertNetwork(fakeBackend('regtest'), 'regtest');
    for (const [reported, expected] of [['mainnet', 'regtest'], ['unknown', 'regtest'], ['regtest', 'mainnet']]) {
      let code = null;
      try {
        await be.assertNetwork(fakeBackend(reported), expected);
      } catch (e) {
        code = e.code;
      }
      eq(code, 'WRONG_NETWORK', `${reported} vs ${expected}`);
    }
    let code2 = null;
    try {
      await be.assertNetwork({ name: 'no-network-method' }, 'regtest');
    } catch (e) {
      code2 = e.code;
    }
    eq(code2, 'UNSUPPORTED', 'a backend that cannot report its network never passes');
  });

  // ------------------------------------------------------------------ part 2: harness logic against a FAKE node
  io.out('\nPart 2: harness logic against a FAKE node (circular by design)');
  const tmp = mkdtempSync(join(tmpdir(), 'dogejs-selftest-'));
  const fakeOpts = { core };
  const envFor = (fake) => ({ DOGE_RPC_URL: fake.url, DOGE_RPC_USER: fake.user, DOGE_RPC_PASSWORD: fake.password, ...(fake.p2p ? { DOGE_P2P: `127.0.0.1:${fake.p2p.port}` } : {}), DOGEJS_HARNESS_MODE_LABEL: 'SELF-TEST against a FAKE node' });
  const noSecrets = (fake, text) => {
    assert(!text.includes(fake.password), 'the password must never appear in output');
    assert(!text.includes(Buffer.from(`${fake.user}:${fake.password}`).toString('base64')), 'the Authorization value must never appear in output');
  };
  try {
    await test('CLI: --list, --help, unknown flag, bad --only, missing credentials, URL with credentials, remote host', async () => {
      let c = capture();
      eq(await main(['--list'], {}, c), 0);
      assert(c.text().includes('p2sh-multisig'), 'list shows the checks');
      c = capture();
      eq(await main(['--help'], {}, c), 0);
      assert(c.text().includes('--keep-going') && c.text().includes('--self-test'), 'help mentions flags');
      c = capture();
      eq(await main(['--nonsense'], {}, c), 2, 'unknown flag');
      c = capture();
      eq(await main(['--only', 'zz'], {}, c), 2, 'bad --only');
      c = capture();
      eq(await main([], {}, c), 2, 'missing credentials');
      assert(/credentials missing/.test(c.text()), 'says credentials are missing');
      c = capture();
      eq(await main(['--url', 'http://u:p@127.0.0.1:1/'], { DOGE_RPC_USER: 'a', DOGE_RPC_PASSWORD: 'bbbbbbbb' }, c), 2, 'credentials in URL');
      c = capture();
      eq(await main(['--url', 'http://example.com:18332/'], { DOGE_RPC_USER: 'a', DOGE_RPC_PASSWORD: 'bbbbbbbb' }, c), 2, 'remote host');
      assert(/non-local/.test(c.text()), 'remote refusal explained');
      c = capture();
      eq(await main(['--timeout', '5'], { DOGE_RPC_USER: 'a', DOGE_RPC_PASSWORD: 'bbbbbbbb' }, c), 2, 'bad timeout');
    });

    await test('chain refusal: a node reporting chain "main" aborts after exactly one request (getblockchaininfo)', async () => {
      const fake = await startFake({ ...fakeOpts, chain: 'main' });
      const c = capture();
      const code = await main([], envFor(fake), c);
      await fake.close();
      eq(code, 2, 'exit code 2');
      assert(/REFUSING TO RUN/.test(c.text()), 'refusal message printed');
      eq(JSON.stringify(fake.state.requests), JSON.stringify(['getblockchaininfo']), 'only getblockchaininfo was sent');
      for (const chain of ['test', 'regtest-ish', '']) {
        const f2 = await startFake({ ...fakeOpts, chain });
        const c2 = capture();
        eq(await main([], envFor(f2), c2), 2, `chain "${chain}" refused`);
        eq(f2.state.requests.length, 1, 'one request only');
        await f2.close();
      }
    });

    await test('chain refusal: regtest name but a different genesis hash is refused', async () => {
      const fake = await startFake({ ...fakeOpts, genesis: '00'.repeat(32) });
      const c = capture();
      eq(await main([], envFor(fake), c), 2);
      await fake.close();
      assert(/genesis/.test(c.text()), 'genesis refusal explained');
      eq(JSON.stringify(fake.state.requests), JSON.stringify(['getblockchaininfo', 'getblockhash']));
    });

    await test('wrong password: exit 2, nothing leaks; unreachable node: exit 2', async () => {
      const fake = await startFake(fakeOpts);
      const c = capture();
      eq(await main([], { ...envFor(fake), DOGE_RPC_PASSWORD: 'definitely-wrong-password' }, c), 2);
      assert(/401/.test(c.text()), 'mentions HTTP 401');
      assert(!c.text().includes('definitely-wrong-password'), 'wrong password not echoed');
      const url = fake.url;
      await fake.close();
      const c2 = capture();
      eq(await main([], { DOGE_RPC_URL: url, DOGE_RPC_USER: 'u1', DOGE_RPC_PASSWORD: 'pppppppp' }, c2), 2);
      assert(/cannot reach/.test(c2.text()), 'unreachable explained');
    });

    for (const enforce of [true, false]) {
      await test(`full run against the FAKE node (standardness ${enforce ? 'enforced' : 'NOT enforced'}): all ${CHECKS.length} checks PASS, report is written, no secrets leak`, async () => {
        const fake = await startFake({ ...fakeOpts, enforceStandard: enforce });
        const c = capture();
        const jsonPath = join(tmp, `report-${enforce}.json`);
        const code = await main(['--json', jsonPath, '--verbose'], envFor(fake), c);
        await fake.close();
        const report = JSON.parse(readFileSync(jsonPath, 'utf8'));
        const bad = report.checks.filter((r) => r.status !== 'PASS');
        assert(code === 0 && bad.length === 0, `exit ${code}; non-passing: ${bad.map((b) => `${b.id}:${b.status}:${b.error || (b.failures[0] && b.failures[0].label)}`).join(' | ')}`);
        eq(report.checks.length, CHECKS.length, 'all checks reported');
        eq(report.summary.pass, CHECKS.length);
        assert(report.mode && report.node.chain === 'regtest' && report.startedAt && report.finishedAt, 'report fields');
        noSecrets(fake, c.text());
        noSecrets(fake, JSON.stringify(report));
        assert(!/\b[cQ9][1-9A-HJ-NP-Za-km-z]{50,51}\b/.test(c.text()), 'no WIF-shaped string in the console output of a full run');
        assert(!/\b[cQ9][1-9A-HJ-NP-Za-km-z]{50,51}\b/.test(JSON.stringify(report)), 'no WIF-shaped string in the JSON report');
        if (!enforce) assert(report.checks.find((r) => r.id === 'e').warnings.length > 0, 'check e warns that standardness is not enforced');
        else assert(report.checks.find((r) => r.id === 'e').warnings.length === 0, `no warnings when enforced: ${JSON.stringify(report.checks.find((r) => r.id === 'e').warnings)}`);
      });
    }

    await test('verbose logging redacts key-bearing RPCs', async () => {
      const fake = await startFake(fakeOpts);
      const c = capture();
      eq(await main(['--only', 'b', '--verbose'], envFor(fake), c), 0);
      await fake.close();
      const importLines = c.lines.filter((l) => l.includes('rpc importprivkey') || l.includes('rpc dumpprivkey'));
      assert(importLines.length > 0 && importLines.every((l) => l.includes('redacted')), 'importprivkey/dumpprivkey lines are redacted');
      assert(!/\b[cQ9][1-9A-HJ-NP-Za-km-z]{50,51}\b/.test(c.text()), 'no WIF-shaped string in the output');
    });

    await test('--only selects checks by letter, number and name; --stop stops the node after the guard', async () => {
      const fake = await startFake(fakeOpts);
      const jsonPath = join(tmp, 'only.json');
      const c = capture();
      eq(await main(['--only', 'a,3,keys-and-addresses', '--json', jsonPath], envFor(fake), c), 0);
      const rep = JSON.parse(readFileSync(jsonPath, 'utf8'));
      eq(rep.checks.map((r) => r.id).join(','), 'a,b,c');
      const c2 = capture();
      eq(await main(['--stop'], envFor(fake), c2), 0);
      assert(fake.state.stopped, 'stop RPC reached the fake');
      await fake.close();
    });

    await test('failure handling: an injected wrong answer fails ONLY that check; exit code 1; other checks still run', async () => {
      const fake = await startFake({ ...fakeOpts, inject: { verifymessage: () => ({ result: false }) } });
      const c = capture();
      const jsonPath = join(tmp, 'fail.json');
      const code = await main(['--json', jsonPath], envFor(fake), c);
      await fake.close();
      const rep = JSON.parse(readFileSync(jsonPath, 'utf8'));
      eq(code, 1, 'exit code 1');
      eq(rep.checks.find((r) => r.id === 'c').status, 'FAIL');
      assert(rep.checks.filter((r) => r.id !== 'c').every((r) => r.status === 'PASS'), 'all other checks PASS');
      eq(rep.checks.find((r) => r.id === 'c').assertions.failed, 1, 'default mode stops the check at the first failed assertion');
      assert(/FAIL/.test(c.text()), 'FAIL printed');
      // --keep-going evaluates the remaining assertions of the failing check
      const fake2 = await startFake({ ...fakeOpts, inject: { verifymessage: () => ({ result: false }) } });
      const jp2 = join(tmp, 'fail2.json');
      eq(await main(['--only', 'c', '--keep-going', '--json', jp2], envFor(fake2), capture()), 1);
      await fake2.close();
      const rep2 = JSON.parse(readFileSync(jp2, 'utf8'));
      assert(rep2.checks[0].assertions.failed > 1, `--keep-going records several failures (got ${rep2.checks[0].assertions.failed})`);
    });

    await test('failure handling: an RPC error inside a check is reported as FAIL with the message, not a crash', async () => {
      const fake = await startFake({
        ...fakeOpts,
        inject: {
          createmultisig: () => {
            throw new Error('injected FAKE failure');
          },
        },
      });
      const jsonPath = join(tmp, 'err.json');
      const c = capture();
      const code = await main(['--only', 'f,a', '--json', jsonPath], envFor(fake), c);
      await fake.close();
      eq(code, 1);
      const rep = JSON.parse(readFileSync(jsonPath, 'utf8'));
      const f = rep.checks.find((r) => r.id === 'f');
      eq(f.status, 'FAIL');
      assert(/injected FAKE failure/.test(f.error || ''), `error message carried through (${f.error})`);
      eq(rep.checks.find((r) => r.id === 'a').status, 'PASS', 'independent check a still passed');
    });

    await test('node without txindex: check a warns, check h fails with the txindex hint (backend reports UNSUPPORTED), others unaffected', async () => {
      const fake = await startFake({ ...fakeOpts, txindex: false });
      const jsonPath = join(tmp, 'notxindex.json');
      const code = await main(['--only', 'a,h,b', '--json', jsonPath], envFor(fake), capture());
      await fake.close();
      const rep = JSON.parse(readFileSync(jsonPath, 'utf8'));
      eq(code, 1);
      assert(rep.checks.find((r) => r.id === 'a').warnings.some((w) => /txindex/.test(w)), 'check a warns about txindex');
      const h = rep.checks.find((r) => r.id === 'h');
      eq(h.status, 'FAIL');
      assert(/txindex/.test(JSON.stringify(h.failures)), `check h failure mentions txindex: ${JSON.stringify(h.failures)}`);
      eq(rep.checks.find((r) => r.id === 'b').status, 'PASS');
    });

    await test('disagreement detection: a node that mis-reports a decoded transaction fails check d; a node that accepts a below-minimum fee fails check e', async () => {
      const fake = await startFake({
        ...fakeOpts,
        inject: {
          decoderawtransaction: (p) => {
            const real = fake.handlers.decoderawtransaction(p);
            real.vout[0].value = new Dec('9.99999999');
            return { result: real };
          },
        },
      });
      const jp = join(tmp, 'dis1.json');
      eq(await main(['--only', 'd', '--json', jp], envFor(fake), capture()), 1);
      await fake.close();
      eq(JSON.parse(readFileSync(jp, 'utf8')).checks[0].status, 'FAIL');
      // below-minimum acceptance: node with relaxed fee rule
      const fake2 = await startFake({ ...fakeOpts, relaxMinFee: true });
      const jp2 = join(tmp, 'dis2.json');
      eq(await main(['--only', 'e', '--json', jp2], envFor(fake2), capture()), 1);
      await fake2.close();
      const e = JSON.parse(readFileSync(jp2, 'utf8')).checks[0];
      eq(e.status, 'FAIL');
      assert(e.failures.some((f) => /below the minimum/.test(f.label)), `failure names the under-minimum fee: ${JSON.stringify(e.failures)}`);
    });

    await test('node warm-up (RPC error -28) is waited out instead of failing', async () => {
      let n = 0;
      const fake = await startFake({ ...fakeOpts, inject: { getblockchaininfo: () => (n++ < 2 ? { error: { code: -28, message: 'Loading block index...' } } : undefined) } });
      const c = capture();
      eq(await main(['--only', 'b'], envFor(fake), c), 0);
      await fake.close();
      assert(/warm-up/.test(c.text()), 'warm-up message printed');
    });

    await test('SKIP: a node without a wallet makes wallet-dependent checks SKIP (not FAIL); exit code stays 0', async () => {
      const fake = await startFake({ ...fakeOpts, inject: { getbalance: () => ({ error: { code: -32601, message: 'Method not found' } }) } });
      const jsonPath = join(tmp, 'skip.json');
      const c = capture();
      const code = await main(['--only', 'a,b', '--json', jsonPath], envFor(fake), c);
      await fake.close();
      eq(code, 0);
      const rep = JSON.parse(readFileSync(jsonPath, 'utf8'));
      assert(rep.checks.every((r) => r.status === 'SKIP'), `statuses: ${rep.checks.map((r) => r.status)}`);
      eq(rep.summary.skip, 2);
      assert(/SKIP/.test(c.text()) && /no wallet/.test(c.text()), 'SKIP and its reason are printed');
    });

    // ---------------------------------------------------------------- part 3: the checks added for core 0.3 / backends 0.2 / cli 0.2 / node 0.1
    io.out('\nPart 3: the new checks (j-r) against the FAKE node, and a FAKE that makes each of them fail on purpose');
    const NEW = ['j', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 'r'];
    const runOnly = async (only, fakeOptions, extraArgs = [], extraEnv = {}) => {
      const fake = await startFake({ ...fakeOpts, ...fakeOptions });
      const jsonPath = join(tmp, `new-${only}-${Math.random().toString(36).slice(2)}.json`);
      const c = capture();
      const code = await main(['--only', only, '--json', jsonPath, ...extraArgs], { ...envFor(fake), ...extraEnv }, c);
      await fake.close();
      return { code, report: JSON.parse(readFileSync(jsonPath, 'utf8')), c, fake };
    };

    await test('new checks j-r each run on their own against the FAKE node: PASS, with numbered assertions and the documented skipped parts', async () => {
      for (const id of NEW) {
        if (id === 'q' && !cliBuilt) continue;
        if (id === 'r' && !nodePkg) continue;
        const { code, report, c, fake } = await runOnly(id, {});
        const r = report.checks[0];
        assert(code === 0 && r.status === 'PASS', `${id}: exit ${code}, status ${r.status}: ${r.error || JSON.stringify(r.failures.slice(0, 2))}`);
        assert(r.assertions.total >= 8, `${id}: only ${r.assertions.total} assertions`);
        noSecrets(fake, c.text());
        if (id === 'q') eq(r.skippedParts.length, 4, 'q: balance, build, sweep and payout are reported as skipped parts');
        if (id === 'q') assert(r.skippedParts.every((p) => /address index/.test(p.reason)), 'the skip reason says why (no address index in Core)');
      }
    });

    await test('new checks can be chosen by letter, number and name; --list shows all 18', async () => {
      const c = capture();
      eq(await main(['--list'], {}, c), 0);
      for (const name of ['subtract-fee-and-sweep', 'check-transaction-fee', 'multisig-inspection', 'file-formats-v2', 'backend-network-utxo-inputs', 'watch-and-reorg', 'genesis-hashes', 'cli-end-to-end', 'light-node-p2p']) assert(c.text().includes(name), `--list shows ${name}`);
      const { report } = await runOnly('j,12,genesis-hashes', {});
      eq(report.checks.map((r) => r.id).join(','), 'j,l,p');
    });

    // fault injection: each new check must FAIL (and only it) when the node misbehaves in the way that check looks for
    const bump = (v) => new Dec(koinuToDecimal(toKoinu(v) + 1n));
    const faults = [
      ['j', 'a node that reports an on-chain output different from the one the builder reported', () => { const sent = new Set(); return { inject: {
        sendrawtransaction: (p) => { sent.add(core.getTxid(core.decodeTransaction(p[0]))); return undefined; },
        getrawtransaction: (p) => { if (p[1] !== true && p[1] !== 1) return undefined; const r = fakeRef.handlers.getrawtransaction(p); if (sent.has(r.txid)) r.vout[0].value = bump(r.vout[0].value); return { result: r }; },
      } }; }, /on-chain vout|fee on chain|paid exactly|output total/],
      ['k', 'a node whose gettxout value disagrees with getrawtransaction', () => ({ inject: { gettxout: (p) => { const r = fakeRef.handlers.gettxout(p); if (r) r.value = bump(r.value); return { result: r }; } } }), /gettxout value equals getrawtransaction value/],
      ['l', 'a node whose signrawtransaction output has a damaged signature', () => ({ inject: { signrawtransaction: (p) => {
        const r = fakeRef.handlers.signrawtransaction(p);
        const tx = core.decodeTransaction(r.hex);
        const ss = Uint8Array.from(tx.inputs[0].scriptSig);
        if (ss.length > 20) ss[12] ^= 0x01;
        r.hex = core.encodeTransactionHex(core.withScriptSig(tx, 0, ss));
        return { result: r };
      } } }), /node partial|scriptSig the node produced/],
      ['m', 'a node whose createmultisig returns another address', () => ({ inject: { createmultisig: (p) => { const r = fakeRef.handlers.createmultisig(p); return { result: { ...r, address: keyOf().address } }; } } }), /descriptor: address equals/],
      ['n', 'a node whose gettxout never finds anything', () => ({ inject: { gettxout: () => ({ result: null }) } }), /unspent/],
      ['o', 'a node whose invalidateblock does nothing', () => ({ inject: { invalidateblock: (p) => (/^0+$/.test(p[0]) ? undefined : { result: null }) } }), /invalidateblock removed the block/],
      ['p', 'a node whose genesis header has another merkle root', () => ({ inject: { getblockheader: (p) => { const r = fakeRef.handlers.getblockheader(p); if (r.height === 0) r.merkleroot = '11'.repeat(32); return { result: r }; } } }), /genesis merkle root/],
      ['q', 'a node that refuses every sendrawtransaction', () => ({ inject: { sendrawtransaction: () => ({ error: { code: -26, message: '64: FAKE refusal' } }) } }), /broadcast --broadcast: exit code 0/],
    ];
    let fakeRef = null;
    for (const [id, what, make, labelRe] of faults) {
      if (id === 'q' && !cliBuilt) continue;
      await test(`fault: check ${id} FAILS (exit 1, only that check) with ${what}`, async () => {
        const fake = await startFake({ ...fakeOpts, ...make() });
        fakeRef = fake;
        const jsonPath = join(tmp, `fault-${id}.json`);
        const c = capture();
        const code = await main(['--only', id, '--json', jsonPath], envFor(fake), c);
        await fake.close();
        const r = JSON.parse(readFileSync(jsonPath, 'utf8')).checks[0];
        eq(code, 1, 'exit code');
        eq(r.status, 'FAIL', 'status');
        assert(r.failures.some((f) => labelRe.test(f.label)) || labelRe.test(r.error || ''), `the failure names the right assertion: ${JSON.stringify(r.failures.map((f) => f.label))} / ${r.error}`);
        noSecrets(fake, c.text());
        if (id === 'l') {
          const detail = r.failures.map((f) => f.detail || '').join('\n');
          assert(/scriptSig \(\d+ bytes\):/.test(detail) && /redeemScript/.test(detail) && /inspectMultisigInput/.test(detail), `the multisig failure carries the diagnostic (pushes, redeem script, DogeJS reading): ${detail.slice(0, 300)}`);
        }
      });
    }
    if (nodePkg) {
      await test('fault: check r FAILS when the P2P peer serves a header with a broken proof of work, and says why (peer closed / banned)', async () => {
        const { code, report, c } = await runOnly('r', { p2p: { corruptAt: 12 } });
        eq(code, 1);
        const r = report.checks[0];
        eq(r.status, 'FAIL');
        const text = JSON.stringify(r.failures);
        assert(/syncs the headers/.test(text) && /peer closed|banned|errors/.test(text), `reason is reported: ${text.slice(0, 300)}`);
        assert(c.text().includes('FAIL'), 'FAIL printed');
      });
    }

    await test('skipped parts: no invalidateblock RPC makes only the reorg part of check o skip (check passes, part reported)', async () => {
      const { code, report, c } = await runOnly('o', { reorgRpcs: false });
      eq(code, 0);
      const r = report.checks[0];
      eq(r.status, 'PASS');
      eq(r.skippedParts.length, 1);
      assert(/invalidateblock/.test(r.skippedParts[0].reason) && /blockchain.cpp:1887/.test(r.skippedParts[0].reason), 'reason cites the RPC and the Core source line');
      assert(/part\(s\) skipped/.test(c.text()), 'the console line says parts were skipped');
      eq(report.summary.skippedParts, 1, 'summary counts skipped parts');
    });

    await test('SKIP paths: CLI not built, light node unreachable / not importable / not loopback, no wallet (exit stays 0)', async () => {
      let x = await runOnly('q', {}, ['--cli', join(tmp, 'no-such-cli.mjs')]);
      eq(x.code, 0);
      eq(x.report.checks[0].status, 'SKIP');
      assert(/was not found/.test(x.report.checks[0].error), x.report.checks[0].error);
      x = await runOnly('r', { p2p: false }, ['--p2p', '127.0.0.1:1']);
      eq(x.code, 0);
      eq(x.report.checks[0].status, 'SKIP');
      assert(/nothing accepts P2P connections/.test(x.report.checks[0].error) && /listen=1/.test(x.report.checks[0].error) && /18444/.test(x.report.checks[0].error), x.report.checks[0].error);
      x = await runOnly('r', {}, ['--p2p', '10.1.2.3:18444']);
      eq(x.report.checks[0].status, 'SKIP');
      assert(/loopback/.test(x.report.checks[0].error), x.report.checks[0].error);
      x = await runOnly('r', {}, ['--node-dist', join(tmp, 'no-such-node.mjs')]);
      eq(x.report.checks[0].status, 'SKIP');
      assert(/cannot be imported/.test(x.report.checks[0].error), x.report.checks[0].error);
      x = await runOnly('r', {}, ['--p2p', 'garbage']);
      eq(x.report.checks[0].status, 'SKIP');
      for (const id of ['j', 'k', 'l', 'm', 'n', 'o']) {
        const y = await runOnly(id, { inject: { getbalance: () => ({ error: { code: -32601, message: 'Method not found' } }) } });
        eq(y.code, 0, `${id}: exit 0 without a wallet`);
        eq(y.report.checks[0].status, 'SKIP', `${id}: SKIP without a wallet`);
      }
    });

    await test('safety still holds with the new checks: a node that reports chain "main" is refused after exactly one request, whatever --only says', async () => {
      for (const only of ['j', 'q', 'r', 'o']) {
        const fake = await startFake({ ...fakeOpts, chain: 'main' });
        const c = capture();
        eq(await main(['--only', only, '--p2p', `127.0.0.1:${fake.p2p ? fake.p2p.port : 1}`], envFor(fake), c), 2, `${only}: exit 2`);
        eq(JSON.stringify(fake.state.requests), JSON.stringify(['getblockchaininfo']), `${only}: only getblockchaininfo was sent`);
        if (fake.p2p) eq(fake.p2p.state.connections, 0, `${only}: the light node never connected to a P2P peer`);
        await fake.close();
      }
      // regtest by name, wrong genesis: same
      const f2 = await startFake({ ...fakeOpts, genesis: '11'.repeat(32) });
      eq(await main(['--only', 'r'], envFor(f2), capture()), 2);
      eq(f2.state.requests.length, 2, 'two requests (getblockchaininfo, getblockhash) then refusal');
      await f2.close();
    });

    if (cliBuilt) {
      await test('the CLI check keeps secrets off the command line: no argv entry holds the RPC password, user:password or a WIF; the login travels in the environment', async () => {
        const log = join(tmp, 'argv.log');
        const stub = join(tmp, 'stub-cli.mjs');
        writeFileSync(stub, `import { appendFileSync } from 'node:fs';\nimport { pathToFileURL } from 'node:url';\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env) }) + '\\n');\nprocess.argv[1] = ${JSON.stringify(DEFAULT_CLI)};\nawait import(pathToFileURL(${JSON.stringify(DEFAULT_CLI)}).href);\n`);
        const { code, report, fake } = await runOnly('q', {}, ['--cli', stub]);
        assert(code === 0 && report.checks[0].status === 'PASS', `q through the argv-logging stub: exit ${code}, ${report.checks[0].status} ${report.checks[0].error || JSON.stringify(report.checks[0].failures.slice(0, 2))}`);
        const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        assert(lines.length >= 15, `the stub saw ${lines.length} CLI runs`);
        for (const { argv, env } of lines) {
          const joined = argv.join(' ');
          assert(!joined.includes(fake.password) && !joined.includes(fake.user + ':'), `argv holds no login: ${joined.slice(0, 120)}`);
          assert(!/\b[cQ9][1-9A-HJ-NP-Za-km-z]{50,51}\b/.test(joined), `argv holds no WIF: ${joined.slice(0, 120)}`);
          assert(!argv.some((a) => a === '--password' || a === '--wif' || a === '--rpc-password'), 'no secret flags');
          assert(env.includes('DOGEJS_RPC_AUTH'), 'the login is in the child environment');
        }
        assert(lines.some((l) => l.argv.includes('--rpc-auth-env')), '--rpc-auth-env is used');
        assert(lines.some((l) => l.argv.includes('--key-env')), '--key-env is used');
      });
    }

    await test('report output: console summary lists skipped parts and per-check lines; JSON report has skippedParts for every check', async () => {
      const { report, c } = await runOnly('o,p', { reorgRpcs: false });
      assert(report.checks.every((r) => Array.isArray(r.skippedParts)), 'skippedParts present');
      assert(/==== summary ====/.test(c.text()) && /PASS\s+o\/15/.test(c.text()) && /skipped parts 1/.test(c.text()), 'summary text');
      assert(/skipped part: reorg/.test(c.text()), 'per-check skipped part line');
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  io.out(`\nSELF-TEST ${failed.length === 0 ? 'PASSED' : 'FAILED'}: ${results.length - failed.length}/${results.length} self-tests ok.`);
  io.out('Reminder: a passing self-test proves that the harness logic runs against a FAKE node. It does not prove that DogeJS agrees with Dogecoin Core; only a real regtest run can.');
  return failed.length === 0 ? 0 : 1;
}
