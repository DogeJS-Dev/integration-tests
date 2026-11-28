// Check q: the BUILT command-line tool (node_modules/@dogejs/cli/dist/cli.mjs) against the regtest node, as a child process.
// Secrets never go on the command line: the RPC login and the keys are passed through the child's environment.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KOINU, short, sleep, toHex, toKoinu } from './util.mjs';

const doge = (n) => BigInt(n) * KOINU;
export const DEFAULT_CLI = fileURLToPath(new URL('../../node_modules/@dogejs/cli/dist/cli.mjs', import.meta.url));

/** Runs the CLI. Returns {code, signal, stdout, stderr, json}. `env` is the WHOLE environment of the child (nothing is inherited). */
export function runCli(cliPath, args, { env, timeoutMs = 90_000 }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr: `${stderr}\nspawn error: ${e.message}`, json: null, timedOut });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, json: parseJsonOut(stdout), timedOut });
    });
  });
}

/** `--json` output: one pretty-printed object, or one object per line (watch). Returns the object, or the array of lines' objects. */
export function parseJsonOut(text) {
  const s = text.trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    const items = [];
    for (const line of s.split('\n')) {
      try {
        items.push(JSON.parse(line));
      } catch {
        return null;
      }
    }
    return items;
  }
}

export async function checkQ(t, ctx) {
  const { rpc, core } = ctx;
  const net = core.regtest;
  const cliPath = ctx.opts.cli || DEFAULT_CLI;
  if (!existsSync(cliPath)) t.skip(`the built command-line tool was not found at ${cliPath}. Run npm install, or pass --cli <path>.`);
  await ctx.ensureFunds(doge(100));
  const { url, user, password } = ctx.opts.conn;
  const dir = mkdtempSync(join(tmpdir(), 'dogejs-cli-'));
  const secrets = [password, `${user}:${password}`];
  const baseEnv = { PATH: process.env.PATH || '', NO_COLOR: '1', DOGEJS_ASCII: '1', DOGEJS_RPC_AUTH: `${user}:${password}` };
  const rpcArgs = ['--rpc', url, '--rpc-auth-env', 'DOGEJS_RPC_AUTH'];
  const regtest = ['--network', 'regtest'];
  const keyEnv = {}; // name -> wif, passed only through the child's environment
  const run = async (args, { keys = [], timeoutMs } = {}) => {
    const env = { ...baseEnv };
    for (const k of keys) env[k] = keyEnv[k];
    const r = await runCli(cliPath, args, { env, timeoutMs });
    // no secret may appear in anything the tool prints
    const all = `${r.stdout}\n${r.stderr}`;
    for (const s of [...secrets, ...Object.values(keyEnv)]) if (s && all.includes(s)) t.ok(false, `CLI hygiene: "${args[0]}" printed a secret (RPC login or key)`, 'a secret value appears in the output of the command');
    return r;
  };
  const describe = (r) => `exit ${r.code}${r.timedOut ? ' (timed out)' : ''}\n          stdout: ${short(r.stdout.trim().replace(/\s+/g, ' '), 200)}\n          stderr: ${short(r.stderr.trim().replace(/\s+/g, ' '), 200)}`;
  const must = (r, label, code = 0) => t.ok(r.code === code, `${label}: exit code ${code}`, () => describe(r));
  const newKeyEnv = (name) => {
    const k = ctx.newKey();
    keyEnv[name] = k.wif;
    return k;
  };

  try {
    const dest = await ctx.sink();

    // --- 0. the tool agrees with the node about regtest addresses
    {
      const ok = await run(['address', 'check', dest, ...regtest, '--json']);
      must(ok, 'address check (node address, --network regtest)');
      t.ok(ok.json && ok.json.valid === true, 'address check: the node wallet address is valid on regtest', () => describe(ok));
      const wrong = await run(['address', 'check', dest, '--network', 'mainnet', '--json']);
      t.ok(wrong.code === 1 && wrong.json && wrong.json.valid === false, 'address check: the same address is not valid on mainnet (exit 1)', () => describe(wrong));
    }

    // --- 1. commands that need an address index: Core has none, so with --rpc alone they must refuse cleanly
    const probeAddr = ctx.newKey().address;
    for (const [name, args, keys] of [
      ['balance', ['balance', probeAddr, ...regtest, ...rpcArgs], []],
      ['build', ['build', '--from', probeAddr, '--to', `${dest}:1`, ...regtest, ...rpcArgs], []],
      ['sweep', ['sweep', '--to', dest, '--key-env', 'DOGEJS_KEY_SWEEP', ...regtest, ...rpcArgs], ['DOGEJS_KEY_SWEEP']],
      ['payout', ['payout', '--csv', join(dir, 'none.csv'), '--key-env', 'DOGEJS_KEY_SWEEP', ...regtest, ...rpcArgs], ['DOGEJS_KEY_SWEEP']],
    ]) {
      if (keys.length) newKeyEnv(keys[0]);
      if (name === 'payout') writeFileSync(join(dir, 'none.csv'), `address,amount\n${dest},1\n${probeAddr},1\n`);
      const r = await run(args, { keys });
      t.ok(r.code === 2 && /address history|address index|--esplora/i.test(`${r.stdout}${r.stderr}`), `${name}: with --rpc alone the CLI refuses cleanly (exit 2, says it needs --esplora / an address index)`, () => describe(r));
      t.skipPart(`CLI ${name}${name === 'payout' ? ' (two rows, then --resume)' : ''}`, 'needs an address index (--esplora) and Core has none: the CLI refuses --rpc alone with exit 2 (cli/src/backends.ts, needs.addressIndex). Gap: test it against electrs-doge.');
    }

    // --- 2. sign -> broadcast with a file made by core
    const k1 = newKeyEnv('DOGEJS_KEY_1');
    const mkFile = async (key, amount, outputs) => {
      const { utxo } = await ctx.fundWithPrev(key.address, amount);
      const built = core.buildTransaction({ network: net, utxos: [utxo], outputs, changeAddress: ctx.newKey().address, requirePrevTx: true });
      const file = core.createTxFile({ network: net, tx: built.tx, prevouts: built.prevouts, changeIndex: built.changeIndex, requirePrevTx: true });
      return { utxo, built, file };
    };
    {
      const { utxo, built, file } = await mkFile(k1, doge(12), [{ address: dest, value: doge(3) }]);
      const unsignedPath = join(dir, 'unsigned.json');
      writeFileSync(unsignedPath, core.serializeTxFile(file));
      const dec = await run(['decode', unsignedPath, '--json']);
      must(dec, 'decode (unsigned v2 file written by core)');
      const signedPath = join(dir, 'signed.json');
      const sg = await run(['sign', unsignedPath, '--key-env', 'DOGEJS_KEY_1', '--out', signedPath, ...regtest, '--json'], { keys: ['DOGEJS_KEY_1'] });
      must(sg, 'sign');
      if (sg.code === 0 && existsSync(signedPath)) {
        const sf = core.parseTxFile(readFileSync(signedPath, 'utf8'), { network: net, requirePrevTx: true });
        t.eq(sf.state, 'signed', 'sign: the output file is a fully signed v2 file');
        const mine = core.signInputs(built.tx, built.prevouts, [k1.wif]);
        t.eq(core.encodeTransactionHex(sf.tx), core.encodeTransactionHex(mine), "sign: the CLI's signature is byte-identical to core's own signInputs (RFC 6979)");
        const txid = core.getTxid(sf.tx);
        // dry run first
        const dry = await run(['broadcast', signedPath, ...regtest, ...rpcArgs, '--json']);
        must(dry, 'broadcast (dry run)');
        t.ok(dry.json && dry.json.broadcast === false && dry.json.txid === txid, 'broadcast dry run: reports broadcast:false and the txid', () => describe(dry));
        t.ok(!(await rpc.call('getrawmempool')).includes(txid), 'broadcast dry run: nothing reached the node mempool');
        // a wrong --network is refused before anything is sent
        const wrongNet = await run(['broadcast', signedPath, '--network', 'mainnet', ...rpcArgs, '--broadcast', '--json']);
        t.ok(wrongNet.code !== 0 && !(await rpc.call('getrawmempool')).includes(txid), 'broadcast --network mainnet on a regtest file is refused and nothing is sent', () => describe(wrongNet));
        const send = await run(['broadcast', signedPath, ...regtest, ...rpcArgs, '--broadcast', '--json']);
        must(send, 'broadcast --broadcast');
        t.ok(send.json && send.json.broadcast === true && send.json.txid === txid, 'broadcast: reports broadcast:true and the txid', () => describe(send));
        t.ok((await rpc.call('getrawmempool')).includes(txid), 'broadcast: the node mempool has the transaction');
        await ctx.mine(1);
        const conf = await ctx.txVerbose(txid);
        t.ok(conf.confirmations >= 1, 'broadcast: confirmed after one block', `confirmations=${conf.confirmations}`);
        sf.summary.outputs.forEach((o, i) => t.eq(toKoinu(conf.vout[i].value), BigInt(o.valueKoinu), `broadcast: confirmed output ${i} equals the file summary`));
        t.eq((await ctx.nodeMoney(conf.hex)).fee, built.fee, 'broadcast: confirmed fee equals the fee in the file');
        // the same input again: the CLI must see it is spent and send nothing
        const conflict = core.buildTransaction({ network: net, utxos: [utxo], outputs: [{ address: dest, value: doge(4) }], changeAddress: ctx.newKey().address, requirePrevTx: true });
        const cf = core.createTxFile({ network: net, tx: conflict.tx, prevouts: conflict.prevouts, changeIndex: conflict.changeIndex, requirePrevTx: true });
        const cu = join(dir, 'conflict-unsigned.json');
        const cs = join(dir, 'conflict-signed.json');
        writeFileSync(cu, core.serializeTxFile(cf));
        const csg = await run(['sign', cu, '--key-env', 'DOGEJS_KEY_1', '--out', cs, ...regtest, '--json'], { keys: ['DOGEJS_KEY_1'] });
        must(csg, 'sign (conflicting file)');
        if (csg.code === 0) {
          const cid = core.getTxid(core.parseTxFile(readFileSync(cs, 'utf8'), { network: net }).tx);
          const cb = await run(['broadcast', cs, ...regtest, ...rpcArgs, '--broadcast', '--json']);
          t.ok(cb.code !== 0, `broadcast of a double spend: refused (exit ${cb.code}, not 0)`, () => describe(cb));
          t.ok(!(await rpc.call('getrawmempool')).includes(cid), 'broadcast of a double spend: nothing reached the node');
          const said = short(`${cb.json && cb.json.error ? cb.json.error.message : cb.stderr}`.replace(/\s+/g, ' '), 140);
          t.note(`double spend: exit ${cb.code}, message: ${said}`);
          if (cb.code !== 3) t.warn(`the CLI did not refuse the double spend by itself (exit ${cb.code}, expected 3 INPUT_SPENT): cli/src/send.ts checkInputsUnspent only refuses when the backend says WHO spent the output (spentBy), and Core never does. The node's own rejection stopped it (${said}).`);
        }
      }
    }

    // --- 3. multisig create / sign / combine, then broadcast and watch --txid
    {
      const keys = [ctx.newKey(), ctx.newKey(), ctx.newKey()];
      keys.forEach((k, i) => (keyEnv[`DOGEJS_MS_${i}`] = k.wif));
      const pubArgs = keys.flatMap((k) => ['--pubkey', toHex(k.pub)]);
      const dpath = join(dir, 'team.multisig.json');
      const cr = await run(['multisig', 'create', '--m', '2', ...pubArgs, '--out', dpath, ...regtest, '--json']);
      must(cr, 'multisig create');
      const cm = await rpc.call('createmultisig', [2, keys.map((k) => toHex(k.pub))]);
      t.ok(cr.json && cr.json.address === cm.address && cr.json.redeemScript === cm.redeemScript, 'multisig create: address and redeem script equal the node createmultisig', () => describe(cr));
      if (existsSync(dpath)) {
        const d = core.parseMultisigDescriptor(readFileSync(dpath, 'utf8'), { network: net });
        t.eq(d.address, cm.address, 'multisig create: the descriptor file (read by core) has the node address');
      }
      const sorted = [...keys].sort((a, b) => Buffer.compare(Buffer.from(a.pub), Buffer.from(b.pub)));
      const cs = await run(['multisig', 'create', '--m', '2', '--sort', ...[...keys].reverse().flatMap((k) => ['--pubkey', toHex(k.pub)]), '--out', join(dir, 'sorted.multisig.json'), ...regtest, '--json']);
      const cms = await rpc.call('createmultisig', [2, sorted.map((k) => toHex(k.pub))]);
      t.ok(cs.json && cs.json.address === cms.address, 'multisig create --sort: the address equals the node address for the BIP67-sorted keys', () => describe(cs));

      const desc = core.parseMultisigDescriptor(readFileSync(dpath, 'utf8'), { network: net });
      const { utxo } = await ctx.fundWithPrev(desc.address, doge(10), { redeemScript: desc.redeemScript });
      const built = core.buildTransaction({ network: net, utxos: [utxo], outputs: [{ address: dest, value: doge(2) }], changeAddress: ctx.newKey().address, requirePrevTx: true });
      const file = core.createTxFile({ network: net, tx: built.tx, prevouts: built.prevouts, changeIndex: built.changeIndex, requirePrevTx: true });
      const up = join(dir, 'ms-unsigned.json');
      writeFileSync(up, core.serializeTxFile(file));
      const s0 = join(dir, 'ms-s0.json');
      const s2 = join(dir, 'ms-s2.json');
      const r0 = await run(['multisig', 'sign', up, '--key-env', 'DOGEJS_MS_0', '--out', s0, ...regtest, '--json'], { keys: ['DOGEJS_MS_0'] });
      const r2 = await run(['multisig', 'sign', up, '--key-env', 'DOGEJS_MS_2', '--out', s2, ...regtest, '--json'], { keys: ['DOGEJS_MS_2'] });
      must(r0, 'multisig sign (key 0)');
      must(r2, 'multisig sign (key 2)');
      const combined = join(dir, 'ms-combined.json');
      const cb = await run(['multisig', 'combine', s0, s2, '--out', combined, ...regtest, '--json']);
      must(cb, 'multisig combine');
      const seq = join(dir, 'ms-seq.json');
      const rs = await run(['multisig', 'sign', s0, '--key-env', 'DOGEJS_MS_2', '--out', seq, ...regtest, '--json'], { keys: ['DOGEJS_MS_2'] });
      must(rs, 'multisig sign (key 2 after key 0)');
      if (cb.code === 0 && rs.code === 0) {
        const fc = core.parseTxFile(readFileSync(combined, 'utf8'), { network: net, requirePrevTx: true });
        const fs = core.parseTxFile(readFileSync(seq, 'utf8'), { network: net, requirePrevTx: true });
        t.eq(fc.state, 'signed', 'multisig combine: the combined file is fully signed');
        t.eq(core.encodeTransactionHex(fc.tx), core.encodeTransactionHex(fs.tx), 'multisig: combining two copies equals signing one after the other (byte for byte)');
        const prev = { txid: utxo.txid, vout: utxo.vout, scriptPubKey: toHex(desc.scriptPubKey), redeemScript: toHex(desc.redeemScript), amount: `${utxo.value / KOINU}.${(utxo.value % KOINU).toString().padStart(8, '0')}` };
        const nodeFull = await rpc.call('signrawtransaction', [core.encodeTransactionHex(file.unsignedTx), [prev], [keys[0].wif, keys[2].wif]]);
        t.eq(core.encodeTransactionHex(fc.tx), nodeFull.hex, "multisig: the CLI's combined transaction equals the node's own signing with the same two keys");
        const txid = core.getTxid(fc.tx);
        const send = await run(['broadcast', combined, ...regtest, ...rpcArgs, '--broadcast', '--json']);
        must(send, 'broadcast (multisig)');
        // watch --txid started before the block is mined
        const watching = run(['watch', '--txid', txid, ...regtest, ...rpcArgs, '--confirmations', '1', '--poll', '1', '--timeout', '60', '--json'], { timeoutMs: 90_000 });
        await sleep(2500);
        await ctx.mine(1);
        const w = await watching;
        must(w, 'watch --txid');
        const lines = Array.isArray(w.json) ? w.json : w.json ? [w.json] : [];
        const last = lines[lines.length - 1];
        t.ok(last && last.ok === true && last.result === 'confirmed' && last.txid === txid, 'watch --txid: the last JSON line says confirmed for this txid', () => describe(w));
        t.ok(lines.some((l) => l.event === 'seen'), 'watch --txid: a "seen" event was printed', () => describe(w));
        t.ok((await ctx.txVerbose(txid)).confirmations >= 1, 'multisig: the transaction is confirmed on the node');
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
