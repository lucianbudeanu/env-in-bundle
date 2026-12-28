// Reads dotenv-style files and returns every value a loader could hand to
// the build for each key. Loaders disagree on comments, quotes, escapes and
// `$VAR` expansion, and most let the environment win over the file, so a key
// can have several candidate values. A candidate that no loader produces
// costs a search; a missing one hides a leak.

import * as util from 'node:util';

const QUOTES = new Set(['"', "'", '`']);
const KEY = /^[A-Za-z0-9_.-]+$/;
// dotenv takes any whitespace before the key, a no-break space or a byte
// order mark in the middle of a file included.
const ASSIGNMENT = /[^\S\n]*(?:export[^\S\n]+)?([A-Za-z0-9_.-]+)(?:\s*=[ \t]*|:(?=\s)[ \t]*)/y;
// dotenv takes any whitespace after a closing quote, as it does before a key.
const CLEAN_TAIL = /[^\S\n]*(?:#[^\n]*)?(?:\n|$)/y;
// An unquoted value that may be the first line of a longer block: the header
// of a PEM key, or a line of base64 as long as tools wrap it, 64 or 76.
const BLOCK_START = /^-----BEGIN |^[A-Za-z0-9+/_-]{60,}$/;

/**
 * The assignments in one file. A quoted value that dotenv and Node end at
 * the same quote hides the lines inside it. Where the two disagree, those
 * lines are read as assignments too: a key read twice is cheaper than a key
 * never read.
 *
 * An assignment that may be a line of a longer value is marked `stray`: its
 * key can be a piece of that value, a line of base64 that ends in `=` for
 * one, so the key is not a name to print. That is an assignment inside a
 * quoted value some loader carries over the line, one next to a line that is
 * no assignment, one whose value is nothing but `=`, one with the `=` on the
 * line below the key, and one with no value right under the start of a block.
 *
 * @param {string} text
 * @returns {{ key: string, value: string, quote: '' | '"' | "'" | '`', line: string, lineNumber: number, dotenv?: string, stray?: true }[]}
 *   `line` is the text after the separator; `dotenv` is what dotenv returns for the assignment;
 *   `hidden` marks an assignment on a line dotenv does not see
 */
export function parseEnv(text) {
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const entries = [];
  const rows = [];
  let lineNumber = 0;
  let open = 0;
  let dotenvEnd = -1;

  for (let start = 0; start < src.length; ) {
    lineNumber++;
    let resume = lineEnd(src, start) + 1;
    const row = { kind: 'other', first: entries.length, last: entries.length, inside: start < open };
    // dotenv does not see a line inside a quoted value it carries over lines.
    const hidden = start <= dotenvEnd;
    rows.push(row);

    ASSIGNMENT.lastIndex = start;
    const match = ASSIGNMENT.exec(src);
    if (!match) {
      const line = src.slice(start, resume - 1).trim();
      if (line === '') row.kind = 'blank';
      else if (line.startsWith('#')) row.kind = 'comment';
    }
    if (match) {
      row.kind = 'assignment';
      row.split = match[0].includes('\n');
      const at = start + match[0].length;
      const own = readValue(src, match[1], at, lineNumber);
      row.body = own.found[0].quote === '' ? own.found[0].value : '';
      own.found[0].dotenv = dotenvReading(own.found[0]);
      entries.push(...own.found);
      resume = Math.max(resume, own.resume);
      if (own.resume === 0) open = Math.max(open, own.span);
      let close = own.close;

      // With nothing after the separator, dotenv takes a quoted value from
      // the lines below. With only whitespace after it, Node takes the next
      // line that has text. dotenv also takes a quoted value that follows
      // whitespace other than a space or a tab, which Node keeps in the value.
      const rest = src.slice(at, lineEnd(src, at));
      const next = at + /\s*/.exec(src.slice(at))[0].length;
      const spaced = /[ \t]$/.test(match[0]) || rest !== '';
      const further = next > at && rest.trim() !== '' && QUOTES.has(src[next]);
      if (next < src.length && (further || (rest.trim() === '' && (spaced || QUOTES.has(src[next]))))) {
        const below = readValue(src, match[1], next, lineNumber);
        if (below.found[0].quote) {
          delete own.found[0].dotenv;
          below.found[0].dotenv = dotenvReading(below.found[0]);
          close = below.close;
        }
        entries.push(...below.found);
        resume = Math.max(resume, below.resume);
        if (below.resume === 0) open = Math.max(open, below.span);
      }
      row.last = entries.length;
      const values = entries.slice(row.first, row.last).map((entry) => entry.value);
      row.padding = values.some((value) => /^=+$/.test(value));
      row.bare = values.every((value) => /^=*$/.test(value));
      if (hidden) for (let at = row.first; at < row.last; at++) entries[at].hidden = true;
      else dotenvEnd = Math.max(dotenvEnd, close);
    }

    for (let at = src.indexOf('\n', start); at !== -1 && at < resume - 1; at = src.indexOf('\n', at + 1)) lineNumber++;
    start = resume;
  }

  const neighbour = (index, step) => {
    let at = index + step;
    while (rows[at]?.kind === 'blank') at += step;
    return rows[at]?.kind;
  };
  rows.forEach((row, index) => {
    if (row.kind !== 'assignment') return;
    const above = rows[index - 1];
    const underBlock = row.bare && above?.kind === 'assignment' && BLOCK_START.test(above.body);
    if (row.inside || row.split || row.padding || underBlock || neighbour(index, -1) === 'other' || neighbour(index, 1) === 'other') {
      for (let at = row.first; at < row.last; at++) entries[at].stray = true;
    }
  });

  return entries;
}

// `resume` is where the next line to read starts when the value spans lines
// and dotenv and Node agree on its end; 0 otherwise. `span` is how far the
// longest reading of a quoted value goes: the end of the text for a quote
// that never closes.
function readValue(src, key, at, lineNumber) {
  const line = src.slice(at, lineEnd(src, at));
  const quote = QUOTES.has(src[at]) ? src[at] : '';
  const close = quote ? closingQuote(src, at) : -1;
  const found = [];
  if (close === -1) found.push({ key, value: cut(line, /(^|[ \t])#/), quote: '', line, lineNumber });
  else found.push({ key, value: src.slice(at + 1, close), quote, line, lineNumber });

  // Node ends a quoted value at the next quote, whatever precedes or
  // follows it.
  const next = quote ? src.indexOf(quote, at + 1) : -1;
  if (next !== -1 && next !== close) found.push({ key, value: src.slice(at + 1, next), quote, line, lineNumber });

  let span = !quote ? at : close === -1 && next === -1 ? src.length : Math.max(close, next);
  // With no end the loaders agree on, the longest reading is that of a
  // reader that ends the value at the first quote with nothing after it.
  if (quote && close === -1) {
    for (let far = next; far !== -1; far = src.indexOf(quote, far + 1)) {
      if (cleanTail(src, far + 1)) {
        span = Math.max(span, far);
        break;
      }
    }
  }
  return { found, resume: close !== -1 && next === close ? lineEnd(src, close) + 1 : 0, span, close };
}

function lineEnd(src, from) {
  const at = src.indexOf('\n', from);
  return at === -1 ? src.length : at;
}

function cut(line, comment) {
  const at = line.search(comment);
  return (at === -1 ? line : line.slice(0, at)).trim();
}

// Follows dotenv: a quoted value ends at a quote that is followed only by
// whitespace or a comment. The first quote without a backslash is tried
// first, then the ones with a backslash, last to first. With no such quote
// the value is not a quoted one.
function closingQuote(src, open) {
  const quote = src[open];
  const escaped = [];
  for (let at = open + 1; at < src.length; at++) {
    if (src[at] === '\\' && src[at + 1] === quote) {
      escaped.push(++at);
    } else if (src[at] === quote) {
      if (cleanTail(src, at + 1)) return at;
      break;
    }
  }
  for (let index = escaped.length - 1; index >= 0; index--) {
    if (cleanTail(src, escaped[index] + 1)) return escaped[index];
  }
  return -1;
}

function cleanTail(src, from) {
  CLEAN_TAIL.lastIndex = from;
  return CLEAN_TAIL.test(src);
}

function dotenvReading({ value, quote, line }) {
  let text = quote ? quote + value + quote : cut(line, /#/);
  const first = text[0];
  text = text.replace(/^(['"`])([\s\S]*)\1$/gm, '$2');
  return first === '"' ? text.replace(/\\n/g, '\n').replace(/\\r/g, '\r') : text;
}

const UNESCAPED = { n: '\n', r: '\r', t: '\t' };

// Readings of one assignment that other loaders give: shells, Node before
// 20.12, loaders that process every backslash.
function readings({ value, quote, line }) {
  const forms = new Set([value]);

  if (quote === '"') {
    forms.add(value.replace(/\\n/g, '\n').replace(/\\r/g, '\r'));
    forms.add(value.replace(/\\([\s\S])/g, (_, char) => UNESCAPED[char] ?? char));
  }

  if (quote === '') {
    // An unquoted value ends at the first `#` for dotenv, at a `#` after
    // whitespace for a shell. A quote that never closes makes Node keep the
    // whole line, trailing spaces included.
    const whole = QUOTES.has(line[0]) ? [line.trim(), line] : [];
    for (const form of [value, cut(line, /#/), ...whole]) {
      forms.add(form);
      const quoted = /^(["'`])([\s\S]*)\1$/.exec(form);
      if (quoted) forms.add(quoted[2]);
      if (form.startsWith('"')) forms.add(form.replace(/\\n/g, '\n').replace(/\\r/g, '\r'));
    }
  }

  return forms;
}

// Limits for one expansion. A value that goes past them is dropped: the
// loader it stands for would not return either.
const MAX_STEPS = 200;
const MAX_LENGTH = 65536;

// The expansion in dotenv-expand 12, the one Vite carries, ported as it is.
function expandOneLikeVite(value, parsed, outside) {
  const lookup = (name) => outside(name) ?? parsed.get(name);
  const regex = /(?<!\\)\$\{([^{}]+)\}|(?<!\\)\$([A-Za-z_][A-Za-z0-9_]*)/g;
  const seen = new Set();
  let result = value;
  let match;

  for (let step = 0; (match = regex.exec(result)) !== null; step++) {
    if (step === MAX_STEPS || result.length > MAX_LENGTH) return undefined;
    seen.add(result);

    const [template, braced, bare] = match;
    const expression = braced || bare;
    const operator = expression.match(/(:\+|\+|:-|-)/);
    const splitter = operator ? operator[0] : null;
    const parts = expression.split(splitter);
    const name = parts.shift();

    let fallback;
    let found;
    if (splitter === ':+' || splitter === '+') {
      fallback = lookup(name) ? parts.join(splitter) : '';
      found = null;
    } else {
      fallback = parts.join(splitter);
      found = lookup(name);
    }

    result = result.replace(template, found && !seen.has(found) ? found : fallback);
    if (result === parsed.get(name)) break;
    regex.lastIndex = 0;
  }

  return result.length > MAX_LENGTH ? undefined : result.replace(/\\\$/g, '$');
}

function expandLikeVite(parsed, outside) {
  for (const key of [...parsed.keys()]) {
    const written = parsed.get(key);
    const fromOutside = outside(key);
    const value = fromOutside && fromOutside !== written ? fromOutside.replace(/\\\$/g, '$') : expandOneLikeVite(written, parsed, outside);
    if (value !== undefined) parsed.set(key, value);
  }
  return parsed;
}

// The expansion inside @next/env, an older dotenv-expand, ported as it is.
// It works back from the last `$`, replaces the first occurrence of the text
// it matched, and knows `:-` only.
function expandOneLikeNext(value, parsed, outside) {
  for (let step = 0; step < MAX_STEPS && value.length <= MAX_LENGTH; step++) {
    let last = -1;
    for (const match of value.matchAll(/(?<!\\)\$/g)) last = match.index;
    const match = last === -1 ? null : /^\$\{?(\w+)(?::-([^}\\]*))?\}?/.exec(value.slice(last));
    if (!match) return value.replace(/\\\$/g, '$');
    value = value.replace(match[0], outside(match[1]) || match[2] || parsed.get(match[1]) || '');
  }
  return undefined;
}

function expandLikeNext(parsed, outside) {
  for (const key of [...parsed.keys()]) {
    const value = expandOneLikeNext(outside(key) ?? parsed.get(key), parsed, outside);
    if (value !== undefined) parsed.set(key, value);
  }
  return parsed;
}

// The expansion a shell or Docker Compose does: each reference is replaced
// once by the value its key has at that point, and the text that was put in is
// not read again. The two ports above follow their loaders into what those do
// with a value that holds `$'` or `$1`; this one keeps such a value whole.
function expandOnePlain(value, parsed, outside, depth = 0) {
  const lookup = (name) => outside(name) ?? parsed.get(name);
  const reference = /\\\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-+])((?:\$\{[^{}]*\}|[^}])*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  let length = 0;

  const result = value.replace(reference, (text, braced, operator, word, bare) => {
    if (length > MAX_LENGTH) return '';
    let put;
    if (text === '\\$') {
      put = '$';
    } else {
      const found = lookup(braced ?? bare);
      if (!operator) {
        put = found ?? '';
      } else {
        const set = operator.startsWith(':') ? Boolean(found) : found !== undefined;
        const other = depth === 0 ? (expandOnePlain(word, parsed, outside, 1) ?? '') : word;
        put = operator.endsWith('-') ? (set ? found : other) : set ? other : '';
      }
    }
    length += put.length;
    return put;
  });

  return length > MAX_LENGTH || result.length > MAX_LENGTH ? undefined : result;
}

function expandPlain(parsed, outside) {
  for (const key of [...parsed.keys()]) {
    const value = expandOnePlain(outside(key) ?? parsed.get(key), parsed, outside);
    if (value !== undefined) parsed.set(key, value);
  }
  return parsed;
}

const EXPANDERS = [
  [expandLikeVite, expandOneLikeVite],
  [expandLikeNext, expandOneLikeNext],
  [expandPlain, expandOnePlain],
];

// What dotenv returns for the files, the later ones winning. `strict` leaves
// out the lines dotenv does not see; without it they count, in case another
// dotenv ends the value above them elsewhere.
function readLikeDotenv(files, strict) {
  const parsed = new Map();
  for (const entries of files) {
    for (const entry of entries) {
      if (entry.dotenv !== undefined && !(strict && entry.hidden)) parsed.set(entry.key, entry.dotenv);
    }
  }
  return parsed;
}

// What Node returns, from Node's own parser.
function readLikeNode(texts, parser) {
  const parsed = new Map();
  for (const text of texts) {
    for (const [key, value] of Object.entries(parser(text))) if (KEY.test(key)) parsed.set(key, value);
  }
  return parsed;
}

/**
 * Every value a loader could hand to the build for each key.
 *
 * Each set is the text of the files one build loads together, the one that
 * wins last. For each set, the files are read as dotenv reads them and as
 * Node reads them, references are resolved as Vite, as Next.js and as a shell
 * resolve them, once with the environment winning over the file and once with
 * the file winning. The other readings of each assignment are resolved against
 * the same values. Every key has one value at a time, so the work grows with
 * the size of the files and not with the number of combinations.
 *
 * @param {string[][]} sets
 * @param {Record<string, string | undefined>} [outer] variables defined outside the files
 * @param {((text: string) => Record<string, string>) | null} [nodeParser] Node's env file parser, which
 *   Node.js has from 20.12 on; without it the other readings stand in for Node's
 * @returns {Map<string, Set<string>>}
 */
export function candidateValues(sets, outer = {}, nodeParser = util.parseEnv) {
  const outside = (name) => (Object.hasOwn(outer, name) && typeof outer[name] === 'string' ? outer[name] : undefined);

  const result = new Map();
  const add = (key, value) => {
    if (typeof value !== 'string') return;
    if (!result.has(key)) result.set(key, new Set());
    result.get(key).add(value);
  };

  const cache = new Map();
  const read = (text) => {
    if (!cache.has(text)) cache.set(text, parseEnv(text));
    return cache.get(text);
  };

  for (const texts of sets) {
    const files = texts.map(read);
    for (const entries of files) for (const entry of entries) add(entry.key, entry.value);

    const styles = [readLikeDotenv(files, false)];
    if (files.some((entries) => entries.some((entry) => entry.hidden))) styles.push(readLikeDotenv(files, true));
    if (typeof nodeParser === 'function') styles.push(readLikeNode(texts, nodeParser));

    for (const written of styles) {
      for (const [key, value] of written) add(key, value);

      // The environment wins; the file wins where it gives a value; the file
      // wins wherever it has the key, an empty one included.
      const environments = [outside, (name) => (written.get(name) ? undefined : outside(name))];
      if ([...written].some(([name, value]) => value === '' && outside(name) !== undefined)) {
        environments.push((name) => (written.has(name) ? undefined : outside(name)));
      }
      for (const environment of environments) {
        for (const [expandAll, expandOne] of EXPANDERS) {
          const expanded = expandAll(new Map(written), environment);
          for (const [key, value] of expanded) add(key, value);

          for (const entries of files) {
            for (const entry of entries) {
              for (const reading of readings(entry)) {
                add(entry.key, reading);
                if (reading !== written.get(entry.key)) add(entry.key, expandOne(reading, expanded, environment));
              }
            }
          }
        }
      }
    }
  }

  for (const key of result.keys()) add(key, outside(key));
  return result;
}
