#!/usr/bin/env node
// DogeJS regtest integration harness.
//
// Runs numbered, independent checks of @dogejs/core and @dogejs/backends against a REAL Dogecoin Core node in
// REGTEST mode (a private chain with no value). It refuses to run against any other chain.
//
// Nothing in this file has been run against a real node by its author (none was available): see README.md and
// docs/COVERAGE.md. `--self-test` runs the harness against a FAKE in-process server; that proves the harness logic
// runs, NOT that DogeJS agrees with Dogecoin Core.
import { parseArgs } from 'node:util';
import { writeFileSync } from 'node:fs';
import { RpcClient, resolveCredentials } from './lib/rpc.mjs';
import { Ctx, T } from './lib/context.mjs';
import { CHECKS } from './lib/checks.mjs';
import { FatalError, SkipSignal, AssertAbort } from './lib/util.mjs';

const VERSION = '0.2.1';
const DEFAULT_URL = 'http://127.0.0.1:18332/'; // regtest RPC port: src/chainparamsbase.cpp:62

const HELP = `DogeJS regtest integration harness ${VERSION}

Usage: node scripts/regtest.mjs [options]

Connection (the node must be Dogecoin Core running with -regtest -server; see README.md):
  --url <url>             RPC URL (env DOGE_RPC_URL, default ${DEFAULT_URL})
  --user <name>           RPC user (env DOGE_RPC_USER)
  --password-file <path>  file holding the RPC password (preferred over --password)
  --password <pw>         RPC password (env DOGE_RPC_PASSWORD; a flag is visible in the process list, prefer the env var)
  --cookie-file <path>    read "__cookie__:<password>" from the node's .cookie file instead
  --allow-remote          allow a non-loopback host (RPC passwords travel unencrypted: do not)
  --timeout <ms>          per-RPC timeout (default 30000)
  --p2p <host:port>       the regtest node's P2P address for the light-node check (env DOGE_P2P, default 127.0.0.1:18444, Core's regtest port)
  --cli <path>            the built command-line tool for the CLI check (default node_modules/@dogejs/cli/dist/cli.mjs; env DOGEJS_CLI)
  --node-dist <path>      the built @dogejs/node for the light-node check (default: import "@dogejs/node"; env DOGEJS_NODE_DIST)

Running:
  --list                  list the checks and exit
  --only <ids>            comma list of checks: letters a-r, numbers 1-18 or names (default: all)
  --keep-going            inside a check, keep evaluating assertions after a failed one (default: a check stops at its first
                          failed assertion; other checks always still run)
  --verbose               print every passing assertion and every RPC call (keys and signing calls are redacted)
  --json <path>           write a machine-readable report to <path>
  --stop                  verify the chain, then send the "stop" RPC to the (regtest) node and exit
  --self-test             run the harness against a built-in FAKE node (no real node needed; proves harness logic only)
  --help                  this text

Exit codes: 0 all checks passed or skipped, 1 at least one check failed, 2 refused/unreachable/usage error.`;

export function parseCli(argv, env = {}) {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      url: { type: 'string' },
      user: { type: 'string' },
      password: { type: 'string' },
      'password-file': { type: 'string' },
      'cookie-file': { type: 'string' },
      'allow-remote': { type: 'boolean' },
      timeout: { type: 'string' },
      p2p: { type: 'string' },
      cli: { type: 'string' },
      'node-dist': { type: 'string' },
      list: { type: 'boolean' },
      only: { type: 'string' },
      'keep-going': { type: 'boolean' },
      verbose: { type: 'boolean' },
      json: { type: 'string' },
      stop: { type: 'boolean' },
      'self-test': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  const timeoutMs = values.timeout === undefined ? 30_000 : Number(values.timeout);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 600_000) throw new FatalError('--timeout must be an integer between 100 and 600000 (ms)');
  return {
    url: values.url ?? env.DOGE_RPC_URL ?? DEFAULT_URL,
    user: values.user ?? env.DOGE_RPC_USER,
    password: values.password ?? env.DOGE_RPC_PASSWORD,
    passwordFile: values['password-file'],
    cookieFile: values['cookie-file'] ?? env.DOGE_RPC_COOKIE_FILE,
    allowRemote: !!values['allow-remote'],
    timeoutMs,
    p2p: values.p2p ?? env.DOGE_P2P ?? '127.0.0.1:18444', // regtest default P2P port: src/chainparams.cpp:443
    cli: values.cli ?? env.DOGEJS_CLI,
    nodeDist: values['node-dist'] ?? env.DOGEJS_NODE_DIST,
    list: !!values.list,
    only: values.only,
    keepGoing: !!values['keep-going'],
    verbose: !!values.verbose,
    json: values.json,
    stop: !!values.stop,
    selfTest: !!values['self-test'],
    help: !!values.help,
  };
}

export function selectChecks(spec) {
  if (!spec) return CHECKS;
  const wanted = new Set();
  for (const raw of spec.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    const hit = CHECKS.find((c) => c.id === raw || String(c.num) === raw || c.name === raw);
    if (!hit) throw new FatalError(`--only: unknown check "${raw}". Use --list to see the ids.`);
    wanted.add(hit.id);
  }
  if (wanted.size === 0) throw new FatalError('--only: no checks given');
  return CHECKS.filter((c) => wanted.has(c.id));
}

async function loadLibs() {
  try {
    const [core, backends] = await Promise.all([import('@dogejs/core'), import('@dogejs/backends')]);
    return { core, backends };
  } catch (e) {
    throw new FatalError(
      `cannot import @dogejs/core and @dogejs/backends (${e && e.code}). Run npm install first ` +
        'and run this from the repository folder so the packages resolve.',
    );
  }
}

/**
 * Runs the selected checks and returns the report. Throws FatalError for refusal/connection problems.
 * `conn` is {url, user, password, ...}; `mode` labels the report.
 */
export async function runHarness({ opts, conn, io, libs, mode: modeArg, fetchImpl }) {
  const out = io.out;
  const mode = modeArg || 'real regtest node';
  const rpc = new RpcClient({ url: conn.url, user: conn.user, password: conn.password, timeoutMs: opts.timeoutMs, allowRemote: opts.allowRemote, verbose: opts.verbose, log: out, fetchImpl });
  const selected = selectChecks(opts.only);
  const started = new Date();

  out(`DogeJS regtest harness ${VERSION}  (${mode})`);
  out(`node RPC: ${rpc.hostLabel}`);
  const info = await rpc.verifyRegtest(); // throws FatalError unless chain === "regtest"
  out(`chain guard: node reports chain "regtest" and the regtest genesis block, continuing (height ${info.blocks})`);

  if (opts.stop) {
    await rpc.call('stop');
    out('sent "stop" to the regtest node');
    return { stopped: true, checks: [], summary: { pass: 0, fail: 0, skip: 0, warnings: 0 } };
  }

  const ctx = new Ctx({ ...libs, rpc, opts: { ...opts, conn }, log: out });
  const results = [];
  let fatal = null;
  for (const check of selected) {
    out(`\n[${check.id}/${check.num}] ${check.title}`);
    const t = new T({ keepGoing: opts.keepGoing, log: out, verbose: opts.verbose });
    const t0 = Date.now();
    let status = 'PASS';
    let error;
    try {
      await check.fn(t, ctx);
      if (t.assertions.some((a) => !a.ok)) status = 'FAIL';
      else if (t.assertions.length === 0 && t.skippedParts.length > 0) {
        status = 'SKIP';
        error = t.skippedParts.map((p) => `${p.part}: ${p.reason}`).join(' | ');
      }
    } catch (e) {
      if (e instanceof SkipSignal) {
        status = 'SKIP';
        error = e.message;
      } else if (e instanceof AssertAbort) {
        status = 'FAIL';
      } else if (e instanceof FatalError) {
        status = 'FAIL';
        error = e.message;
        fatal = e;
      } else {
        status = 'FAIL';
        error = `${e && e.name}: ${e && e.message}`;
        if (opts.verbose && e && e.stack) out(e.stack.split('\n').slice(0, 6).join('\n'));
      }
    }
    const failed = t.assertions.filter((a) => !a.ok);
    const rec = {
      id: check.id,
      num: check.num,
      name: check.name,
      title: check.title,
      status,
      durationMs: Date.now() - t0,
      assertions: { total: t.assertions.length, passed: t.assertions.length - failed.length, failed: failed.length },
      failures: failed.map((a) => ({ label: a.label, detail: a.detail })),
      notes: t.notes,
      warnings: t.warnings,
      skippedParts: t.skippedParts,
      ...(error ? { error } : {}),
    };
    results.push(rec);
    const tail = `${rec.assertions.passed}/${rec.assertions.total} assertions, ${rec.durationMs} ms`;
    if (rec.skippedParts.length) for (const p of rec.skippedParts) out(`      skipped part: ${p.part} -- ${p.reason}`);
    out(`${status.padEnd(4)}  [${check.id}/${check.num}] ${check.name} (${tail})${rec.skippedParts.length && status === 'PASS' ? ` [${rec.skippedParts.length} part(s) skipped]` : ''}${error ? `\n      ${status === 'SKIP' ? 'reason' : 'error'}: ${error}` : ''}`);
    for (const f of failed) out(`      - ${f.label}${f.detail ? `: ${f.detail}` : ''}`);
    if (fatal) break;
  }

  const summary = {
    pass: results.filter((r) => r.status === 'PASS').length,
    fail: results.filter((r) => r.status === 'FAIL').length,
    skip: results.filter((r) => r.status === 'SKIP').length,
    warnings: results.reduce((n, r) => n + r.warnings.length, 0),
    skippedParts: results.reduce((n, r) => n + r.skippedParts.length, 0),
    notRun: selected.length - results.length,
  };
  const report = {
    tool: 'dogejs-integration-regtest',
    version: VERSION,
    mode,
    startedAt: started.toISOString(),
    finishedAt: new Date().toISOString(),
    node: { host: rpc.hostLabel, chain: info.chain, heightAtStart: info.blocks },
    options: { only: opts.only ?? null, keepGoing: opts.keepGoing },
    summary,
    checks: results,
    ...(fatal ? { aborted: fatal.message } : {}),
  };
  out('\n==== summary ====');
  for (const r of results) out(`${r.status.padEnd(4)}  ${r.id}/${r.num}  ${r.name}${r.warnings.length ? `  (${r.warnings.length} warning(s))` : ''}${r.skippedParts.length ? `  (${r.skippedParts.length} part(s) skipped)` : ''}`);
  out(`PASS ${summary.pass}  FAIL ${summary.fail}  SKIP ${summary.skip}  warnings ${summary.warnings}  skipped parts ${summary.skippedParts}${summary.notRun ? `  not run ${summary.notRun}` : ''}`);
  if (mode.includes('FAKE')) out('NOTE: this ran against a FAKE node. It shows the harness logic works, not that DogeJS agrees with Dogecoin Core.');
  if (fatal) throw Object.assign(fatal, { report });
  return report;
}

/** CLI entry. Returns the process exit code. io = {out, err}. */
export async function main(argv, env, io) {
  let opts;
  try {
    opts = parseCli(argv, env);
    if (opts.help) {
      io.out(HELP);
      return 0;
    }
    if (opts.list) {
      io.out('Checks (use with --only; letters, numbers or names):');
      for (const c of CHECKS) io.out(`  ${c.id}  ${String(c.num)}  ${c.name.padEnd(24)} ${c.title}`);
      return 0;
    }
    selectChecks(opts.only); // validate --only early
    if (opts.selfTest) {
      const { runSelfTest } = await import('./lib/selftest.mjs');
      return await runSelfTest({ opts, io, main });
    }
    const creds = resolveCredentials({ user: opts.user, password: opts.password, passwordFile: opts.passwordFile, cookieFile: opts.cookieFile });
    const libs = await loadLibs();
    let report;
    try {
      report = await runHarness({ opts, conn: { url: opts.url, ...creds }, io, libs, mode: env.DOGEJS_HARNESS_MODE_LABEL || undefined });
    } catch (e) {
      if (e instanceof FatalError && e.report && opts.json) writeFileSync(opts.json, JSON.stringify(e.report, null, 2));
      throw e;
    }
    if (opts.json) {
      writeFileSync(opts.json, JSON.stringify(report, null, 2));
      io.out(`report written to ${opts.json}`);
    }
    return report.summary.fail > 0 ? 1 : 0;
  } catch (e) {
    if (e instanceof FatalError) {
      io.err(`ERROR: ${e.message}`);
      return 2;
    }
    if (e && (e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' || e.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE')) {
      io.err(`ERROR: ${e.message}\n\n${HELP}`);
      return 2;
    }
    io.err(`UNEXPECTED ERROR: ${e && e.stack ? e.stack : e}`);
    return 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('regtest.mjs')) {
  const code = await main(process.argv.slice(2), process.env, { out: (s) => console.log(s), err: (s) => console.error(s) });
  process.exitCode = code;
}
