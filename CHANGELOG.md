# Changelog

## 0.2.1

* Fixed: the watcher check (o) left a transaction watcher polling after it finished, so `--self-test` printed `SELF-TEST PASSED: 39/39` but the process never exited. Every watcher is now stopped in a `finally`; the self-test exits 0 in about 70 seconds.
* README: step-by-step Mac runbook table at the top, how to report failures, `npm run build:libs`, current package versions.

## 0.2.0

* Updated to `@dogejs/core` 0.3 and `@dogejs/backends` 0.2.
* Nine new numbered checks (j-r, 10-18): subtract-fee and sweep, `checkTransactionFee`, multisig inspection against node-signed
  inputs, file formats v2, backend network/UTXO/inputs, transaction watching through a reorg, genesis hashes, the built CLI as a
  child process, and the light node over P2P with `gettxoutproof` verification.
* New options `--p2p`, `--cli`, `--node-dist`. Checks can report skipped parts and still pass.
* Self-test extended: new checks, fault injection for each, a fake P2P peer, chain refusal and secret hygiene (including child process arguments) re-tested. 39 self-tests.
* README: the node conf now has `listen=1`, `bind=127.0.0.1`, `whitelist=127.0.0.1`; run-time estimate; "reading the results" table.
* docs/COVERAGE.md remapped to all current reports; docs/RPC-REFERENCE.md extended.

## 0.1.0

* First version: checks a-i against a regtest node, `--self-test` with a fake node.
