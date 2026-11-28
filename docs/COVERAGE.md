# What the regtest harness covers, and what it does not

Status words: **covered** = the harness has an assertion that would catch a disagreement between DogeJS and a real
Dogecoin Core regtest node; **partly** = some of the item; **not covered** = needs something else.
Nothing here has been run against a real node yet (no node was available when the harness was written). "Covered" means
"will be tested when the owner runs it", not "has been shown to pass". Check ids (letter/number): a/1 connectivity,
b/2 keys/addresses, c/3 messages, d/4 P2PKH spend, e/5 fee/dust policy, f/6 multisig, g/7 OP_RETURN, h/8 CoreRpcBackend,
i/9 cross-signing, j/10 subtract-fee and sweep, k/11 checkTransactionFee, l/12 multisig inspection, m/13 file formats v2,
n/14 backend network/UTXO/inputs, o/15 watch and reorg, p/16 genesis hashes, q/17 CLI end to end, r/18 light node over P2P.
Version 0.2.0 of the harness added j-r and the sections "Round 3" below.

## Items from the internal build report "core-build" (not in this repository) ("NOT verified against a reference")

| # | Not-verified item | Harness check | What remains uncovered |
| --- | --- | --- | --- |
| 1 | No `signmessage` output from Core exists in Core's tests; message signing only verified by composition | **c**: node `signmessage` and `signmessagewithprivkey` verified by DogeJS `verifyMessage`; DogeJS `signMessage` verified by node `verifymessage`; byte-identity compared (both RFC 6979) | Third-party wallets' signatures (Electrum-style, Ledger, mobile wallets) and their header-byte conventions |
| 2 | Regtest constants come only from chainparams.cpp plus one key/address pair | **b**: P2PKH (0x6f), P2SH (0xc4) and WIF (0xef) round trips with `validateaddress`, `importprivkey`, `dumpprivkey`; wrong-network rejection | Regtest BIP32 extended-key versions (0x04358394/0x043587cf). A possible follow-up: compare `dumpwallet`'s "extended private masterkey" line (src/wallet/rpcdump.cpp:658) with `HDNode` output |
| 3 | Testnet extended keys checked only by version swap | none: the harness refuses every chain except regtest | Testnet/mainnet behaviour of any kind |
| 4 | Coin type 1 on testnet/regtest is a SLIP-0044 convention, not a Core value | none (Core has no notion of BIP44 coin types; its own HD path is m/0'/3'/k') | Wallet interoperability of DogeJS BIP44 paths with other wallets |
| 5 | UTF-8 encoding of messages assumed (Core hashes the raw RPC string bytes) | **c**: non-ASCII text (emoji, accented Latin, CJK), empty string, whitespace, and the CompactSize boundaries at 252/253/300 bytes in both directions | Strings with NUL or lone surrogates (JSON cannot carry a lone surrogate losslessly; not attempted) |
| 6 | Only Node 22 tested; no Node 20, no browser | partly: the harness runs on any Node >= 20 (run it on 20 to cover that) | Browsers (the harness is Node only); other JS engines |

## Items from the internal build report "core-tx-build" (not in this repository) ("Not verified against a reference")

| # | Not-verified item | Harness check | What remains uncovered |
| --- | --- | --- | --- |
| 1 | Nothing broadcast or accepted by any node; fee sufficiency and standardness only against ported Core logic | **d** (P2PKH accepted, mined, outputs/fee as built), **e** (min relay fee boundary, soft/hard dust boundary, version, absurd fee), **f**, **g**, **i** | Mainnet and testnet behaviour; peer-to-peer relay (a single regtest node never relays: the soft-dust surcharge on the relay path is only observed indirectly, see the note in check e3) |
| 2 | Multisig signing has no Core-produced vector; combining with Core's `signrawtransaction` partials untried | **f**: 2-of-3 redeem script/address vs `createmultisig`; DogeJS-signed spend; DogeJS-first then node; node-first then DogeJS; independent partials merged in both orders by DogeJS and by the node; wallet-mode node signing via `addmultisigaddress` | Other m-of-n shapes (only 2-of-3 compressed keys); uncompressed multisig keys; bare (non-P2SH) multisig outputs |
| 3 | P2PKH signing Core-verified only for an uncompressed key | **d** and **i**: compressed and uncompressed, one and two inputs, all six hash types signed by both sides and compared | None of significance |
| 4 | Size estimates checked by construction only; no Core fee vector | **d**: signed size <= estimate, node `size` equals DogeJS `getTransactionSize`; **e**: node accepts the exact minimum for the real size | Larger shapes (many inputs/outputs), compressed-key multisig sizes on the fee boundary |
| 5 | Builder coin selection is DogeJS's own design | partly: selection runs (`largest-first` in d/e/f/g/h, `all` in i); the node confirms the resulting transactions are valid | Comparison with Core's knapsack/privacy behaviour (not a goal) |
| 6 | tx_invalid categories needing a script interpreter (CLTV, CSV, IF/CODESEPARATOR semantics, witness) | none | DogeJS does not implement an interpreter; these remain test-vector-only |
| 7 | Open question: UTXO values are not authenticated by legacy signatures | none (the harness feeds the builder values read from the node) | The lying-backend scenario |

## Items from the internal build report "backends-build" (not in this repository) ("Assumed / not verified")

| # | Not-verified item | Harness check | What remains uncovered |
| --- | --- | --- | --- |
| 1 | Nothing run against a real Core or electrs-doge; fixtures modelled from sources | **h** for Core: every `CoreRpcBackend` method against direct RPC, error mapping (REJECTED with codes -22/-25/-27, HTTP 401, method-not-found -32601), UNSUPPORTED address methods, exact amounts via `callExact` | electrs-doge / Esplora (`EsploraBackend`) entirely; `FallbackBackend` quorum against real servers |
| 2 | electrs-doge accepts "D..." addresses via the rust-dogecoin fork (assumed) | none | Needs an electrs-doge instance (it can index a regtest node, but the harness does not start one) |
| 3 | Esplora 404 body text assumed | none | electrs-doge |
| 4 | Core `scriptPubKey.addresses` (this tree) vs newer `address` | **h**: outputs' `address` compared with the node's `addresses[0]`; OP_RETURN outputs have no address | Newer Core/Dogecoin versions that rename the field |
| 5 | Core's default RPC port 22555 only a doc example | partly: regtest port 18332 is the harness default and is used; mainnet's 22555 is confirmed in source (src/chainparamsbase.cpp:35) but never contacted | Mainnet |
| 6 | Amounts above 2^53 koinu parsed exactly instead of rejected | partly: **h** compares `callExact('getbalance')` text with the node's. A fresh run reaches about 3.1e7 DOGE; the wallet passes 2^53 koinu (about 9.0e7 DOGE) only after roughly 270 blocks, i.e. when the harness is run repeatedly on the same data directory | Individual outputs above 2^53 koinu cannot occur on regtest (a coinbase is at most 500000 DOGE) |
| 7 | Core error replies mapped to code HTTP plus `rpcCode` | **h** asserts `rpcCode` -22, -25, -27, -32601 and status 401 | Other error codes |
| 8 | Watcher payments cumulative across transactions | none: `watchAddress` needs an address-index backend, which Core does not provide | `AddressWatcher` end to end |
| 9 | `getTransaction` without `-txindex` is reported as UNSUPPORTED rather than "not found" | **h** fails with a txindex hint if the node lacks `txindex=1`; **a** warns | The no-txindex mode itself is not asserted as correct behaviour |

## Round 3: items from the newer reports

| Report | Not-verified item | Harness check | What remains uncovered |
| --- | --- | --- | --- |
| a1-core | Nothing broadcast or tested against any node (`subtractFeeFrom`, `buildSweep`, `checkTransactionFee`, `inspectMultisigInput`, v2 files) | **j** (on-chain amounts and fee equal the builder report), **k** (fee equals inputs minus outputs as the node sees them; node accepts or rejects as predicted), **l** (node-signed partial and full multisig, both key orders), **m** (v2 round trip, descriptor against `createmultisig`) | Files from real users; third-party signers |
| a1-core | v1 readers only tested on files from current tools | none (needs real user files) | Old v1 files in the wild |
| a1-core | Worst-case parse time of a hostile v1 multisig file | none | Performance |
| a1-core | `npm pack` install, consumers outside the monorepo | none | Packaging |
| a2-backends | Never run against a real Core: `getNetwork`, `getUtxo`, `inputs`, network check | **n** (`getNetwork`, `assertNetwork` WRONG_NETWORK, `getUtxo` unspent/spent/unknown, inputs against `getrawtransaction` verbose), **p** (genesis hashes) | electrs-doge assumptions: `/block-height/0` text, fee = inputs - outputs, `spentBy` |
| a2-backends | `watchTransaction` and reorg handling | **o** (confirmation, then `invalidateblock`/`reconsiderblock`; skipped part if the RPC is missing) | Reorgs on a real network; Esplora polling |
| a2-backends | FallbackBackend network check, history agreement | none | Needs two real servers |
| b1-cli | Nothing run against a real node | **q**: built CLI as a child process with `--network regtest`, RPC login via environment only: sign, broadcast, multisig create/sign/combine, `watch --txid`, secret hygiene | `balance`, `build`, `sweep`, `payout` (and `payout --resume`) need an address index: the CLI exits 2 asking for `--esplora`; recorded as four skipped parts. Real indexer needed |
| b1-cli | Double-spend refusal | **q** warns: the CLI only refuses early when the backend reports `spentBy`, and Core never does; the node's own rejection stops it | CLI fix needed (not patched) |
| b1-cli | Colour, Windows consoles, hidden key prompt, typed mainnet confirmation | none | Real terminals |
| cli-build | Core RPC path only mocked | **q** and **h** | See b1-cli |
| node-build | Never connected to a real peer; services=0/relay=false client accepted; real AuxPoW header sizes; `getheaders` ignored during IBD | **r**: P2P to the regtest port 18444, header sync, per-height hashes, tip and height against `getblockcount`/`getbestblockhash`, new blocks, AuxPoW blocks (`generate ... auxpow`), `gettxoutproof` verified by the SPV verifier, negative proofs | DNS seeds, peer selection, mainnet/testnet checkpoints, real difficulty rules (regtest does not retarget), many peers, bans |
| node-build | Local clock instead of adjusted time | none | Clock skew |
| nodefix | Bundler resolution of `exports` and `sideEffects` | none | Real bundlers and browsers |
| nodefix | Site docs out of date | none | Site owners |
| core-harden | Fee guards, `verifyUtxo` with real prevouts | **d**, **e**, **k** (guard thresholds against the node), **j** | Mainnet fee market |
| b2-webtools | Clipboard, screen readers, Firefox/Safari, real Esplora, broadcasting | none (browser pages are outside the harness) | All of it |
| b3 / wallet-build | Never run against a real indexer or network; real phones; Safari/Android/Firefox; storage eviction; accessibility tools; large wallets | partly: the signing, fee, multisig and file-format code the wallet uses is covered by **d-m**; the wallet UI is not | **Wallet UI on real phones**, real indexers, install prompts, auto-lock on page hide |
| b3 | Esplora `/fee-estimates` units on Dogecoin servers | none | electrs-doge |
| b4 / pay-build / pay-backends / signin-build | Real wallets scanning QR/`dogecoin:` URIs; real Esplora; screen readers; Safari/Firefox; reorg handling against a real chain | partly: **o** covers the backend watcher against a real reorg; pay itself is not run | Third-party wallets, QR scanning, real browsers |
| doge-sdk-review, pages-a/b, c3/c4, gui-*, webtools-build | Site pages, visuals, docs accuracy | none | Out of scope for a node harness |

## Still uncovered (stated plainly)

* **Wallet UI on real phones** (iOS Safari, Android Chrome, install prompts, storage eviction).
* **Real indexers**: electrs-doge, `EsploraBackend`, `FallbackBackend`, address watchers, fee estimates, `spentBy`. The CLI commands
  `balance`, `build`, `sweep` and `payout` need one. A future harness step could start electrs-doge against the regtest node.
* **Mainnet and testnet**: real mempool policy, peer relay, difficulty retargeting, checkpoints, DNS seeds. The harness refuses them.
* **Third-party wallets and signers**: message signatures, multisig partials from other tools, QR scanning of `dogecoin:` URIs.
* Screen readers, Windows consoles, other browsers, performance under hostile input.

## Cross-cutting gaps (not in any report, but worth stating)

* **Real wallets scanning QR codes / `dogecoin:` URIs** (pay-button): not covered; needs real devices and apps.
* **Third-party wallet message-signing and address formats**: not covered.
* **Mainnet or testnet behaviour**, mempool policy of default mainnet nodes, peer relay, reorgs, fee market dynamics: not
  covered. Regtest has `fRequireStandard=false` by default (src/chainparams.cpp:458); the standardness predictions are only
  tested when the node is started with `acceptnonstdtxn=0` (the README conf does this).
* **Released binaries vs the source used here**: the RPC facts come from master 1.14.99. A release such as 1.14.9 may
  differ; the harness prints the node version and compares policy numbers where the node reports them.
* **Apple Silicon / Gatekeeper / packaging of the macOS download**: instructions in the README are unconfirmed there.
