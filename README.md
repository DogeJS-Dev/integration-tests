<p align="center"><img src="docs/logo.png" alt="DogeJS" width="220"></p>

# DogeJS Integration Tests

A hand-run harness that checks DogeJS against a real Dogecoin Core node in regtest mode.

[Live demo](https://dogejs.com/) · [Documentation](docs/REFERENCE.md) · [All DogeJS projects](https://github.com/DogeJS-Dev)

<p align="center"><img src="docs/hero.jpg" alt="The harness running its self-test in a terminal" width="900"></p>

## What it does

- Runs DogeJS against a **real Dogecoin Core node in regtest mode** and checks that the two agree: addresses, keys, message signatures, transactions, fees, multisig and the shared file formats.
- Checks the `CoreRpcBackend`, transaction watching through a reorg, and the genesis hashes.
- Runs the built command-line tool as a child process, and the light node syncing headers over P2P and checking `gettxoutproof` proofs.
- Refuses to touch anything that is not regtest, and keeps credentials out of its reports.
- Has a self-test that runs the whole harness against a fake in-process node, so you can see it work before you set up a real one.

## Try it

There is no web page for this one: it needs a Dogecoin Core node that you start yourself. See the runbook in [docs/REFERENCE.md](docs/REFERENCE.md) (install Core, make a regtest config, start the node, run the harness). The product pages live at <https://dogejs.com/>.

One command shows the list of checks, with no node needed:

```sh
node scripts/regtest.mjs --list
```

## Screenshots

<p align="center"><img src="docs/integration-list.png" alt="The list of checks the harness runs against a node." width="720"></p>
<p align="center"><em>The list of checks the harness runs against a node.</em></p>

## Install

This package is private and not on npm. Clone the repository and install; npm fetches core, backends, light-node and cli from their git tags and builds them:

```sh
git clone https://github.com/DogeJS-Dev/integration-tests.git
cd integration-tests
npm install
```

Prove that the harness itself works (about a minute; it runs against a fake node and needs no Dogecoin software):

```sh
npm test       # syntax check, then the 39-test self-test
```

List the checks:

<!-- run-sh -->
```sh
node scripts/regtest.mjs --list
```

Run it against a real regtest node (see the runbook for how to start one):

```sh
export DOGE_RPC_USER=dogejs
node scripts/regtest.mjs --password-file "$HOME/dogejs-regtest/rpc-password.txt" --keep-going --json report.json
```

## How it works

The harness talks to the node's JSON-RPC, first verifying that the chain is `regtest` and refusing to continue otherwise. Each check builds or signs something with DogeJS, asks the real node to accept or reproduce it, and compares the results byte for byte. Failures name the package to look at (section 7 of the reference). Exit code 0 means no check failed, 1 at least one failed, and 2 means it refused, could not connect, or was used wrongly.

## Works with

- Checks [core](https://github.com/DogeJS-Dev/core), [backends](https://github.com/DogeJS-Dev/backends), [light-node](https://github.com/DogeJS-Dev/light-node) and the [cli](https://github.com/DogeJS-Dev/cli), which it imports from their git tags.

## Status

Version 0.2.1, and the package is private. **The harness has never been run against a real node**: none could run where it was written. The only thing that has been run is `--self-test`, which runs it against a fake node and a fake P2P peer. A passing self-test proves that the harness logic runs; it does not prove that DogeJS agrees with Dogecoin Core. Expect to fix a few harness mistakes on the first real run. The new features of the latest core and light-node versions (PSBT, `@dogejs/node/verify`) have no regtest check yet.

## Contributing

Bug reports, ideas and pull requests are welcome. Read the [contributing guide](https://github.com/DogeJS-Dev/.github/blob/main/CONTRIBUTING.md) first: small, tested, explained.

```sh
npm install
npm test
```

Report a security problem privately to hello@dogejs.com, never in a public issue. See [SECURITY.md](SECURITY.md).

The maintainers keep one combined development workspace for all DogeJS projects and publish each project from it as a repository of its own. An accepted pull request is applied there and appears here with the next release.

## Licence

MIT, see [LICENSE](LICENSE).
