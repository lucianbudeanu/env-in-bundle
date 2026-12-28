import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

import { OUTPUT_DIRS, PUBLIC_PREFIXES, scan, select } from './check.js';
import { candidateValues, parseEnv } from './parse-env.js';

export const EXIT_CLEAN = 0;
export const EXIT_LEAK = 1;
export const EXIT_ERROR = 2;

const MIN_LENGTH_DEFAULT = 8;
const MIN_LENGTH_FLOOR = 6;
const MIN_LENGTH_CEILING = 4096;

const HELP = `Usage: env-in-bundle [options] [dir...]

Searches a build output for the values in your env files. Exits with 1 when
a value that is not meant for the browser is found.

With no directory, checks the ones that exist out of:
  ${OUTPUT_DIRS.join(', ')}

Options:
  --env <file>            env file to read; repeatable. Default: every .env
                          and .env.* file in the current directory, except
                          .example, .sample, .template, .dist and .d.ts files
  --var <NAME>            also check the value of this environment variable;
                          repeatable
  --public-prefix <p>     treat keys with this prefix as public; repeatable.
                          Added to: ${PUBLIC_PREFIXES.join(', ')}
  --allow <NAME>          do not check this key; repeatable
  --only <NAME>           check only this key, whatever its prefix; repeatable
  --min-length <n>        shortest value to check (default ${MIN_LENGTH_DEFAULT}, minimum ${MIN_LENGTH_FLOOR})
  --all                   also check ordinary values: short numbers, plain
                          words, local addresses, time zone names
  --json                  print the report as JSON
  -h, --help              show this text
  -v, --version           show the version

A key in an env file is also checked with the value the environment holds
for it, because loaders let the environment win.

Exit codes: 0 nothing found, 1 a value was found, 2 the check could not run.
`;

/**
 * @param {string[]} argv arguments after the program name
 * @param {{ cwd: string, env: Record<string, string | undefined>, write: (text: string) => void, writeError: (text: string) => void, version: string }} io
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, io) {
  try {
    return await run(argv, io);
  } catch (error) {
    io.writeError(`env-in-bundle: ${error?.message ?? error}\n`);
    return EXIT_ERROR;
  }
}

const OPTIONS = {
  env: { type: 'string', multiple: true, default: [] },
  var: { type: 'string', multiple: true, default: [] },
  'public-prefix': { type: 'string', multiple: true, default: [] },
  allow: { type: 'string', multiple: true, default: [] },
  only: { type: 'string', multiple: true, default: [] },
  'min-length': { type: 'string' },
  all: { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'v', default: false },
};

// Node's own messages quote the argument they stop at, and an argument can
// be a value: `env-in-bundle "$TOKEN"` with a token that starts with a dash.
// The message here names an option only when it is one of this tool's.
function readArguments(argv) {
  try {
    return parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  } catch (error) {
    if (!String(error?.code).startsWith('ERR_PARSE_ARGS_')) throw error;
    const known = Object.keys(OPTIONS).find((name) => new RegExp(`--${name}(?![\\w-])`).test(String(error.message)));
    if (known && OPTIONS[known].type === 'boolean') throw new Error(`--${known} does not take a value`);
    if (known && error.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      throw new Error(`--${known} needs a value; write a value that starts with a dash as --${known}=<value>`);
    }
    if (known) throw new Error(`--${known} is not used that way; see --help`);
    throw new Error('an argument starts with a dash and is not an option of this tool; see --help, and put a directory whose name starts with a dash after --');
  }
}

async function run(argv, io) {
  const { values: flags, positionals } = readArguments(argv);

  if (flags.help) {
    io.write(HELP);
    return EXIT_CLEAN;
  }
  if (flags.version) {
    io.write(`${io.version}\n`);
    return EXIT_CLEAN;
  }

  const minLength = parseMinLength(flags['min-length']);
  for (const prefix of flags['public-prefix']) {
    if (prefix === '') throw new Error('--public-prefix needs a non-empty prefix');
  }

  const display = (path) => relative(io.cwd, path).split(sep).join('/') || '.';

  const envFiles = flags.env.length > 0 ? flags.env.map((file) => resolve(io.cwd, file)) : await defaultEnvFiles(io.cwd);
  // A file given with --env is named by its number: the argument may not
  // be a path at all.
  const texts = [];
  for (const [index, file] of envFiles.entries()) {
    texts.push(
      await readFile(file, 'utf8').catch((error) => {
        if (flags.env.length === 0) throw error;
        throw new Error(`env file number ${index + 1} ${error?.code === 'ENOENT' ? 'does not exist' : `could not be read (${error?.code})`}`);
      }),
    );
  }
  const sets = flags.env.length > 0 ? [texts] : buildGroups(envFiles.map((file) => basename(file))).map((group) => group.map((index) => texts[index]));
  const values = candidateValues([...sets, ...texts.map((text) => [text])], io.env);

  // The last line of an unquoted base64 block, such as the body of a PEM
  // key, reads as a key, and its "name" is key material. A name in mixed
  // case is therefore shown as the place it was read from.
  // A key is printed by name only where the name cannot be a piece of a
  // value: it is in one case, as variable names are, and no line it is read
  // from sits inside or next to other material. Any other key is printed as
  // the place it was read from, and a key that only Node's parser reads, out
  // of the middle of a longer value, as `a key`.
  const places = new Map();
  const stray = new Set();
  texts.forEach((text, index) => {
    for (const entry of parseEnv(text)) {
      if (!places.has(entry.key)) places.set(entry.key, `${display(envFiles[index])}:${entry.lineNumber}`);
      if (entry.stray) stray.add(entry.key);
    }
  });
  // A name the user typed is printed as typed. Keys with no place to show
  // are told apart by a number.
  const named = new Set([...flags.var, ...flags.only]);
  const plain = (key) => places.has(key) && !stray.has(key) && (key === key.toUpperCase() || key === key.toLowerCase());
  const unplaced = new Map();
  const label = (key) => {
    if (named.has(key) || plain(key)) return key;
    if (places.has(key)) return places.get(key);
    if (!unplaced.has(key)) unplaced.set(key, unplaced.size === 0 ? 'a key' : `a key (${unplaced.size + 1})`);
    return unplaced.get(key);
  };

  const inEnvironment = (name) => Object.hasOwn(io.env, name) && typeof io.env[name] === 'string' && io.env[name] !== '';

  // An argument that should be a name is never printed: it may be a value,
  // as in `--var "$TOKEN"`.
  flags.var.forEach((name, index) => {
    if (!inEnvironment(name)) throw new Error(`--var number ${index + 1} names a variable that is not set`);
    values.set(name, (values.get(name) ?? new Set()).add(io.env[name]));
  });

  if (values.size === 0) {
    throw new Error('no values to check: no env file found here and no --var given');
  }
  flags.only.forEach((name, index) => {
    if (!values.has(name)) throw new Error(`--only number ${index + 1} names a key that is not among the ones read`);
  });

  const { checked, skipped } = select(values, {
    publicPrefixes: [...PUBLIC_PREFIXES, ...flags['public-prefix']],
    allow: new Set(flags.allow),
    only: new Set(flags.only),
    named: new Set([...flags.only, ...flags.var]),
    minLength,
    all: flags.all,
  });
  // A key asked for by name is checked or the run fails: its name is in the
  // command so that a run without it cannot pass.
  const missed = skipped.filter(({ key }) => named.has(key));
  if (missed.length > 0) {
    throw new Error(`a key named with --var or --only is not checked: ${missed.map(({ key, reason }) => `${key} (${reason})`).join(', ')}`);
  }
  if (checked.size === 0) {
    throw new Error(`nothing to check: all ${values.size} keys were skipped (${summarize(skipped)})`);
  }

  // Every directory given is looked at before any is dropped as a part of
  // another: a mistyped one is an error, not a directory already covered.
  positionals.forEach((dir, index) => {
    if (dir === '') throw new Error(`directory number ${index + 1} is an empty name`);
  });
  const given = positionals.length > 0 ? positionals.map((dir) => resolve(io.cwd, dir)) : await defaultDirs(io.cwd);
  for (const [index, dir] of given.entries()) {
    const name = positionals.length > 0 ? `directory number ${index + 1}` : display(dir);
    const info = await stat(dir).catch((error) => {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw new Error(`${name} does not exist`);
      throw error;
    });
    if (!info.isDirectory()) throw new Error(`${name} is not a directory`);
  }
  const dirs = distinct(given);

  const roots = [];
  for (const dir of dirs) roots.push(await realpath(dir));
  const result = await scan(checked, dirs, { minLength, cwd: io.cwd, roots });
  if (result.empty.length > 0) {
    throw new Error(`no files in ${result.empty.join(', ')}`);
  }

  const report = {
    version: io.version,
    envFiles: envFiles.map(display),
    dirs: dirs.map(display),
    files: result.files,
    bytes: result.bytes,
    checked: [...checked.keys()].map(label),
    fromEnvironment: [...checked.keys()].filter(inEnvironment).map(label),
    skipped: skipped.map(({ key, reason }) => ({ key: label(key), reason })),
    leaks: result.leaks.map((leak) => ({ ...leak, key: label(leak.key) })),
    warnings: result.warnings,
    unread: result.unread,
  };

  io.write(flags.json ? `${JSON.stringify(report, null, 2)}\n` : text(report));
  if (result.leaks.length > 0) return EXIT_LEAK;
  // Nothing was found, but not everything was read: that is not a clean run.
  if (result.unread.length > 0) {
    throw new Error(`could not read all of: ${result.unread.join(', ')} (see the warnings above)`);
  }
  return EXIT_CLEAN;
}

function parseMinLength(input) {
  if (input === undefined) return MIN_LENGTH_DEFAULT;
  const number = /^\d{1,4}$/.test(input) ? Number(input) : NaN;
  if (!(number >= MIN_LENGTH_FLOOR && number <= MIN_LENGTH_CEILING)) {
    throw new Error(`--min-length must be a whole number from ${MIN_LENGTH_FLOOR} to ${MIN_LENGTH_CEILING}`);
  }
  return number;
}

// A linked .env file is read like any other: `stat` follows the link.
async function defaultEnvFiles(cwd) {
  const names = (await readdir(cwd))
    .filter((name) => name === '.env' || name.startsWith('.env.'))
    .filter((name) => !/\.(example|sample|template|dist|d\.ts)$/.test(name))
    .sort();

  const files = [];
  for (const name of names) {
    const path = resolve(cwd, name);
    if ((await stat(path)).isFile()) files.push(path);
  }
  return files;
}

// The files one build loads together, the one that wins last. Vite lets
// the file of a mode win over `.env.local`; Next.js lets `.env.local` win
// over the file of a mode. A name that fits none of these is loaded with
// every mode.
function buildGroups(names) {
  const at = (name) => names.indexOf(name);
  const modes = new Set();
  const loose = [];
  for (const name of names) {
    const mode = /^\.env\.([^.]+)(\.local)?$/.exec(name);
    if (mode && mode[1] !== 'local') modes.add(mode[1]);
    else if (name !== '.env' && name !== '.env.local') loose.push(name);
  }

  const groups = [];
  for (const mode of [null, ...modes]) {
    const orders = [['.env', ...loose, '.env.local']];
    if (mode !== null) {
      orders[0].push(`.env.${mode}`, `.env.${mode}.local`);
      if (at('.env.local') !== -1 && at(`.env.${mode}`) !== -1) {
        orders.push(['.env', ...loose, `.env.${mode}`, '.env.local', `.env.${mode}.local`]);
      }
    }
    for (const order of orders) groups.push(order.map(at).filter((index) => index !== -1));
  }
  return groups;
}

// Only a path that is not there counts as no directory. One that cannot be
// looked at is an error: it may be the build output.
async function isDirectory(path) {
  const info = await stat(path).catch((error) => {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  });
  return info?.isDirectory() === true;
}

// Server-rendering builds put the browser files in `client` next to a
// `server` directory that may hold secrets by design.
async function defaultDirs(cwd) {
  const found = [];
  for (const name of OUTPUT_DIRS) {
    const path = resolve(cwd, name);
    if (!(await isDirectory(path))) continue;
    // A build laid out as `client` and `server` keeps the browser files in
    // `client`; server entry files may sit next to the two. A site that
    // merely has pages with those names also has another directory or an
    // HTML file there, and is searched whole.
    const client = resolve(path, 'client');
    const entries = await readdir(path, { withFileTypes: true });
    const parts = entries.filter((entry) => entry.isDirectory() && (entry.name === 'client' || entry.name === 'server'));
    const others = entries.filter((entry) => !parts.includes(entry));
    const split = parts.length === 2 && others.every((entry) => entry.isFile() && !/\.html?$/i.test(entry.name));
    found.push(split ? client : path);
  }
  if (found.length === 0) {
    throw new Error(`no build output found (looked for ${OUTPUT_DIRS.join(', ')}); pass the directory to check`);
  }
  return found;
}

// Drops a directory given twice or lying inside another given one.
function distinct(dirs) {
  const unique = [...new Set(dirs)];
  return unique.filter((dir) => !unique.some((other) => other !== dir && dir.startsWith(other + sep)));
}

function summarize(skipped) {
  const counts = new Map();
  for (const { reason } of skipped) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts].map(([reason, count]) => `${count} ${reason}`).join('; ');
}

function text(report) {
  const lines = [];
  lines.push(`env files: ${report.envFiles.join(', ') || 'none'}`);
  lines.push(`searched:  ${report.dirs.join(', ')} (${count(report.files, 'file')}, ${size(report.bytes)})`);
  lines.push(`checked:   ${count(report.checked.length, 'key')}`);
  if (report.fromEnvironment.length > 0) {
    lines.push(`  also with the value from the environment: ${report.fromEnvironment.join(', ')}`);
  }
  if (report.skipped.length > 0) {
    lines.push(`skipped:   ${count(report.skipped.length, 'key')}`);
    const byReason = new Map();
    for (const { key, reason } of report.skipped) byReason.set(reason, [...(byReason.get(reason) ?? []), key]);
    for (const [reason, keys] of byReason) lines.push(`  ${reason}: ${keys.join(', ')}`);
  }
  for (const { file, message } of report.warnings) lines.push(`warning:   ${file}: ${message}`);
  lines.push('');

  const byKey = new Map();
  for (const leak of report.leaks) byKey.set(leak.key, [...(byKey.get(leak.key) ?? []), leak]);
  for (const [key, leaks] of byKey) {
    lines.push(`LEAK  ${key}`);
    for (const leak of leaks) {
      const how = [leak.encoding, leak.decompressed ? 'after decompression' : '', leak.count > 1 ? `${leak.count} times` : '']
        .filter(Boolean)
        .join(', ');
      lines.push(`      ${leak.file}:${leak.line}:${leak.column}  ${how}`);
    }
  }

  if (byKey.size === 0) lines.push('No checked value was found in the build output.');
  else lines.push('', `${byKey.size} of ${count(report.checked.length, 'checked key')} found in the build output.`);
  return `${lines.join('\n')}\n`;
}

function count(number, noun) {
  return `${number} ${noun}${number === 1 ? '' : 's'}`;
}

function size(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
