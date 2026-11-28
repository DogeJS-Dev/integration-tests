// Check r: the light node (@dogejs/node) against the regtest node over P2P: header sync, tip, per-height hashes, AuxPoW blocks
// made by Core's own `generate ... auxpow`, and gettxoutproof merkle proofs checked by the SPV verifier.
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KOINU, short, waitUntil } from './util.mjs';

const doge = (n) => BigInt(n) * KOINU;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function probeTcp(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok, why) => {
      s.destroy();
      resolve({ ok, why });
    };
    s.setTimeout(timeoutMs, () => done(false, 'timed out'));
    s.once('connect', () => done(true));
    s.once('error', (e) => done(false, e.code || e.message));
  });
}

export async function checkR(t, ctx) {
  const { rpc } = ctx;
  await ctx.ensureFunds(doge(100));
  const spec = ctx.opts.p2p || '127.0.0.1:18444';
  const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(spec);
  if (!m) t.skip(`--p2p "${spec}" is not host:port`);
  const host = m[1];
  const port = Number(m[2]);
  if (!LOOPBACK.has(host) && !ctx.opts.allowRemote) t.skip(`the light node only connects to a loopback P2P address (got ${host}); pass --allow-remote to override. It never connects to the public network.`);

  let pkg;
  try {
    pkg = await ctx.loadNodePackage();
  } catch (e) {
    t.skip(`@dogejs/node cannot be imported (${e && e.code}). Run npm install or pass --node-dist <path to dist/index.mjs>.`);
  }
  for (const need of ['HeaderChain', 'HeaderSync', 'getChainParams', 'verifyTxOutProof']) {
    if (typeof pkg[need] !== 'function') t.skip(`@dogejs/node does not export ${need}: this check was written for @dogejs/node 0.1`);
  }
  let params;
  try {
    params = pkg.getChainParams('regtest');
  } catch (e) {
    t.skip(`@dogejs/node has no regtest parameters (${e && e.message}); cannot sync a regtest node`);
  }
  const probe = await probeTcp(host, port);
  if (!probe.ok) {
    t.skip(
      `nothing accepts P2P connections at ${host}:${port} (${probe.why}). Regtest P2P listens on 18444 (src/chainparams.cpp:443) only if the node runs with listen=1 (the earlier README had listen=0). ` +
        'Set listen=1, bind=127.0.0.1 and whitelist=127.0.0.1 in dogecoin.conf, restart the node, or pass --p2p host:port.',
    );
  }

  const dir = mkdtempSync(join(tmpdir(), 'dogejs-lightnode-'));
  const chain = pkg.HeaderChain.open(params, dir);
  const sync = new pkg.HeaderSync({ chain, peers: [{ host, port }], maxPeers: 1, minAgreeing: 1 });
  const closed = [];
  const errors = [];
  const connected = [];
  sync.on('peer-closed', (c) => closed.push(c));
  sync.on('peer-connected', (p) => connected.push(p));
  sync.on('error', (e) => errors.push(e));
  const why = () => `peer closed: ${JSON.stringify(closed)}; errors: ${errors.map((e) => `${e.code || e.name}: ${e.message}${e.reason ? ` [${e.reason}]` : ''}`).join(' | ') || 'none'}; banned: ${JSON.stringify([...sync.banned])}; chain: ${JSON.stringify(chain.status())}`;
  const nodeHeight = () => rpc.call('getblockcount');
  const follow = async (label, timeoutMs = 30_000) => {
    const target = await nodeHeight();
    const ok = await waitUntil(() => chain.height === target, timeoutMs, 100);
    t.ok(!!ok, `${label}: the light node reaches the node's height ${target}`, () => `light node at ${chain.height}; ${why()}`);
    return !!ok;
  };

  try {
    await sync.start();
    let progress;
    try {
      progress = await sync.waitForSync(60_000);
    } catch (e) {
      t.ok(false, 'the light node syncs the headers of the regtest chain from the node over P2P', () => `${e && e.message}; ${why()}`);
      return;
    }
    const tipCount = await nodeHeight();
    const info = connected[0];
    if (info) t.note(`P2P peer: user agent "${info.userAgent}", start height ${info.startHeight}`);
    t.eq(chain.height, tipCount, 'after sync: light node height equals getblockcount');
    t.eq(chain.status().tipHash, await rpc.call('getbestblockhash'), 'after sync: light node tip hash equals getbestblockhash');
    t.eq(progress.synced, true, 'sync reports synced');
    t.eq(chain.status().verifiedHeight, chain.height, 'every header is verified (verifiedHeight equals height), including the regtest era changes at 10 and 20');
    // per-height hashes across the regtest eras: genesis, DigiShield from 10, AuxPoW rules from 20, and the tip
    const heights = [...new Set([0, 1, 9, 10, 11, 19, 20, 21, 50, Math.floor(tipCount / 2), tipCount].filter((h) => h >= 0 && h <= tipCount))];
    for (const h of heights) {
      t.eq(pkg.hashToHex(chain.hashAt(h)), await rpc.call('getblockhash', [h]), `block hash at height ${h} equals getblockhash`);
    }

    // new blocks while connected
    await ctx.mine(3);
    await follow('3 new blocks');

    // Core's own AuxPoW blocks: `generate nblocks maxtries auxpow` (src/rpc/mining.cpp:100-215: third argument `auxpow`, CAuxPow::initAuxPow in src/auxpow.cpp:209)
    let auxHash = null;
    try {
      const hashes = await rpc.call('generate', [2, 1_000_000, 1]);
      auxHash = hashes[hashes.length - 1];
    } catch (e) {
      t.skipPart('AuxPoW blocks', `generate with the auxpow argument failed (${e.message}); the light node was only tested with plain blocks`);
    }
    if (auxHash) {
      const hdr = await rpc.call('getblockheader', [auxHash, true]);
      t.ok((parseInt(hdr.versionHex, 16) & 0x100) !== 0, `Core's generate ... auxpow block carries the AuxPoW version bit (versionHex ${hdr.versionHex})`);
      await follow('2 AuxPoW blocks');
      t.eq(chain.status().tipHash, await rpc.call('getbestblockhash'), 'after the AuxPoW blocks: tip hash equals getbestblockhash');
    }

    // --- merkle proofs for a block with several transactions
    const sink = await ctx.sink();
    const txids = [];
    for (let i = 0; i < 3; i++) txids.push(await rpc.call('sendtoaddress', [sink, '1.00000000']));
    await ctx.mine(1);
    await follow('block with 3 transactions');
    const raw = await ctx.txVerbose(txids[0]);
    const blockhash = raw.blockhash;
    const block = await rpc.call('getblock', [blockhash, true]);
    const hdr = await rpc.call('getblockheader', [blockhash, true]);
    const proof = await rpc.call('gettxoutproof', [[txids[0], txids[2]], blockhash]);
    const res = pkg.verifyTxOutProof(proof, chain, { rawTx: raw.hex, minConfirmations: 1 });
    t.eq(JSON.stringify([...res.txids].sort()), JSON.stringify([txids[0], txids[2]].sort()), 'gettxoutproof for 2 of 3 transactions: the verifier proves exactly those two');
    t.eq(res.blockHash, blockhash, 'proof: block hash equals the node block');
    t.eq(res.height, hdr.height, 'proof: height equals getblockheader.height');
    t.eq(res.confirmations, hdr.confirmations, 'proof: confirmations equal the node count');
    t.eq(res.merkleRoot, hdr.merkleroot, 'proof: merkle root equals the block header merkle root');
    t.eq(JSON.stringify(res.txids.map((x) => block.tx.indexOf(x))), JSON.stringify([...res.indexes]), "proof: reported positions equal the transactions' positions in the block (getblock)");
    const nodeSays = await rpc.call('verifytxoutproof', [proof]);
    t.eq(JSON.stringify([...nodeSays].sort()), JSON.stringify([...res.txids].sort()), 'the node verifytxoutproof returns the same transaction ids');
    // coinbase proof
    const cbProof = await rpc.call('gettxoutproof', [[block.tx[0]], blockhash]);
    const cbRes = pkg.verifyTxOutProof(cbProof, chain, { minConfirmations: 1 });
    t.eq(cbRes.txids[0], block.tx[0], 'proof of the coinbase transaction is verified');
    // an AuxPoW block's proof (its header carries the AuxPoW data)
    if (auxHash) {
      const ab = await rpc.call('getblock', [auxHash, true]);
      const ap = await rpc.call('gettxoutproof', [[ab.tx[0]], auxHash]);
      let ar = null;
      let aerr = null;
      try {
        ar = pkg.verifyTxOutProof(ap, chain, { minConfirmations: 1 });
      } catch (e) {
        aerr = e;
      }
      t.ok(ar && ar.txids[0] === ab.tx[0], "proof from a block with an AuxPoW header (Core's merkleblock includes it) is verified", () => `${aerr && (aerr.code || aerr.name)}: ${aerr && aerr.message} ${aerr && aerr.reason ? `[${aerr.reason}]` : ''} proof prefix ${short(ap, 60)}`);
    }
    // wrong or damaged proofs are refused
    const rawOther = (await ctx.txVerbose(txids[1])).hex;
    const throwsInvalid = (fn) => {
      try {
        fn();
        return null;
      } catch (e) {
        return e;
      }
    };
    const e1 = throwsInvalid(() => pkg.verifyTxOutProof(proof, chain, { rawTx: rawOther }));
    t.ok(e1 !== null && e1.code === 'INVALID_PROOF', `a raw transaction that is not in the proof is refused (INVALID_PROOF; got ${e1 && (e1.code || e1.name)})`);
    const bytes = Buffer.from(proof, 'hex');
    bytes[bytes.length - 3] ^= 0x01; // inside the partial merkle tree flags/hashes
    const e2 = throwsInvalid(() => pkg.verifyTxOutProof(bytes.toString('hex'), chain, {}));
    t.ok(e2 !== null && e2.code === 'INVALID_PROOF', `a proof with one bit flipped is refused (INVALID_PROOF; got ${e2 && (e2.code || e2.name)})`);
    t.note(`light node synced ${chain.height} headers from ${host}:${port}; user agent ${info ? info.userAgent : 'unknown'}; proof size ${proof.length / 2} bytes (tip ${short(chain.status().tipHash, 8)})`);
  } finally {
    sync.stop();
    chain.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
