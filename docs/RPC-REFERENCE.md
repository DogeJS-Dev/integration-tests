# RPC reference: every Dogecoin Core RPC the harness uses

Source: a read-only local clone of github.com/dogecoin/dogecoin (master, commit
e7c9581519bea20a93d15b0e78b37e3e0905e589, version 1.14.99). Paths are relative to that clone. Line numbers are of the
function definition (`UniValue name(`) unless stated. All parameters are sent as proper JSON types (the type table in
`src/rpc/client.cpp:36-122` only matters for the command line client).

| RPC | Parameters the harness sends | Result fields the harness reads | Source |
| --- | --- | --- | --- |
| `getblockchaininfo` | none | `chain` (= `Params().NetworkIDString()`, "regtest" for regtest), `blocks` | src/rpc/blockchain.cpp:1181 (pushKV "chain" at +49); chain id string src/chainparams.cpp:383 |
| `getblockhash` | `[0]` (height) | hash string; compared with the regtest genesis `3d2160a3...73a5` | src/rpc/blockchain.cpp:654; genesis assert src/chainparams.cpp:450 |
| `getblockcount` | none | number | src/rpc/blockchain.cpp:196 |
| `getblockheader` | `[hash, true]` | `height`, `confirmations` | src/rpc/blockchain.cpp:679 (fields in blockheaderToJSON) |
| `getnetworkinfo` | none | `version`, `subversion`, `relayfee`, `incrementalfee`, `softdustlimit`, `harddustlimit` | src/rpc/net.cpp:437 |
| `generate` | `[nblocks]` (mines to a wallet address; `maxtries`, `auxpow` left at defaults) | array of block hashes | src/rpc/mining.cpp:175 |
| `getbalance` | none (total available balance) | amount | src/wallet/rpcwallet.cpp:660 |
| `listunspent` | `[1]` (minconf) | `txid`, `vout` | src/wallet/rpcwallet.cpp:2584 |
| `getnewaddress` | none | address | src/wallet/rpcwallet.cpp:109 |
| `sendtoaddress` | `[address, "N.NNNNNNNN"]` (amount as an exact decimal string: `AmountFromValue` accepts number or string, src/rpc/server.cpp:124-133) | txid | src/wallet/rpcwallet.cpp:380 |
| `importprivkey` | `[wif, "", false]` (label, rescan=false) | null | src/wallet/rpcdump.cpp:83 |
| `dumpprivkey` | `[address]` | WIF | src/wallet/rpcdump.cpp:551 |
| `signmessage` | `[address, message]` | base64 signature | src/wallet/rpcwallet.cpp:489 |
| `signmessagewithprivkey` | `[wif, message]` | base64 signature | src/rpc/misc.cpp:389 |
| `verifymessage` | `[address, signature, message]` (note the order) | boolean | src/rpc/misc.cpp:335 |
| `validateaddress` | `[address]` | `isvalid`, `scriptPubKey`, `ismine`, `isscript`, `pubkey`, `iscompressed` | src/rpc/misc.cpp:152 (DescribeAddressVisitor above it) |
| `createmultisig` | `[nrequired, [hex pubkeys]]` | `address`, `redeemScript` | src/rpc/misc.cpp:292 (helper `_createmultisig_redeemScript` just above) |
| `addmultisigaddress` | `[nrequired, [hex pubkeys]]` | address | src/wallet/rpcwallet.cpp:1076 |
| `decodescript` | `[hex]` | `type`, `reqSigs`, `p2sh` | src/rpc/rawtransaction.cpp:536 |
| `decoderawtransaction` | `[hex]` | `txid`, `size`, `version`, `locktime`, `vin[]{txid,vout,scriptSig.hex,sequence}`, `vout[]{value,n,scriptPubKey{hex,type,addresses}}` | src/rpc/rawtransaction.cpp:467; fields in `TxToJSON` and `ScriptPubKeyToJSON` of the same file |
| `getrawtransaction` | `[txid, true]` or `[txid, false]` | `hex`, `confirmations`, `blockhash`, `blocktime`, `vout[]`; error -5 text depends on `-txindex` | src/rpc/rawtransaction.cpp:127; lookup incl. the no-txindex "slow" path src/validation.cpp:1073-1117 |
| `gettxout` | `[txid, n]` | `value`, `confirmations`, `coinbase`, `scriptPubKey.hex`; `null` when spent | src/rpc/blockchain.cpp:1008 |
| `getrawmempool` | none | txid array | src/rpc/blockchain.cpp:461 |
| `sendrawtransaction` | `[hex]` (`allowhighfees` left false) | txid; errors -22 (decode), -25 (missing inputs), -26 (rejected, message `"<code>: <reason>"`), -27 (already in chain) | src/rpc/rawtransaction.cpp:863; `fLimitFree=false` at :896; error mapping :909-917; codes src/rpc/protocol.h:50-59 |
| `signrawtransaction` | `[hex, [{txid,vout,scriptPubKey,redeemScript,amount}], [wif...], "ALL"...]` (3rd and 4th optional) | `hex`, `complete`, `errors` | src/rpc/rawtransaction.cpp:597 (concatenated hex variants are merged: :667-672) |
| `estimatesmartfee` | `[nblocks]` | `feerate` (-1 when no data) | src/rpc/mining.cpp:887 |
| `stop` | none (only with `--stop`) | string | src/rpc/server.cpp:268 |
| `testmempoolaccept` | `[[hex]]`, probed only | `allowed` | **does not exist in this tree** (no match for the name anywhere under src/); the harness calls it, treats "method not found" (-32601, src/rpc/protocol.h:37) as "not available" and otherwise uses `sendrawtransaction` |

HTTP behaviour relied on (by the harness client and by `CoreRpcBackend`): RPC errors come back as HTTP 500 with a JSON
error object, method-not-found as HTTP 404 (src/httprpc.cpp:70-85); bad credentials HTTP 401 (src/httprpc.cpp:179,193).

## Regtest facts the checks rely on

| Fact | Source |
| --- | --- |
| Regtest P2PKH 0x6f, P2SH 0xc4, WIF 0xef | src/chainparams.cpp:472-474 |
| Coinbase maturity 60 on regtest | src/chainparams.cpp:423 (consensus check src/validation.cpp:1433) |
| Wallet treats a coinbase as spendable at depth `maturity + 1` = 61 | src/auxpow.cpp:64-69 |
| Block subsidy 500000 DOGE for heights below 150 (halving interval 150), then 10000 DOGE flat after 900 | src/dogecoin.cpp:125-147; src/chainparams.cpp:384 (`nSubsidyHalvingInterval = 150`), :422 (`fSimplifiedRewards`) |
| **Regtest does not require standard transactions by default**: `fRequireStandard = false` | src/chainparams.cpp:458; `-acceptnonstdtxn` (help only with -help-debug) src/init.cpp:477, applied at :1063 |
| Default regtest RPC port 18332, P2P 18444, data subdirectory `regtest` | src/chainparamsbase.cpp:62-63; src/chainparams.cpp:443 |
| Sub-0.001 DOGE outputs are non-standard ("dust"); OP_RETURN script over 83 bytes non-standard ("scriptpubkey"); second OP_RETURN "multi-op-return"; tx version > 2 "version" | src/policy/policy.cpp:51,63,100,110,117 |
| `sendrawtransaction` fee rule: reject when `fee < minrelayfee(size)` unless the transaction's input priority exceeds `COIN*144/250` (reason "insufficient priority"); the 0.01 DOGE soft-dust surcharge is NOT applied on this path | src/validation.cpp:790-792 (rule), :798 (surcharge, only when `fLimitFree`), src/rpc/rawtransaction.cpp:896 (`fLimitFree = false`), src/txmempool.h:47-56 |
| Absurd-fee ceiling `-maxtxfee` default 100 DOGE, strict `>` | src/validation.h:62, src/validation.cpp:818-821 |
| Signature nonce: RFC 6979, no extra entropy unless `test_case != 0`; compact signatures also RFC 6979 | src/key.cpp:169-182 (`Sign`), :198-212 (`SignCompact`) |

## Added in 0.2.0 (checks j-r)

All line numbers are from a local clone of github.com/dogecoin/dogecoin (master, 1.14.99).

| RPC | Used by | Source |
| --- | --- | --- |
| `getbestblockhash` | r | src/rpc/blockchain.cpp (tip hash for the light-node comparison) |
| `getblock <hash> [verbose]` | n, o, r | src/rpc/blockchain.cpp:775 |
| `getblockheader` | r | src/rpc/blockchain.cpp:120-145 (`blockheaderToJSON`: hash, confirmations, height, version, merkleroot, time, nonce, bits, previousblockhash) |
| `getrawtransaction <txid> true` | j, k, n | vin of a coinbase has `coinbase` and no `txid`: src/rpc/rawtransaction.cpp:72-96; no `prevout` is given |
| `gettxoutproof [txids] [blockhash]` | r | src/rpc/rawtransaction.cpp:240 |
| `verifytxoutproof <proof>` | r | src/rpc/rawtransaction.cpp:320 |
| `invalidateblock <hash>` | o | src/rpc/blockchain.cpp:1464, registered hidden at :1887 |
| `reconsiderblock <hash>` | o | src/rpc/blockchain.cpp:1502, registered hidden at :1888 |
| `generate nblocks [maxtries] [auxpow]` | r | src/rpc/mining.cpp:100-215; the `auxpow` argument builds AuxPoW blocks via `CAuxPow::initAuxPow` (src/auxpow.cpp:209) |
| `createmultisig` | m | key order is kept as given |

Regtest facts: RPC port 18332 (src/chainparamsbase.cpp:62); P2P port 18444 (src/chainparams.cpp:443); AuxPoW from height 20, legacy
blocks refused from then on (src/chainparams.cpp:426-431, src/validation.cpp:3072); the miner uses a non-legacy version with chain ID 0x62
(src/miner.cpp:154-158), so plain `generate` keeps working; `DisconnectTip` puts transactions back in the mempool (src/validation.cpp:2266);
`getheaders` is ignored during initial block download unless the peer is whitelisted (src/net_processing.cpp:1931); `-bind` src/init.cpp:372,
`-listen` :379, `-whitelist` :405.
