# @dogejs/integration: regtest harness

> The full reference. The short overview, screenshots and status are in the [README](../README.md).

Runs DogeJS against a **real Dogecoin Core node in regtest mode** and checks that the two agree. It covers
`@dogejs/core` 0.4, `@dogejs/backends` 0.2, the command-line tool (`@dogejs/cli` 0.3) and the light node
(`@dogejs/node` 0.2): addresses, keys, message signatures, transactions, fees, fee-from-output and sweep, multisig,
shared file formats, the `CoreRpcBackend`, transaction watching through a reorg, genesis hashes, the built command-line
tool as a child process, and the light node syncing headers over P2P and checking `gettxoutproof` proofs.

> **Status, read this first.** The harness has **never been run against a real node**: none can run where it was written.
> The only thing that has been run is `--self-test`, which runs the harness against a *fake* in-process node (and a fake
> P2P peer). A passing self-test proves that the harness logic runs (argument handling, chain refusal, error handling,
> reporting, secret hygiene). It does **not** prove that DogeJS agrees with Dogecoin Core. Only your real regtest run can
> show that. Expect to fix a few harness mistakes on the first real run. A failure is information, not necessarily a
> DogeJS bug: section 7 tells you which package to look at.
>
> The checks were written against core 0.3, backends 0.2, cli 0.2 and node 0.1 and the self-test passes against the packages this repository installs (core 0.4, cli 0.3, node 0.2); the new features of those versions (PSBT, `@dogejs/node/verify`) have no regtest check yet. Not published to npm (`"private": true`).

## Runbook at a glance (Mac, about 10 minutes plus the run)

Do these in order. Sections 1 to 5 hold the detail for each step.

| Step | Command (Terminal) | You should see | Time |
| --- | --- | --- | --- |
| 1. Check Node | `node -v` | `v20` or newer (22 is what the authors use) | seconds |
| 2. Install | `cd integration-tests && npm install` | no errors; `node_modules/@dogejs/core`, `backends`, `node` and `cli` exist (each is built as part of the install) | 1 to 3 min |
| 3. Prove the harness works | `node scripts/regtest.mjs --self-test` | last line `SELF-TEST PASSED: 39/39 self-tests ok.`, then the prompt returns, exit code 0 (`echo $?`) | about 70 s on 2 cores |
| 4. Install Core, make the data dir and conf | sections 1 and 2 | `dogecoin.conf` and `rpc-password.txt` in `$HOME/dogejs-regtest` | 5 to 10 min |
| 5. Start the node | section 3 | `dogecoin-cli -datadir="$HOME/dogejs-regtest" getblockchaininfo` shows `"chain": "regtest"` | seconds |
| 6. First look | `export DOGE_RPC_USER=dogejs; node scripts/regtest.mjs --password-file "$HOME/dogejs-regtest/rpc-password.txt" --only a,p --verbose` | PASS lines for a and p | under 1 min |
| 7. Full run | `node scripts/regtest.mjs --password-file "$HOME/dogejs-regtest/rpc-password.txt" --keep-going --json report.json` | 18 checks, a summary, exit code 0 | estimated 1 to 3 min (never measured on a real node) |
| 8. Stop and clean up | section 8 | process gone | seconds |

**How to report a failure.** Keep `report.json` (it holds no credentials) and copy the console text of every FAIL or WARN
(select it in Terminal and paste). Add `dogecoind --version` (or the Dogecoin-Qt About box), `node -v`, `sw_vers` and the exact
command you ran. Check section 7 first: it names the package to look at for each failure. If many checks fail at once, wipe the regtest
folder (section 8) and run again before reading single failures. Exit codes: 0 no check failed, 1 at least one failed,
2 refused, unreachable or bad usage.

## Safety: what regtest is, and what this will not do

* **Regtest is a private test chain on your own computer.** Its coins have no value, nobody else can see or use them, and
  blocks are mined on demand by one command. It has no DNS seeds and no fixed seeds (src/chainparams.cpp:453-454), so the node
  never looks for other peers. Only the harness's own light-node client connects to it, from `127.0.0.1`.
* **The harness refuses to run against anything else.** Before it sends any other request it calls `getblockchaininfo`
  and requires `chain == "regtest"`, then compares block 0 with the regtest genesis hash. Otherwise it stops with exit
  code 2 after that request (or after two). It can never touch mainnet or testnet funds. The self-test proves this refusal
  for the whole run, including when you select only the new checks, and proves that the light-node client never opens a
  P2P connection in that case.
* **Loopback only.** RPC hosts other than `127.0.0.1`/`localhost` are refused unless you pass `--allow-remote`, and so are P2P
  hosts. Credentials inside the URL are refused.
* **No secrets on command lines.** The harness never puts the RPC login or a key on any command line. The command-line tool
  check starts the built `dogejs` program as a child process and passes the RPC login (`--rpc-auth-env`) and keys
  (`--key-env`) through the child's environment only. The self-test records every argument list of those child processes
  and fails if one holds the password, `user:password` or a WIF.
* It generates throwaway keys in memory and only prints regtest addresses and transaction ids. Key-bearing RPC calls
  (`importprivkey`, `dumpprivkey`, `signmessagewithprivkey`, `signrawtransaction`) are never logged, even with `--verbose`.
  Every child-process output is scanned for the RPC login and every key it was given.
* **Use a dedicated data directory** (below). Never point this at the folder of a node or wallet that holds real coins.

## What it checks (18 numbered, independent checks)

Each check has a letter and a number, runs on its own (`--only`), records PASS, FAIL or SKIP with details, and the other
checks still run after a failure. A check can also skip one *part* and still pass (`skipped part:` lines).

| Id | Name | What a real node confirms |
| --- | --- | --- |
| a/1 | connectivity-and-chain | chain is regtest, mature funds, txindex probe |
| b/2 | keys-and-addresses | address, WIF and public key agreement |
| c/3 | message-signing | node and DogeJS sign and verify each other's messages |
| d/4 | p2pkh-spend | build, sign, broadcast, confirm; outputs and fee as built |
| e/5 | fee-and-dust-policy | relay minimum, dust, standardness, absurd fee |
| f/6 | p2sh-multisig | 2-of-3 with mixed DogeJS and node signing |
| g/7 | op-return | 80 bytes accepted, 81 refused |
| h/8 | core-rpc-backend | every `CoreRpcBackend` method against direct RPC |
| i/9 | cross-signing | node and DogeJS signatures on the same spend |
| j/10 | subtract-fee-and-sweep | `subtractFeeFrom` and sweep: broadcast, mine, on-chain amounts and fee equal exactly what the builder reported |
| k/11 | check-transaction-fee | `checkTransactionFee` fee equals inputs minus outputs as the node sees them; a passed transaction is accepted; each guard against the node |
| l/12 | multisig-inspection | `inspectMultisigInput` on partial and full signatures made by the NODE's `signrawtransaction`, both signing orders, both key orders |
| m/13 | file-formats-v2 | `dogejs-tx` and `dogejs-multisig` v2: write, read, sign, broadcast; descriptor against `createmultisig` |
| n/14 | backend-network-utxo-inputs | `getNetwork`, `assertNetwork`, `getUtxo` (unspent, spent, never existed), transaction `inputs` |
| o/15 | watch-and-reorg | `watchTransaction` through confirmations, then through `invalidateblock` / `reconsiderblock` |
| p/16 | genesis-hashes | node `getblockhash 0` equals core's and backends' embedded regtest hash |
| q/17 | cli-end-to-end | the built `dogejs` program: sign, broadcast, multisig create/sign/combine, `watch --txid` (balance, build, sweep and payout are skipped parts: they need an address index) |
| r/18 | light-node-p2p | `@dogejs/node` syncs the regtest headers over P2P, follows new blocks and AuxPoW blocks, verifies `gettxoutproof` proofs |

## 1. Get Dogecoin Core (official source only)

Download from the official releases page of the project on GitHub: <https://github.com/dogecoin/dogecoin/releases>.
Use nothing from any other website.

* **Which file.** When this README was first written the newest release on that page was **1.14.9**, and its macOS asset
  was `dogecoin-1.14.9-osx-unsigned.dmg` (the page lists 13 assets and only 12 were visible, so check the full list). The
  project's build recipe also produces a `dogecoin-<version>-osx64.tar.gz` (contrib/gitian-descriptors/gitian-osx.yml:167),
  which is the archive that would contain the command line programs (`dogecoind`, `dogecoin-cli`); the `.dmg` holds the
  `Dogecoin-Qt.app` desktop application (Makefile.am:27). *I could not confirm which of these a given release attaches.*
* **Verify the download before running it.** Confirmed from the project's INSTALL.md: each release carries a
  `SHA256SUMS.asc` file, a PGP-signed list of checksums; the signing keys are among those in the repository's
  `contrib/gitian-keys` folder; you check the signature with `gpg --verify SHA256SUMS.asc` and then compare the checksum
  of your download with the matching line. INSTALL.md writes the checksum step as
  `grep x86_64-linux SHA256SUMS.asc | sha256sum -c` (a Linux command). On macOS the usual equivalent is
  `shasum -a 256 <file>` and comparing the hash with the line in `SHA256SUMS.asc` (standard macOS usage, **not confirmed
  from the Core docs**; installing `gpg` on macOS is also not covered by them). If you cannot verify the signature, stop
  and ask someone who can.
* The same INSTALL.md says the macOS binaries are for Intel 64-bit Macs. On Apple Silicon they would run through Rosetta
  (**unconfirmed**). macOS Gatekeeper may ask you to approve an unsigned app (**unconfirmed**); do that only for a file
  whose checksum you verified.
* **Version caveat.** The harness was written against the *master* source (1.14.99, commit e7c9581), not a release. A
  release such as 1.14.9 may differ in RPC details. The harness prints the node version. If something fails oddly, compare
  with `dogecoin-cli help <command>` of your binary. Two RPCs matter most for the newer checks: `invalidateblock` and
  `reconsiderblock` (hidden RPCs, src/rpc/blockchain.cpp:1464, :1502, registered :1887-1888) and `gettxoutproof`
  (src/rpc/rawtransaction.cpp:240).

## 2. Create a dedicated regtest data directory and config

Everything lives in one throwaway folder, `$HOME/dogejs-regtest`. (Core's default macOS data directory is
`$HOME/Library/Application Support/Dogecoin` per doc/files.md; **do not use it**.)

```sh
mkdir -p "$HOME/dogejs-regtest"          # the -datadir directory must exist: src/util.cpp:532-537
chmod 700 "$HOME/dogejs-regtest"

RPCPW="$(openssl rand -hex 24)"          # random 48-hex-character password (openssl is normally preinstalled on macOS; not from the Core docs)
printf '%s' "$RPCPW" > "$HOME/dogejs-regtest/rpc-password.txt"
chmod 600 "$HOME/dogejs-regtest/rpc-password.txt"

cat > "$HOME/dogejs-regtest/dogecoin.conf" <<EOF
# REGTEST ONLY: private test chain, no real value.
regtest=1
server=1
txindex=1
acceptnonstdtxn=0
# P2P for the light-node check (check r): listen on loopback only, and let our own client ask for headers at any time.
listen=1
bind=127.0.0.1
whitelist=127.0.0.1
rpcuser=dogejs
rpcpassword=$RPCPW
EOF
chmod 600 "$HOME/dogejs-regtest/dogecoin.conf"
unset RPCPW
```

What each line does, and the Core source that confirms it:

| Line | Why | Confirmed in |
| --- | --- | --- |
| `regtest=1` | use the regtest chain (same as `-regtest`; config keys are read before the chain is chosen) | src/chainparamsbase.cpp:94-106 (`ChainNameFromCommandLine`), src/bitcoind.cpp:108-115 and src/qt/bitcoin.cpp:583-598 (config read, then `SelectParams`), doc/getting-started.md |
| `server=1` | accept JSON-RPC (needed by the desktop app; `dogecoind` defaults to it) | src/init.cpp:496, src/bitcoind.cpp:133 |
| `txindex=1` | lets `getrawtransaction` find confirmed transactions even when all their outputs are spent. Checks h, k, n and the CLI check need it: the `CoreRpcBackend` reports a lookup miss as UNSUPPORTED, and `getUtxo` cannot tell "spent" from "never existed" without it | src/init.cpp:366; src/rpc/rawtransaction.cpp:225-226; src/validation.cpp:1086-1117 |
| `acceptnonstdtxn=0` | **regtest does not require standard transactions by default**, so without this line the dust / OP_RETURN / version standardness checks cannot reject anything and are skipped | src/chainparams.cpp:458 (`fRequireStandard = false`), src/init.cpp:477 (listed only in `-help-debug`) and :1063 (applied) |
| `listen=1` | accept P2P connections (the earlier version of this README had `listen=0`; the light-node check then skips). The default is 1 unless `-connect` or `-proxy` is set, so this line only makes it explicit | src/init.cpp:379, :735-764 |
| `bind=127.0.0.1` | listen on loopback only: nothing outside this Mac can connect. P2P port is the regtest default **18444** | src/init.cpp:372; src/chainparams.cpp:443 (`nDefaultPort = 18444`) |
| `whitelist=127.0.0.1` | Core ignores `getheaders` from a non-whitelisted peer while it thinks it is in initial block download. After the harness has mined blocks it is not, but the whitelist removes the risk | src/net_processing.cpp:1931-1934; src/init.cpp:405, :1319 |
| `rpcuser`, `rpcpassword` | RPC credentials (a random password). Without them Core uses a cookie file instead; the harness supports that with `--cookie-file` | src/httprpc.cpp:236-247, src/rpc/protocol.cpp:69-85 |
| *(no `rpcbind` or `rpcallowip`)* | without `rpcallowip`, RPC listens on loopback only (`rpcbind` would even be ignored): reachable only from this Mac. RPC port is **18332** | src/httpserver.cpp:327-332; src/chainparamsbase.cpp:62 |

The conf file is read from the data directory (`<datadir>/dogecoin.conf`; src/util.cpp:594-620, doc/files.md). Keys are
plain `key=value` lines and `#` starts a comment (src/util.cpp:603-625, boost config parser); there are **no `[section]`
headers** in this version, so do not copy sections from Bitcoin guides.

**For the reorg test (check o) you need no extra setting.** `invalidateblock` and `reconsiderblock` are normal RPCs in this
source, only hidden from `help`. The check probes `invalidateblock` with an unknown hash. If your binary answers "Method not
found" (-32601), only the reorg part is skipped and the report says so. Run the reorg test on a throwaway chain only:
it invalidates one block and leaves it invalid until the check calls `reconsiderblock`.

## 3. Start the node

Pick the program you have. Both read the config above.

Command line daemon (if your download contains `dogecoind`; the path below is only an example):

```sh
./dogecoin-1.14.9/bin/dogecoind -datadir="$HOME/dogejs-regtest" -daemon
```

`-daemon` runs it in the background (src/init.cpp:341, src/bitcoind.cpp:152-155). To watch the log live instead, run it in
the foreground with `-printtoconsole` (src/init.cpp:466) and use a second Terminal window for everything else; Ctrl-C to
stop is the usual behaviour but is **unconfirmed** here.

Desktop app (the `.dmg` route; the program inside the app is `Dogecoin-Qt.app/Contents/MacOS/Dogecoin-Qt`, Makefile.am:94):

```sh
/Applications/Dogecoin-Qt.app/Contents/MacOS/Dogecoin-Qt -datadir="$HOME/dogejs-regtest"
```

(`/Applications` is where you would have dragged the app; **unconfirmed**. A window opens; quit the app to stop the node.)

Check that it is up, that it is regtest, and that P2P is listening (for the light-node check):

```sh
dogecoin-cli -datadir="$HOME/dogejs-regtest" getblockchaininfo     # expect "chain": "regtest" (src/rpc/blockchain.cpp:1181)
nc -z 127.0.0.1 18444 && echo "P2P port open"                      # nc ships with macOS (unconfirmed); no output means P2P is not listening
```

(`dogecoin-cli` reads the same config, so it also picks up `regtest=1`: src/bitcoin-cli.cpp:107-112.) You can skip both
checks: the harness verifies the chain itself, and check r skips with an explanation when nothing listens on the P2P port.

## 4. Install the DogeJS packages the harness uses

From this repository folder, with Node 20 or newer (`node -v`):

```sh
npm install                       # once: installs core, backends, light-node and cli from their git tags and builds them
```

The harness imports the **built** packages from `node_modules/@dogejs/`: `core`, `backends`, `node` (check r and p) and `cli/dist/cli.mjs` (check q). If one is missing, the checks that need it skip with the exact path they looked for; the others still run.

## 5. Run the harness

```sh
node scripts/regtest.mjs --self-test          # optional first step: no node needed, proves only the harness logic (about 70 seconds; ends with SELF-TEST PASSED: 39/39 and exit code 0)

export DOGE_RPC_USER=dogejs
node scripts/regtest.mjs --password-file "$HOME/dogejs-regtest/rpc-password.txt" --json report.json
```

**Expected run time (an estimate, not measured on a real node).** The first run mines about 62 blocks to get mature funds
(regtest coinbase maturity is 60 blocks: src/chainparams.cpp:423; the wallet treats a coinbase as spendable at depth 61:
src/auxpow.cpp:64-69) plus a few hundred more over the checks. Blocks are instant. The pieces that wait on purpose are
check o (about 5 seconds of polling and one 1.2 second pause so the new block differs from the invalidated one), check q
(about 25 short child processes, a few seconds in total) and check r (a P2P handshake and a header sync of a few hundred
headers). I expect **1 to 3 minutes** for all 18 checks. For comparison, all 18 checks against the in-process fake node took
about 13 seconds on a 2-core Linux VM. If your run takes much longer, rerun with `--verbose` and look at which RPC is slow.
You can run the harness repeatedly on the same data directory.

Defaults: URL `http://127.0.0.1:18332/` (the regtest RPC port; set `DOGE_RPC_URL` or `--url` to change it), P2P
`127.0.0.1:18444`. Credentials come from `DOGE_RPC_USER` plus `--password-file` (or `DOGE_RPC_PASSWORD`; avoid `--password`,
since command line arguments are visible to other users in `ps`), or from `--cookie-file <datadir>/regtest/.cookie` when no
`rpcpassword` is configured (doc/files.md lists `.cookie` among the chain's data files).

| Flag | Meaning |
| --- | --- |
| `--list` | print the checks and exit |
| `--only j,12,genesis-hashes` | run only these (letters a-r, numbers 1-18, or names) |
| `--keep-going` | inside a check, keep going after a failed assertion (default: a check stops at its first failed assertion; the *other* checks always still run). Use it the first time you look at a failure |
| `--verbose` | print every passing assertion and every RPC call (key-bearing calls are redacted) |
| `--json report.json` | also write a machine-readable report (no credentials in it) |
| `--p2p host:port` | the node's P2P address for check r (default `127.0.0.1:18444`; loopback only) |
| `--cli path` | the built command-line tool for check q (default `node_modules/@dogejs/cli/dist/cli.mjs`) |
| `--node-dist path` | the built `@dogejs/node` for checks p and r (default: the installed package) |
| `--stop` | after the regtest check, send `stop` to the node (handy when you only have the desktop app) |
| `--self-test` | run against the built-in FAKE node, FAKE P2P peer and (if built) the real command-line tool |
| `--timeout <ms>`, `--allow-remote` | per-request timeout; allow a non-local RPC or P2P host (do not) |

A good first session: `--only a,p --verbose` (is everything wired up), then `--only j,k,l,m --keep-going`, then the rest.

## 6. Reading the output

```
[d/4] P2PKH spend: build, sign, broadcast, confirm
    note: compressed: builder fee 0.00226000 DOGE (226000 koinu), size 226, estimate 226
PASS  [d/4] p2pkh-spend (76/76 assertions, 66 ms)
```

* `PASS`: every assertion in the check held. `FAIL`: at least one did not, or the check hit an error; the lines under it
  say which (`- label: expected X but got Y`). `SKIP`: the check could not run (for example the node has no wallet, the
  P2P port is closed, or the command-line tool is not built); the reason is printed and the exit code stays 0.
* `skipped part:` means one part of a check could not run and the rest did (for example the four CLI commands that need an
  address index, or the reorg part without `invalidateblock`). The check line then says `[n part(s) skipped]`.
* `note:` is information. `WARN:` is something unexpected that does not by itself mean DogeJS is wrong.
* The summary at the end counts PASS, FAIL, SKIP, warnings and skipped parts. **Exit code 0** = no check failed, **1** = at
  least one failed, **2** = refused, unreachable, or bad usage (for example the node is not regtest).
* Things worth knowing, by design:
  * Check **e** tells you whether your node enforces standardness. If it prints the "does NOT enforce standardness"
    warning, add `acceptnonstdtxn=0` to the conf and restart the node.
  * Check **e3** reports whether `sendrawtransaction` accepts a soft-dust transaction without the extra 0.01 DOGE. From the
    source it should (src/validation.cpp:798 versus src/rpc/rawtransaction.cpp:896). A single regtest node cannot test the
    peer relay path.
  * Checks **e2** and **k** can legitimately be defeated by Core's "free by priority" exemption (src/validation.cpp:790) if a
    coin is very old or large. The harness funds a fresh small coin right before.
  * Check **k** sends one transaction whose fee DogeJS's relative guard calls too high (5 DOGE on a small transaction). The
    node is expected to accept it (the relative guard is DogeJS policy; Core only has `-maxtxfee`). The check prints what the
    node did and does not fail either way.
  * Check **q** warns when the CLI does not refuse a double spend by itself. That is a known gap in the CLI, not a failure of
    the check (section 7).
  * Check **l** prints a diagnostic block for every multisig failure: the scriptSig as pushes, the redeem script, how DogeJS
    read the input (which keys signed, which are missing, how many invalid, `complete`), what `verifyInput` said, and for each
    signature the key index it verifies against.

## 7. Reading the results: what each failure means and where to look

First rule: **a FAIL means the two sides disagree.** The label names the assertion. Decide with the node's own message and
the Core source cited in the label which side is right.

| You see | It most likely means | Look at |
| --- | --- | --- |
| Exit 2, "REFUSING TO RUN" | the node is not regtest. Nothing was sent except `getblockchaininfo` | your `dogecoin.conf` (`regtest=1`) |
| Exit 2, "HTTP 401" | wrong RPC login | `rpcuser` / password file |
| Exit 2, "cannot reach the node" | node not running, wrong port, or `server=1` missing | node log |
| a/1 or most checks SKIP, "no wallet" | the node runs without a wallet (`-disablewallet`) | node build and flags |
| b/2, c/3 `node validates DogeJS address`, signature verification fails | address, WIF or message-signing code disagrees with Core | `core` (address.ts, message.ts) |
| d/4 `node accepts`, decode mismatch, `stored exactly the bytes` | transaction serialization or signing | `core` (transaction.ts, sign.ts, builder.ts) |
| e/5 `node relayfee equals ...` | policy constants differ from your binary (a release may differ from the 1.14.99 source) | `core` fees.ts; your node version |
| e/5 "does NOT enforce standardness" (WARN) | node started without `acceptnonstdtxn=0` | conf |
| f/6 case 3 throws "scriptSig" | DogeJS cannot read Core's partial multisig scriptSig. **The most likely first real failure.** Run `--only l --keep-going` for the diagnostic | `core` sign.ts |
| h/8 `capabilities`, `UNSUPPORTED` | `txindex=1` is missing (check a warns), otherwise a backend mapping problem | conf; `backends` core-rpc.ts |
| j/10 `on-chain vout[i] equals the builder's output` | the builder's reported outputs are not what was serialized | `core` builder.ts |
| j/10 `fee on chain ... equals the fee the builder reported` | fee arithmetic in subtract-fee or sweep mode is off by some koinu | `core` builder.ts (Core wallet.cpp:2494-2534, :2599-2617) |
| j/10 `paid exactly its share` | the equal split or the "lowest index pays the remainder" rule differs from what was built | `core` builder.ts |
| j/10 `node accepts the transaction` | signing is right but the node's policy refused: read the node message (dust, fee below minimum) | `core` fees.ts / policy |
| k/11 `reported fee equals inputs minus outputs as the node sees them` | `checkTransactionFee` reads the prevouts wrongly (value or script) | `core` feecheck.ts |
| k/11 `a transaction checkTransactionFee passes is accepted` fails | the fee check passes something the node refuses: its relay minimum is too low | `core` fees.ts, feecheck.ts |
| k/11 `the node rejects it` (below minimum) fails | the node accepted a low fee: priority exemption (see e2) or a different `minrelaytxfee` | node conf; not a DogeJS bug unless `getnetworkinfo.relayfee` differs |
| l/12 `DogeJS can read the scriptSig the node produced` | `inspectMultisigInput` rejects a scriptSig Core made | `core` sign.ts. The diagnostic lists the pushes: expect `OP_0`, one signature (about 71 bytes) per signer, then the redeem script |
| l/12 `sees exactly key i signed`, "verifies against key index: none" | the signature does not verify for the key the harness expects: sighash or script code differs (for example the redeem script, not the P2SH script, is the script code) | `core` sign.ts (`verifyInputSignature`) |
| l/12 `byte-identical whichever of keys ... signed first` | Core's signature order or the harness's reading changed | harness, then Core `CombineSignatures` (src/script/sign.cpp:231-283) |
| m/13 `read back ... byte-identical`, `FILE_CHECKSUM` on an unedited file | the writer and reader disagree | `core` txfile.ts, json.ts |
| m/13 `descriptor: address equals the node createmultisig address` | multisig script or P2SH address construction differs from Core | `core` script / address code |
| m/13 `assembled from the file equals the node's own` | the file's scriptSig assembly differs from Core's | `core` txfile.ts (`CombineSignatures` format) |
| n/14 `getNetwork() returns "regtest"` fails | the embedded genesis hash is wrong, or the node is not what it says | `backends` networks.ts, core-rpc.ts |
| n/14 `a never-existing outpoint is "unknown"` or `"spent"` says unknown | `txindex=1` missing, or Core's `gettxout` / `getrawtransaction` fall-through changed | conf; `backends` core-rpc.ts |
| n/14 `inputs[i]: ...` | Core's `vin` JSON is read wrongly (coinbase vin has `coinbase`, no `txid`) | `backends` core-rpc.ts (src/rpc/rawtransaction.cpp:72-96) |
| o/15 `"seen" fires` or `"confirmed" fires` | the transaction watcher or its polling | `backends` tx-watch.ts, poller.ts |
| o/15 `the watcher reports "reorged"` fails | the reorg is not noticed after the block is invalidated | `backends` tx-watch.ts |
| o/15 part skipped: `no invalidateblock RPC` | your binary lacks the hidden RPC. Not a failure | node build |
| p/16 any hash mismatch | one embedded hash is wrong (the label says core or backends or @dogejs/node), or the node is not the regtest the source describes | `core` networks.ts, `backends` networks.ts, `light-node` params.ts |
| q/17 `CLI hygiene: ... printed a secret` | **serious**: the tool printed the RPC login or a key | `cli` (redaction in io.ts) |
| q/17 `sign: ... byte-identical to core's own signInputs` | the CLI signs differently from core | `cli` sign.ts |
| q/17 `multisig: ... equals the node's own signing` | the CLI's multisig assembly differs from Core's | `cli` multisig.ts, `core` |
| q/17 `broadcast`/`watch --txid` exit code | the CLI's RPC path failed: read the printed exit and stderr | `cli` broadcast.ts, watch.ts |
| q/17 WARN `did not refuse the double spend by itself` | known gap: the CLI only refuses early when the backend says who spent the output, and Core never does | `cli` send.ts |
| q/17 SKIP `was not found` | the CLI is not built | `npm run build` in `cli`, or `--cli` |
| r/18 SKIP `nothing accepts P2P connections` | `listen=1` / port 18444 / `bind` | conf, section 2 |
| r/18 FAIL `syncs the headers`, with `peer closed ... banned ... [reject reason]` | the light node refused a header Core made. The reason is Core's: `bad-diffbits` points at the regtest difficulty rules, `late-legacy-block` / `early-auxpow-block` at the era change at height 20, `time-too-new` at the clock, `bad-version` at BIP65/66 heights 1351/1251 | `light-node` pow.ts, params.ts, chain.ts |
| r/18 `tip hash equals getbestblockhash` or a per-height hash differs | the light node follows a different chain, or ordering of hash bytes is wrong | `light-node` chain.ts, header.ts |
| r/18 `the light node reaches the node's height` after new blocks | the client does not follow announcements (`inv` or `headers`) | `light-node` sync.ts, p2p.ts |
| r/18 AuxPoW blocks fail | the AuxPoW header Core makes with `generate ... auxpow` is parsed or checked wrongly | `light-node` auxpow.ts |
| r/18 `proof ... is verified` fails, or `INVALID_PROOF` on a good proof | the partial merkle tree or merkleblock parsing differs from Core | `light-node` spv.ts, merkle.ts |

If many checks fail at once, the cause is usually outside DogeJS: wrong node version, no `txindex`, no wallet, or a chain that
already holds unusual state. Wipe the data directory (section 8) and run again before reading individual failures.

Send me (or the owners of the named packages) the `--json` report and the console output of any FAIL. Every RPC the harness
uses, with the Core source lines that confirm its parameters and result, is in `docs/RPC-REFERENCE.md`. What this proves and what
it does not: `docs/COVERAGE.md`.

## 8. Stop the node and wipe the regtest data

Stop (use whichever you have):

```sh
dogecoin-cli -datadir="$HOME/dogejs-regtest" stop                                          # src/rpc/server.cpp:268
node scripts/regtest.mjs --stop --password-file "$HOME/dogejs-regtest/rpc-password.txt"    # needs DOGE_RPC_USER; verifies "regtest" first
```

(or quit the Dogecoin-Qt app). Wait a few seconds until the process is gone.

Wipe: all chain data and the regtest wallet are inside the `regtest` sub-folder of the data directory; only
`dogecoin.conf` lives outside it (doc/files.md: "All content of the data directory, except for the `dogecoin.conf` file,
is chain-specific"; regtest data goes in `<datadir>/regtest/`). Look first, then delete:

```sh
ls "$HOME/dogejs-regtest"                   # expect: dogecoin.conf  rpc-password.txt  regtest
rm -r "$HOME/dogejs-regtest/regtest"        # a fresh chain on the next start (also what you need to change txindex)
# or remove everything, including the config and the password file:
rm -r "$HOME/dogejs-regtest"
```

Check the path before pressing Enter: `rm -r` cannot be undone, and **it must never be pointed at
`$HOME/Library/Application Support/Dogecoin`**. These are regtest coins; there is nothing in the regtest folder worth keeping.

## Files

```
scripts/regtest.mjs             the CLI (plain ESM, no build step)
scripts/lib/rpc.mjs             RPC client (exact amounts, chain guard, credential hygiene)
scripts/lib/context.mjs         assertion recorder and node helpers (fund, mine, sign, standardness probe)
scripts/lib/checks.mjs          checks a-i, and the list of all 18
scripts/lib/checks-tx.mjs       checks j-m (builder modes, fee check, multisig inspection, file formats)
scripts/lib/checks-backends.mjs checks n-p (backend network/UTXO/inputs, watching and reorg, genesis)
scripts/lib/checks-cli.mjs      check q (the built command-line tool as a child process)
scripts/lib/checks-node.mjs     check r (light node over P2P)
scripts/lib/fake-node.mjs       FAKE node used only by --self-test
scripts/lib/fake-chain.mjs      FAKE header chain and FAKE P2P peer used only by --self-test
scripts/lib/selftest.mjs        the self-test
docs/COVERAGE.md               which "not verified" items are covered, and what is not
docs/RPC-REFERENCE.md          every RPC used, with its Core source location
CHANGELOG.md                   changes to the harness
```

No dependencies are needed: only Node 20+ built-ins (`fetch`, `node:util` `parseArgs`, `node:http`, `node:net`,
`node:child_process`). This package is `private` and is not part of the normal `npm test`.

## Things I could not confirm from the Core clone

* Which macOS files a given release attaches (dmg versus tarball), and whether `dogecoind` and `dogecoin-cli` are in it.
* The install path of the app, Gatekeeper prompts, Apple Silicon behaviour, checksum verification on macOS (`shasum`),
  installing `gpg`, `openssl rand`, and whether `nc` is available for the port test.
* That Ctrl-C stops a foreground `dogecoind` cleanly.
* Whether the 1.14.9 release behaves like the 1.14.99 source for every RPC used (the harness prints the version). This
  includes the hidden RPCs `invalidateblock` / `reconsiderblock`, and the `auxpow` argument of `generate`.
* Anything about `.cookie` under regtest beyond what doc/files.md states.
* The exact run time on a real node.

## Licence

MIT, see [LICENSE](../LICENSE). DogeJS is an independent community project and is not affiliated with the Dogecoin Foundation.
