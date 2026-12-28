import { realpath } from 'node:fs/promises';
import { relative, sep } from 'node:path';

import { scanFile, walk } from './scan.js';
import { variants } from './variants.js';

export const PUBLIC_PREFIXES = [
  'NEXT_PUBLIC_',
  'VITE_',
  'REACT_APP_',
  'NUXT_PUBLIC_',
  'EXPO_PUBLIC_',
  'GATSBY_',
  'VUE_APP_',
  'STORYBOOK_',
];

export const OUTPUT_DIRS = [
  '.next/static',
  'dist',
  'build',
  'out',
  '.output/public',
  '.svelte-kit/output/client',
  '.svelte-kit/output/prerendered',
  '.vercel/output/static',
  'storybook-static',
];

// What a link that leads to nothing fails with. Any other error is thrown:
// the target may be there and unread.
const NOWHERE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

const WORD_MAX = 16;
const SECRET_WORD_MAX = 12;
const NUMBER_MAX = 12;
// Wide on purpose: `COMPASS_DIR` matching costs a search, `SMTPPASSWORD`
// not matching hides a password.
const SECRET_NAME = /PASS|PWD|SECRET|TOKEN|CREDENTIAL|PRIVATE|SALT|HMAC|(KEYS?|PW)$|(^|[_.-])(KEYS?|PW)[_.-]/i;
const LOOPBACK = /^(https?:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d{1,5})?\/?$/;
const TIME_ZONES = new Set(['UTC', ...Intl.supportedValuesOf('timeZone')]);

// Settings such as `production`, `86400000`, `http://localhost:3000` or
// `Europe/Paris` appear in ordinary bundles and are not secrets. A word is
// letters in one case, or capitalized, under 16 characters; a number has
// fewer than 12. Longer ones and mixed-case strings are checked: an app
// password can be 16 lower-case letters. Under a key whose name has pass,
// pwd, secret, token, credential or private in it, or ends in key, keys or
// pw, a word has to be under 12 characters, the size of a placeholder such
// as `changeme`. The same holds for salt and hmac, and for key, keys or pw
// as a part of the name between separators: `API_KEY_LIVE`.
function isOrdinary(value, key) {
  if (value.length < NUMBER_MAX && /^[+-]?\d+(\.\d+)?$/.test(value)) return true;
  const wordMax = SECRET_NAME.test(key) ? SECRET_WORD_MAX : WORD_MAX;
  if (value.length < wordMax && /^([a-z]+|[A-Z]+|[A-Z][a-z]+)$/.test(value)) return true;
  return LOOPBACK.test(value) || TIME_ZONES.has(value);
}

/**
 * Decides which values are searched for and records why the rest are not.
 *
 * @param {Map<string, Set<string>>} values candidate values per key
 * @param {{ publicPrefixes: string[], allow: Set<string>, only: Set<string>, named: Set<string>, minLength: number, all: boolean }} options
 *   `named` holds the keys the user asked for by name: no prefix and no rule about
 *   ordinary or public values exempts them
 */
export function select(values, options) {
  const isPublic = (key) => !options.named.has(key) && options.publicPrefixes.some((prefix) => key.startsWith(prefix));

  const publicValues = new Set();
  for (const [key, forms] of values) {
    if (isPublic(key)) for (const form of forms) publicValues.add(form);
  }

  const checked = new Map();
  const skipped = [];

  for (const [key, forms] of values) {
    const filled = [...forms].filter((form) => !/^=*$/.test(form));

    const asked = options.named.has(key);

    if (options.only.size > 0 && !asked) {
      skipped.push({ key, reason: 'not selected' });
    } else if (filled.length === 0) {
      skipped.push({ key, reason: 'no value' });
    } else if (isPublic(key)) {
      skipped.push({ key, reason: 'public prefix' });
    } else if (options.allow.has(key)) {
      skipped.push({ key, reason: 'allowed' });
    } else {
      const reasons = new Set();
      const kept = [];
      for (const form of filled) {
        if (form.length < options.minLength) reasons.add(`shorter than ${options.minLength} characters`);
        else if (!asked && publicValues.has(form)) reasons.add('same value as a public variable');
        else if (!asked && !options.all && isOrdinary(form, key)) reasons.add('ordinary value');
        else kept.push(form);
      }
      if (kept.length > 0) checked.set(key, kept);
      else skipped.push({ key, reason: [...reasons].join(', ') });
    }
  }

  return { checked, skipped };
}

/**
 * Searches the directories for every checked value.
 *
 * @param {Map<string, string[]>} checked
 * @param {string[]} dirs
 * @param {{ minLength: number, cwd: string, roots?: string[] }} options
 *   `roots` are the real paths of the directories; a linked directory that
 *   lies under one of them is searched by its own path
 * @returns `unread` lists what was not searched whole: a file that did not
 *   decompress to its end, a linked directory outside the ones searched
 */
export async function scan(checked, dirs, options) {
  const patterns = [];
  for (const [key, forms] of checked) {
    for (const form of forms) {
      for (const variant of variants(form, options.minLength)) patterns.push({ key, ...variant });
    }
  }
  const needles = patterns.map((pattern) => pattern.bytes);
  const display = (path) => relative(options.cwd, path).split(sep).join('/') || '.';

  const leaks = [];
  const warnings = [];
  const empty = [];
  const unread = [];
  let files = 0;
  let bytes = 0;

  const roots = options.roots ?? dirs;
  const within = (path) => roots.some((root) => path === root || path.startsWith(root + sep));

  for (const dir of dirs) {
    let filesHere = 0;
    const links = [];

    for await (const path of walk(dir, (link) => links.push(link))) {
      const result = await scanFile(path, needles);
      const file = display(path);
      filesHere++;
      bytes += result.bytes;
      if (result.warning) {
        warnings.push({ file, message: result.warning });
        unread.push(file);
      }

      // Several patterns stand for one key and encoding. The report keeps
      // the earliest position and the highest count among them.
      const found = new Map();
      for (const [index, hit] of result.hits) {
        const { key, encoding } = patterns[index];
        const decompressed = hit.decompressed === true;
        const id = `${key}\n${encoding}\n${decompressed}`;
        const known = found.get(id);
        if (!known) {
          found.set(id, { key, file, line: hit.line, column: hit.column, encoding, decompressed, count: hit.count });
        } else {
          if (hit.line < known.line || (hit.line === known.line && hit.column < known.column)) {
            known.line = hit.line;
            known.column = hit.column;
          }
          known.count = Math.max(known.count, hit.count);
        }
      }
      leaks.push(...found.values());
    }

    for (const link of links) {
      const file = display(link);
      const target = await realpath(link).catch((error) => {
        if (NOWHERE.has(error?.code)) return null;
        throw error;
      });
      if (target === null) {
        warnings.push({ file, message: 'link that points nowhere' });
      } else if (!within(target)) {
        warnings.push({ file, message: 'linked directory outside the ones searched, not followed; pass it as a directory to search it' });
        unread.push(file);
      }
    }

    files += filesHere;
    if (filesHere === 0) empty.push(display(dir));
  }

  return { leaks, warnings, empty, unread, files, bytes };
}
