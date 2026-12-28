// Compares the env reader with real loaders on random env files: every value
// Vite's `loadEnv` or `@next/env` returns for a key has to be among the
// candidates of this tool. The loaders are not dependencies; run this from a
// directory that has them installed:
//
//   npm install --no-save vite @next/env
//   node <path>/scripts/compare-loaders.mjs [files]
//
// Set PROBE_A, PROBE_B or PROBE_C in the environment to compare with
// variables defined outside the file.
//
// The loaders run in a child process with a small heap. Some files make a
// loader run out of memory or never return (a value with `$'` or `$&` that
// another key refers to); such a file is counted and the child is restarted
// after it.

import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { candidateValues } from '../src/parse-env.js';

const KEYS = ['PROBE_A', 'PROBE_B', 'PROBE_C'];
const STALL_MS = 5000;

if (process.argv[2] === '--child') await child(process.argv[3], Number(process.argv[4]));
else await parent(Number(process.argv[2] ?? 5000));

function generate(count) {
  const pieces = [...KEYS, '=', '=', '=', ' ', ' ', '"', '"', "'", '`', '#', '\\', '\n', '\n', '\n', 'x', 'fake-1', 'Zq9',
    '$PROBE_A', '${PROBE_B}', '${PROBE_C:-dflt}', '${PROBE_A:+alt}', '${PROBE_B-d2}', '$', '{', '}', ' # c', '\\n', '\\"',
    '${PROBE_B:-$PROBE_C}', '${PROBE_A:-${PROBE_B}}', '$&', "$'", '$`', '$$', '$1', '\\$',
    'export ', ': ', '\t', '\r\n', '\u00a0', '\f', '\ufeff'];
  const pick = (list) => list[randomInt(list.length)];
  const some = (most) => Array.from({ length: randomInt(0, most) }, () => pick(pieces)).join('');
  // Half the files are free text, half are lines that start as assignments.
  return Array.from({ length: count }, (_, index) =>
    index % 2 === 0 ? some(18) : Array.from({ length: randomInt(1, 4) }, () => `${pick(KEYS)}=${some(8)}`).join('\n'),
  );
}

async function parent(count) {
  const dir = mkdtempSync(join(tmpdir(), 'compare-loaders-'));
  const list = join(dir, 'files.json');
  const texts = generate(count);
  writeFileSync(list, JSON.stringify(texts));

  const totals = { compared: 0, stopped: {}, misses: [] };
  for (let from = 0; from < count; ) {
    const reached = await new Promise((resolve) => {
      const run = spawn(process.execPath, ['--max-old-space-size=64', '--stack-trace-limit=0', fileURLToPath(import.meta.url), '--child', list, String(from)], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let at = from - 1;
      let stage = 'start';
      let finished = false;
      let timer;
      const watch = () => {
        clearTimeout(timer);
        timer = setTimeout(() => run.kill(), STALL_MS);
      };
      watch();
      createInterface({ input: run.stdout }).on('line', (line) => {
        watch();
        const message = JSON.parse(line);
        if (message.at !== undefined) at = message.at;
        if (message.stage) stage = message.stage;
        if (message.compared) totals.compared += message.compared;
        if (message.miss) totals.misses.push(message.miss);
        if (message.done) finished = true;
      });
      run.on('close', () => {
        clearTimeout(timer);
        resolve(finished ? { at: count } : { at, stage });
      });
    });
    if (reached.at < count) {
      totals.stopped[reached.stage] = (totals.stopped[reached.stage] ?? 0) + 1;
      if (process.env.VERBOSE) console.error(`${reached.stage} stopped on ${JSON.stringify(texts[reached.at])}`);
    }
    from = reached.at + 1;
  }

  rmSync(dir, { recursive: true, force: true });
  const stopped = Object.entries(totals.stopped).map(([stage, files]) => `${stage} ${files}`).join(', ') || 'none';
  console.log(`${count} files, ${totals.compared} values compared, ${totals.misses.length} values missing, files that stopped a reader: ${stopped}`);
  for (const miss of totals.misses.slice(0, 20)) console.log(miss);
  // A file that stops this tool's own reader is a failure, like a missing value.
  process.exitCode = totals.misses.length > 0 || totals.stopped['env-in-bundle'] ? 1 : 0;
}

async function child(list, from) {
  const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const require = createRequire(join(process.cwd(), 'package.json'));
  const loaders = {};
  try {
    const vite = await import(pathToFileURL(require.resolve('vite')).href);
    loaders.vite = (dir) => vite.loadEnv('production', dir, '');
  } catch {
    if (from === 0) console.error('vite: not installed here, skipped');
  }
  try {
    const next = require('@next/env');
    loaders.next = (dir) => next.loadEnvConfig(dir, false, { info() {}, error() {} }, true).combinedEnv;
  } catch {
    if (from === 0) console.error('@next/env: not installed here, skipped');
  }

  const outer = Object.fromEntries(KEYS.filter((key) => key in process.env).map((key) => [key, process.env[key]]));
  // A loader leaves the keys of the file it read in the environment. Each
  // file starts from the environment this process started with.
  const initial = { ...process.env };
  const reset = () => {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(initial, key)) delete process.env[key];
    Object.assign(process.env, initial);
  };

  const texts = JSON.parse(readFileSync(list, 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'compare-loaders-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

  for (let at = from; at < texts.length; at++) {
    say({ at, stage: 'env-in-bundle' });
    const text = texts[at];
    writeFileSync(join(dir, '.env'), text);
    reset();
    const mine = candidateValues([[text]], process.env);

    let compared = 0;
    for (const [name, load] of Object.entries(loaders)) {
      reset();
      say({ stage: name });
      let env = {};
      try {
        env = { ...load(dir) };
      } catch {
        // the loader gave up on this file
      }
      // Node, which Vite uses to read the file, takes a line with no key.
      if (name === 'vite' && /(^|\n)\s*(export\s+)?=/.test(text)) continue;
      for (const [key, value] of Object.entries(env)) {
        if (!key.startsWith('PROBE_') || !/^[A-Za-z0-9_.-]+$/.test(key)) continue;
        // A variable the file does not define comes back as the environment
        // has it; that is not a reading of the file.
        if (!mine.has(key) && value === outer[key]) continue;
        compared++;
        if (!mine.get(key)?.has(value)) say({ miss: `${name}: ${JSON.stringify(text)} gives ${key}=${JSON.stringify(value)}` });
      }
    }
    say({ compared });
  }
  reset();
  say({ done: true });
}
