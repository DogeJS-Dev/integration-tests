// FAKE regtest header chain and FAKE P2P peer for `--self-test` ONLY.
//
// They are built with @dogejs/node's own encoder and header functions, so what they prove is that the harness's
// light-node check (check r) runs and reports correctly. They prove NOTHING about whether the light node agrees with
// Dogecoin Core over the wire: only a real regtest run can show that. The design follows light-node/examples/fake-peer.mjs.
import net from 'node:net';

/** A chain of real (valid, minimum-difficulty) regtest headers, one per fake block. */
export function createHeaderService(pkg) {
  const P = pkg.regtestParams;
  const served = [pkg.genesisHeader(P)];
  const mine = (h, bits = h.bits) => {
    const target = pkg.compactToTarget(bits).target;
    for (let nonce = 0; ; nonce++) {
      const c = { ...h, nonce };
      if (pkg.hashToBigInt(pkg.powHash(pkg.serializePureHeader(c))) <= target) return c;
    }
  };
  const withAuxpow = (block) => {
    const ourId = 0x62;
    const h = 2;
    const nonce = 7;
    block = { ...block, version: pkg.makeVersion(4, ourId, true), nonce: 0 };
    const index = pkg.getExpectedIndex(nonce, ourId, h);
    const branch = [new Uint8Array(32), new Uint8Array(32).fill(1)];
    const root = pkg.checkMerkleBranch(pkg.headerHash(block), branch, index).slice().reverse();
    const data = new Uint8Array(4 + 32 + 8);
    data.set(pkg.MERGED_MINING_HEADER, 0);
    data.set(root, 4);
    new DataView(data.buffer).setUint32(36, 1 << h, true);
    new DataView(data.buffer).setUint32(40, nonce, true);
    const scriptSig = Uint8Array.from([data.length, ...data]);
    const tx = pkg.makeTransaction({ version: 1, inputs: [{ prevHash: new Uint8Array(32), prevIndex: 0xffffffff, scriptSig, sequence: 0xffffffff, witness: [] }], outputs: [], locktime: 0 });
    const parent = mine({ version: pkg.makeVersion(5, 42), prevHash: new Uint8Array(32), merkleRoot: pkg.merkleRoot([tx.txid]).root, time: block.time, bits: block.bits, nonce: 0 }, block.bits);
    return { ...block, auxpow: { coinbaseTx: tx, parentHash: pkg.headerHash(parent), merkleBranch: pkg.merkleBranch([tx.txid], 0), index: 0, chainMerkleBranch: branch, chainIndex: index, parentBlock: parent } };
  };
  const internal = (txidHex) => pkg.hexToHash(txidHex);
  const svc = {
    served,
    hashHex: (height) => pkg.hashToHex(pkg.headerHash(served[height])),
    /** Adds a block holding these transactions (displayed txids, coinbase first). Returns its hash. */
    add(txidHexes, { auxpow = false } = {}) {
      const height = served.length;
      const prev = served[height - 1];
      const time = prev.time + 60;
      const bits = pkg.getNextWorkRequired({ height: height - 1, time: prev.time, bits: prev.bits }, time, pkg.getConsensus(P, height), P, (hh) => ({ height: hh, time: served[hh].time, bits: served[hh].bits }));
      let h = mine({ version: pkg.makeVersion(4, 0x62), prevHash: pkg.headerHash(prev), merkleRoot: pkg.merkleRoot(txidHexes.map(internal)).root, time, bits, nonce: 0 });
      if (auxpow) h = withAuxpow(h);
      served.push(h);
      return svc.hashHex(height);
    },
    pop: () => served.pop(),
    merkleRootHex: (txidHexes) => pkg.hashToHex(pkg.merkleRoot(txidHexes.map(internal)).root),
    /** gettxoutproof: a merkleblock for the matching transactions of block `height`. */
    proof(height, blockTxids, matching) {
      const tree = pkg.buildPartialMerkleTree(blockTxids.map(internal), blockTxids.map((x) => matching.includes(x)));
      return pkg.bytesToHex(pkg.serializeMerkleBlock({ header: served[height], tree }));
    },
    header: (height) => served[height],
  };
  return svc;
}

/** A FAKE P2P peer on 127.0.0.1 serving the header service's chain. `corruptAt` serves a header with a broken proof of work at that height. */
export async function startFakeP2p({ pkg, headers, corruptAt = null, behaviour = 'normal' }) {
  const P = pkg.regtestParams;
  const sockets = new Set();
  const state = { connections: 0, getheaders: 0 };
  const served = () => {
    const list = headers.served.slice();
    if (corruptAt !== null && list[corruptAt]) list[corruptAt] = { ...list[corruptAt], nonce: (list[corruptAt].nonce + 1) >>> 0, time: list[corruptAt].time + 1 };
    return list;
  };
  const hashesOf = (list) => list.map((h) => pkg.bytesToHex(pkg.headerHash(h)));
  const server = net.createServer((sock) => {
    state.connections++;
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    const dec = new pkg.MessageDecoder(P.magic);
    const send = (cmd, payload) => sock.write(pkg.encodeMessage(P.magic, cmd, payload));
    sock._sendHeaders = false;
    sock._send = send;
    if (behaviour === 'silent') return; // accepts the TCP connection and never speaks (the light node must time out cleanly)
    sock.on('data', (d) => {
      let msgs;
      try {
        msgs = dec.push(new Uint8Array(d));
      } catch {
        sock.destroy();
        return;
      }
      for (const m of msgs) {
        if (m.command === 'version') {
          send('version', pkg.encodeVersion({ version: 70015, services: 1n, time: BigInt(Math.floor(Date.now() / 1000)), addrRecv: { services: 0n, ip: new Uint8Array(16), port: 0 }, addrFrom: { services: 1n, ip: new Uint8Array(16), port: 0 }, nonce: 42n, userAgent: '/FAKE-regtest-peer:0.1/', startHeight: headers.served.length - 1, relay: false }));
          send('verack');
        } else if (m.command === 'sendheaders') sock._sendHeaders = true;
        else if (m.command === 'getheaders') {
          state.getheaders++;
          const { locator } = pkg.decodeGetHeaders(m.payload);
          const list = served();
          const hashes = hashesOf(list);
          let start = 0;
          for (const l of locator) {
            const i = hashes.indexOf(pkg.bytesToHex(l));
            if (i >= 0) {
              start = i + 1;
              break;
            }
          }
          send('headers', pkg.encodeHeaders(list.slice(start, start + 2000)));
        } else if (m.command === 'ping') send('pong', m.payload);
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    host: '127.0.0.1',
    port: server.address().port,
    state,
    /** Tell connected light nodes about the newest block, as Core does (headers for `sendheaders` peers, else an inv). */
    announce() {
      const list = served();
      const last = list[list.length - 1];
      for (const s of sockets) {
        if (!s._send || s.destroyed) continue;
        if (s._sendHeaders) s._send('headers', pkg.encodeHeaders([last]));
        else s._send('inv', pkg.encodeInv([{ type: 2, hash: pkg.headerHash(last) }]));
      }
    },
    close: () => new Promise((r) => {
      for (const s of sockets) s.destroy();
      server.close(() => r());
    }),
  };
}
