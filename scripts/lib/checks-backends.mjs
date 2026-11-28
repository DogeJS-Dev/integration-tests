// Checks n-p: what backends 0.2 added (network check, getUtxo, transaction inputs, transaction watching, reorgs)
// and the genesis hash that core, backends and the node must agree on.
import { RpcError } from './rpc.mjs';
import { KOINU, fromHex, short, sleep, toHex, toKoinu, waitUntil } from './util.mjs';

const doge = (n) => BigInt(n) * KOINU;
const isBackendErr = (backends, e) => backends.isBackendError(e);

async function rejects(fn) {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  return null;
}

const REGTEST_GENESIS_FIELDS = {
  // CreateGenesisBlock(1296688602, 2, 0x207fffff, 1, 88 * COIN), src/chainparams.cpp:446; merkle root asserted at :451
  time: 1296688602,
  nonce: 2,
  bits: '207fffff',
  version: 1,
  merkleroot: '5b2a3f53f605d62c53e62932dac6925e3d74afa5a4b459745c36d42d0ed26a69',
};

// ---------------------------------------------------------------------------------------------------------------
// n / 14: CoreRpcBackend (backends 0.2): getNetwork, assertNetwork, getUtxo, transaction inputs
export async function checkN(t, ctx) {
  const { rpc, core, backends } = ctx;
  const net = core.regtest;
  await ctx.ensureFunds(doge(100));
  const { url, user, password } = ctx.opts.conn;
  const mk = (extra = {}) => new backends.CoreRpcBackend({ url, username: user, password, timeoutMs: 20_000, name: 'regtest-node', ...extra });
  const be = mk();

  t.eq(be.capabilities.getNetwork, true, 'capabilities.getNetwork is true');
  t.eq(be.capabilities.getUtxo, true, 'capabilities.getUtxo is true');

  // --- network
  t.eq(await be.getNetwork(), 'regtest', 'getNetwork() returns "regtest" (getblockhash 0 compared with the embedded genesis hashes, cross-checked with getblockchaininfo.chain)');
  t.eq(await rejects(() => backends.assertNetwork(be, 'regtest')), null, 'assertNetwork(backend, "regtest") passes');
  for (const wrong of ['mainnet', 'testnet']) {
    const e = await rejects(() => backends.assertNetwork(be, wrong));
    t.ok(e !== null && isBackendErr(backends, e) && e.code === 'WRONG_NETWORK', `assertNetwork(backend, "${wrong}") is refused with WRONG_NETWORK (got ${e && (e.code || e.name)}: ${e && short(e.message, 60)})`);
    if (e) t.ok(!String(e.message).includes(password) && !String(e.message).includes(url), `the WRONG_NETWORK message for "${wrong}" contains no credentials or URL`);
  }

  // --- getUtxo
  const key = ctx.newKey();
  const { utxo, rawHex } = await ctx.fund(key.address, doge(4));
  const direct = await ctx.txVerbose(utxo.txid);
  const hdr = await rpc.call('getblockheader', [direct.blockhash, true]);
  const gt = await rpc.call('gettxout', [utxo.txid, utxo.vout]);
  const live = await be.getUtxo(utxo.txid, utxo.vout);
  t.eq(live.state, 'unspent', 'getUtxo of an unspent confirmed output: state "unspent"');
  if (live.state === 'unspent') {
    const u = live.utxo;
    t.ok(u.txid === utxo.txid && u.vout === utxo.vout, 'unspent: txid and vout are the ones asked for');
    t.eq(u.valueKoinu, toKoinu(gt.value), 'unspent: value equals gettxout (exact koinu)');
    t.eq(u.status.confirmed, true, 'unspent: status.confirmed');
    t.eq(u.status.blockHeight, hdr.height, 'unspent: blockHeight equals getblockheader.height of the confirming block');
    t.eq(u.scriptPubKeyHex, gt.scriptPubKey.hex, 'unspent: scriptPubKeyHex equals gettxout');
    t.eq(u.address, key.address, 'unspent: address equals the funded address');
    t.ok(u.coinbase === false || u.coinbase === undefined, 'unspent: not flagged as coinbase');
  }
  // unconfirmed output (mempool)
  {
    const k2 = ctx.newKey();
    const txid = await rpc.call('sendtoaddress', [k2.address, '2.00000000']);
    const pend = await ctx.txVerbose(txid);
    const vo = pend.vout.find((o) => (o.scriptPubKey.addresses || []).includes(k2.address));
    const r = await be.getUtxo(txid, vo.n);
    t.ok(r.state === 'unspent' && r.utxo.status.confirmed === false, 'a mempool output is "unspent" with status.confirmed false', JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
    await ctx.mine(1);
  }
  // coinbase output: look for a mature coinbase output the wallet owns
  {
    let found = null;
    for (const lu of (await rpc.call('listunspent', [1])).slice(0, 12)) {
      const o = await rpc.call('gettxout', [lu.txid, lu.vout]);
      if (o && o.coinbase === true) {
        found = { ...lu, value: toKoinu(o.value) };
        break;
      }
    }
    if (found) {
      const r = await be.getUtxo(found.txid, found.vout);
      t.ok(r.state === 'unspent' && r.utxo.coinbase === true && r.utxo.valueKoinu === found.value, 'a coinbase output is "unspent" with coinbase true and the exact value', JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
    } else t.note('no coinbase output among the first 12 wallet outputs; the coinbase flag of getUtxo was not exercised');
  }
  // spent: in the mempool, then confirmed
  const dest = await ctx.sink();
  const built = core.buildTransaction({ network: net, utxos: [{ ...utxo, prevTxHex: rawHex }], outputs: [{ address: dest, value: doge(1) }], changeAddress: ctx.newKey().address, requirePrevTx: true });
  const signed = core.signInputs(built.tx, built.prevouts, [key.wif]);
  const spendHex = core.encodeTransactionHex(signed);
  const spendTxid = await rpc.call('sendrawtransaction', [spendHex]);
  const s1 = await be.getUtxo(utxo.txid, utxo.vout);
  t.eq(s1.state, 'spent', 'an output spent by a mempool transaction is "spent"');
  t.ok(s1.state !== 'spent' || s1.spentBy === undefined, 'Core cannot say who spent it: spentBy is undefined (the node reports no spending transaction)');
  await ctx.mine(1);
  const s2 = await be.getUtxo(utxo.txid, utxo.vout);
  t.eq(s2.state, 'spent', 'an output spent by a confirmed transaction is "spent" (needs txindex=1 to tell it from "never existed")');
  if (s2.state === 'unknown') t.note(`getUtxo said unknown: ${s2.reason} (start the node with txindex=1)`);
  // the change output of that spend is unspent
  const ch = await be.getUtxo(spendTxid, built.changeIndex);
  t.ok(ch.state === 'unspent' && ch.utxo.valueKoinu === built.tx.outputs[built.changeIndex].value, 'the change output of the spend is "unspent" with the built value');
  // never existed
  const ghost = await be.getUtxo('ab'.repeat(32), 0);
  t.ok(ghost.state === 'unknown' && typeof ghost.reason === 'string' && ghost.reason.length > 0, 'a never-existing outpoint is "unknown" with a reason (never guessed as spent)', JSON.stringify(ghost));
  const beyond = await be.getUtxo(spendTxid, 99);
  t.eq(beyond.state, 'unknown', 'an existing transaction but a vout beyond its outputs is "unknown"');
  const e1 = await rejects(() => be.getUtxo('xyz', 0));
  t.ok(e1 !== null, 'getUtxo rejects a malformed txid before any request', e1 ? '' : 'it did not throw');

  // --- transactions with inputs
  {
    const tx = await be.getTransaction(spendTxid);
    const raw = await ctx.txVerbose(spendTxid);
    t.ok(tx !== null && Array.isArray(tx.inputs), 'getTransaction returns an inputs array');
    if (tx && tx.inputs) {
      t.eq(tx.inputs.length, raw.vin.length, 'inputs: count equals getrawtransaction vin');
      raw.vin.forEach((v, i) => {
        const inp = tx.inputs[i];
        t.ok(inp.txid === v.txid && inp.vout === v.vout, `inputs[${i}]: txid and vout equal vin`, `${inp.txid}:${inp.vout} vs ${v.txid}:${v.vout}`);
        t.eq(inp.sequence, v.sequence, `inputs[${i}]: sequence equals vin`);
        t.eq(inp.coinbase, false, `inputs[${i}]: not a coinbase input`);
        t.eq(inp.prevout, undefined, `inputs[${i}]: Core's getrawtransaction gives no prevout, so none is invented`);
      });
      t.eq(tx.feeKoinu, undefined, 'a Core transaction has no feeKoinu (Core does not report it)');
    }
    // coinbase transaction of the tip block
    const tipHash = await rpc.call('getbestblockhash');
    const block = await rpc.call('getblock', [tipHash, true]);
    const cbTxid = block.tx[0];
    const cbRaw = await ctx.txVerbose(cbTxid);
    const cb = await be.getTransaction(cbTxid);
    t.ok(cbRaw.vin[0].coinbase !== undefined && cbRaw.vin[0].txid === undefined, 'node: a coinbase vin has "coinbase" and no txid (src/rpc/rawtransaction.cpp:72-96)');
    t.ok(cb !== null && cb.inputs && cb.inputs.length === 1 && cb.inputs[0].coinbase === true, 'a coinbase transaction has one input flagged coinbase', cb ? JSON.stringify(cb.inputs, (_k, v) => (typeof v === 'bigint' ? String(v) : v)) : 'null');
    if (cb && cb.inputs && cb.inputs[0]) t.ok(cb.inputs[0].txid === '00'.repeat(32) && cb.inputs[0].vout === 0xffffffff, 'the coinbase input uses the null outpoint (64 zeros, 0xffffffff)');
    // requireInputs
    const strict = mk({ requireInputs: true });
    const st = await strict.getTransaction(spendTxid);
    t.ok(st !== null && st.inputs && st.inputs.length === raw.vin.length, 'requireInputs: true still works against a real node (vin is always present)');
  }
}

// ---------------------------------------------------------------------------------------------------------------
// o / 15: watching a sent transaction through confirmation and through a reorg
export async function checkO(t, ctx) {
  const watchers = [];
  try {
    await checkOBody(t, ctx, watchers);
  } finally {
    // Whatever happened (a failed assertion, an RPC error), no watcher may keep polling: it would keep the process alive.
    for (const w of watchers) {
      w.stop();
      await w.done;
    }
  }
}

async function checkOBody(t, ctx, watchers) {
  const { rpc, core, backends } = ctx;
  await ctx.ensureFunds(doge(100));
  const { url, user, password } = ctx.opts.conn;
  const be = new backends.CoreRpcBackend({ url, username: user, password, timeoutMs: 20_000, name: 'regtest-node' });
  const pollSeconds = ctx.opts.watchPollSeconds ?? 0.5;
  const sink = await ctx.sink();

  const follow = (txid, confirmations) => {
    const events = [];
    const w = backends.watchTransaction(be, { txid, confirmations, pollSeconds, pauseWhenHidden: false });
    watchers.push(w);
    for (const type of ['seen', 'confirmation', 'confirmed', 'reorged', 'error']) w.on(type, (detail) => events.push({ type, detail }));
    return { w, events, count: (type) => events.filter((e) => e.type === type).length, last: (type) => [...events].reverse().find((e) => e.type === type) };
  };
  const eventsText = (f) => f.events.map((e) => `${e.type}${e.detail && e.detail.confirmations !== undefined ? `(${e.detail.confirmations})` : ''}${e.detail && e.detail.reason ? `[${e.detail.reason}]` : ''}`).join(', ') || 'no events';

  // --- 1. mempool -> 1 -> 2 -> 3 confirmations
  {
    const label = 'confirmation';
    const txid = await rpc.call('sendtoaddress', [sink, '1.00000000']);
    const f = follow(txid, 3);
    const seen = await waitUntil(() => f.count('seen') > 0, 15_000, 50);
    t.ok(!!seen, `${label}: "seen" fires for a transaction in the mempool`, () => `events: ${eventsText(f)}`);
    if (seen) {
      const s = f.last('seen').detail;
      t.eq(s.confirmations, 0, `${label}: seen with 0 confirmations`);
      t.eq(s.transaction.status.confirmed, false, `${label}: seen transaction is unconfirmed`);
    }
    await ctx.mine(1);
    t.ok(!!(await waitUntil(() => f.events.some((e) => e.type === 'confirmation' && e.detail.confirmations === 1), 15_000, 50)), `${label}: "confirmation" with 1 confirmation after one block`, () => `events: ${eventsText(f)}`);
    await ctx.mine(1);
    t.ok(!!(await waitUntil(() => f.events.some((e) => e.type === 'confirmation' && e.detail.confirmations === 2), 15_000, 50)), `${label}: "confirmation" with 2 confirmations after two blocks`, () => `events: ${eventsText(f)}`);
    t.eq(f.count('confirmed'), 0, `${label}: not "confirmed" below the target of 3`);
    await ctx.mine(1);
    const done = await waitUntil(() => f.count('confirmed') > 0, 15_000, 50);
    t.ok(!!done, `${label}: "confirmed" fires at 3 confirmations`, () => `events: ${eventsText(f)}`);
    if (done) {
      const c = f.last('confirmed').detail;
      const raw = await ctx.txVerbose(txid);
      const hdr = await rpc.call('getblockheader', [raw.blockhash, true]);
      t.eq(c.confirmations, 3, `${label}: confirmed event says 3 confirmations`);
      t.eq(c.blockHash, raw.blockhash, `${label}: confirmed blockHash equals getrawtransaction.blockhash`);
      t.eq(c.blockHeight, hdr.height, `${label}: confirmed blockHeight equals getblockheader.height`);
      t.eq(raw.confirmations, 3, `${label}: the node also says 3 confirmations`);
    }
    t.eq(f.count('reorged') + f.count('error'), 0, `${label}: no reorg and no error events`, () => `events: ${eventsText(f)}`);
    f.w.stop();
    await f.w.done;
  }

  // --- 2. reorg with invalidateblock / reconsiderblock (src/rpc/blockchain.cpp:1464 and :1502, registered :1887-1888)
  {
    const label = 'reorg';
    let available = true;
    try {
      await rpc.call('invalidateblock', ['00'.repeat(32)]); // an unknown block: the node must answer "Block not found" (-5)
      available = false; // accepted a made-up block: unexpected
    } catch (e) {
      if (e instanceof RpcError && e.code === -32601) {
        t.skipPart(label, 'this node has no invalidateblock RPC (it is a "hidden" RPC in the Core source, src/rpc/blockchain.cpp:1887, but your binary does not list it)');
        available = false;
      } else if (e instanceof RpcError && e.code === -5) {
        available = true;
      } else if (e instanceof RpcError) {
        available = true;
        t.note(`${label}: probing invalidateblock gave ${e.message}`);
      } else throw e;
    }
    if (available) {
      const txid = await rpc.call('sendtoaddress', [sink, '1.00000000']);
      const f = follow(txid, 1);
      await ctx.mine(1);
      const first = await waitUntil(() => f.count('confirmed') > 0, 15_000, 50);
      t.ok(!!first, `${label}: confirmed once in the first block`, () => `events: ${eventsText(f)}`);
      const raw1 = await ctx.txVerbose(txid);
      const blockA = raw1.blockhash;
      const heightBefore = await ctx.height();
      await rpc.call('invalidateblock', [blockA]);
      t.eq(await ctx.height(), heightBefore - 1, `${label}: invalidateblock removed the block (node height down by one)`);
      const pool = await rpc.call('getrawmempool');
      t.ok(pool.includes(txid), `${label}: the transaction went back to the mempool (src/validation.cpp:2266)`);
      const re = await waitUntil(() => f.count('reorged') > 0, 15_000, 50);
      t.ok(!!re, `${label}: the watcher reports "reorged"`, () => `events: ${eventsText(f)}`);
      if (re) {
        const d = f.last('reorged').detail;
        t.eq(d.reason, 'unconfirmed', `${label}: reason is "unconfirmed"`);
        t.eq(d.previousConfirmations, 1, `${label}: previousConfirmations 1`);
        t.eq(d.confirmations, 0, `${label}: confirmations 0`);
      }
      await sleep(1200); // a new block must differ from the invalidated one: header time has one-second resolution
      await ctx.mine(1);
      const raw2 = await ctx.txVerbose(txid);
      t.ok(raw2.blockhash && raw2.blockhash !== blockA, `${label}: the transaction is mined again in a DIFFERENT block (${short(String(raw2.blockhash), 8)} vs ${short(blockA, 8)})`);
      const again = await waitUntil(() => f.count('confirmed') > 1, 15_000, 50);
      t.ok(!!again, `${label}: "confirmed" fires again after the reorg`, () => `events: ${eventsText(f)}`);
      if (again) t.eq(f.last('confirmed').detail.blockHash, raw2.blockhash, `${label}: the second confirmation names the new block`);
      f.w.stop();
      await f.w.done;
      t.eq(f.count('error'), 0, `${label}: no error events`, () => `events: ${eventsText(f)}`);
      await rpc.call('reconsiderblock', [blockA]);
      t.eq(await be.getTipHeight(), await ctx.height(), `${label}: after reconsiderblock the backend tip height equals the node's`);
      t.note(`${label}: events were: ${eventsText(f)}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// p / 16: genesis hashes
export async function checkP(t, ctx) {
  const { rpc, core, backends } = ctx;
  const node = await rpc.call('getblockhash', [0]);
  t.eq(node, core.getGenesisHash('regtest'), "node getblockhash 0 equals core's embedded regtest genesis hash (getGenesisHash)");
  t.eq(node, core.GENESIS_BLOCK_HASHES.regtest, 'node getblockhash 0 equals core GENESIS_BLOCK_HASHES.regtest');
  t.eq(node, backends.GENESIS_HASHES.regtest, "node getblockhash 0 equals backends' embedded regtest genesis hash (GENESIS_HASHES)");
  const cn = core.networkFromGenesisHash(node);
  t.eq(cn && cn.name, 'regtest', 'core networkFromGenesisHash(node hash) is regtest');
  t.eq(backends.networkFromGenesisHash(node), 'regtest', 'backends networkFromGenesisHash(node hash) is regtest');
  t.eq(backends.networkFromGenesisHash(node.toUpperCase()), 'regtest', 'backends networkFromGenesisHash accepts upper case');
  for (const name of ['mainnet', 'testnet', 'regtest']) {
    t.eq(core.getGenesisHash(name), backends.GENESIS_HASHES[name], `core and backends agree on the ${name} genesis hash`);
  }
  t.ok(new Set(['mainnet', 'testnet', 'regtest'].map((n) => core.getGenesisHash(n))).size === 3, 'the three genesis hashes are distinct');

  // the header of block 0 as the node reports it (blockheaderToJSON, src/rpc/blockchain.cpp:120-145)
  const h = await rpc.call('getblockheader', [node, true]);
  t.eq(h.height, 0, 'node: block 0 has height 0');
  t.eq(h.previousblockhash, undefined, 'node: block 0 has no previousblockhash');
  t.eq(h.merkleroot, REGTEST_GENESIS_FIELDS.merkleroot, 'node: genesis merkle root equals the one asserted in src/chainparams.cpp:451');
  t.eq(h.time, REGTEST_GENESIS_FIELDS.time, 'node: genesis time equals CreateGenesisBlock(1296688602, ...) (src/chainparams.cpp:446)');
  t.eq(h.nonce, REGTEST_GENESIS_FIELDS.nonce, 'node: genesis nonce 2');
  t.eq(h.bits, REGTEST_GENESIS_FIELDS.bits, 'node: genesis bits 207fffff');

  // the light node package carries its own regtest genesis: it must describe the same block
  let nodePkg = null;
  try {
    nodePkg = await ctx.loadNodePackage();
  } catch {
    nodePkg = null;
  }
  if (nodePkg && nodePkg.regtestParams) {
    const g = nodePkg.regtestParams.genesis;
    t.eq(g.hash, node, "@dogejs/node regtestParams.genesis.hash equals the node's genesis hash");
    t.eq(nodePkg.hashToHex(nodePkg.headerHash(nodePkg.genesisHeader(nodePkg.regtestParams))), node, "@dogejs/node rebuilds the genesis header and it hashes to the node's genesis hash");
    t.eq(g.merkleRoot, h.merkleroot, "@dogejs/node regtest genesis merkle root equals the node's");
    t.ok(g.time === h.time && g.nonce === h.nonce && g.bits.toString(16) === h.bits, "@dogejs/node regtest genesis time, nonce and bits equal the node's", `${g.time}/${g.nonce}/${g.bits.toString(16)} vs ${h.time}/${h.nonce}/${h.bits}`);
  } else {
    t.skipPart('light node genesis', '@dogejs/node is not built or not importable (run npm install, or pass --node-dist)');
  }
}
