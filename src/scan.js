import { createReadStream } from 'node:fs';
import { lstat, opendir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream';
import { createBrotliDecompress, createGunzip } from 'node:zlib';

const NEWLINE = 10;
const MAX_DECOMPRESSED = 1024 ** 3;

/**
 * Regular files under `dir`, depth first. A link to a file is read as the
 * file it points to, as a server would send it. A link or junction to a
 * directory is not followed, so the walk cannot leave the directory it was
 * given; it is passed to `onLink`, as is a link that points nowhere.
 *
 * @param {string} dir
 * @param {(path: string) => void} [onLink]
 * @returns {AsyncGenerator<string>}
 */
export async function* walk(dir, onLink = () => {}) {
  const entries = [];
  for await (const entry of await opendir(dir)) entries.push(entry);
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    const path = join(dir, entry.name);
    // Node.js 20 on Windows lists a junction as a plain directory, so a
    // directory is looked at once more before it is entered.
    const linked = entry.isSymbolicLink() || (entry.isDirectory() && (await lstat(path)).isSymbolicLink());
    if (linked) {
      const target = await stat(path).catch((error) => {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || error?.code === 'ELOOP') return null;
        throw error;
      });
      if (target?.isFile()) yield path;
      else onLink(path);
    } else if (entry.isDirectory()) yield* walk(path, onLink);
    else if (entry.isFile()) yield path;
  }
}

/**
 * Finds every pattern in a stream of chunks, including matches that span two
 * chunks. Records the first position of each pattern and how often it occurs.
 * `hits` is filled as the stream is read, so what was found before a read
 * error is kept.
 *
 * @param {AsyncIterable<Buffer>} chunks
 * @param {Buffer[]} patterns
 * @param {Map<number, { line: number, column: number, count: number }>} [hits]
 * @returns {Promise<{ hits: Map<number, { line: number, column: number, count: number }>, bytes: number }>}
 */
export async function findInStream(chunks, patterns, hits = new Map()) {
  const overlap = Math.max(1, ...patterns.map((p) => p.length)) - 1;

  let carried = Buffer.alloc(0);
  let carriedStart = 0;
  let linesBefore = 0;
  let lineStart = 0;
  let bytes = 0;

  for await (const chunk of chunks) {
    bytes += chunk.length;
    const window = carried.length === 0 ? chunk : Buffer.concat([carried, chunk]);

    for (let index = 0; index < patterns.length; index++) {
      const pattern = patterns[index];
      // A match that ends inside the carried bytes was counted last round.
      let at = window.indexOf(pattern, Math.max(0, carried.length - pattern.length + 1));
      while (at !== -1) {
        const hit = hits.get(index);
        if (hit) hit.count++;
        else hits.set(index, { ...position(window, at, carriedStart, linesBefore, lineStart), count: 1 });
        at = window.indexOf(pattern, at + 1);
      }
    }

    const keep = Math.min(overlap, window.length);
    const settled = window.length - keep;
    for (let nl = window.indexOf(NEWLINE); nl !== -1 && nl < settled; nl = window.indexOf(NEWLINE, nl + 1)) {
      linesBefore++;
      lineStart = carriedStart + nl + 1;
    }
    carried = window.subarray(settled);
    carriedStart += settled;
  }

  return { hits, bytes };
}

function position(window, at, windowStart, linesBefore, lineStart) {
  let line = linesBefore + 1;
  let start = lineStart;
  for (let nl = window.indexOf(NEWLINE); nl !== -1 && nl < at; nl = window.indexOf(NEWLINE, nl + 1)) {
    line++;
    start = windowStart + nl + 1;
  }
  return { line, column: windowStart + at - start + 1 };
}

async function* capped(stream, limit) {
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > limit) {
      stream.destroy();
      throw Object.assign(new Error('too large'), { code: `over ${limit} bytes` });
    }
    yield chunk;
  }
}

/**
 * Scans one file. A `.gz` or `.br` file is searched both as stored and
 * decompressed, because servers send the decompressed bytes to the browser.
 *
 * A file that does not decompress to its end is reported in `warning`: it
 * was not searched whole. An error from reading the file itself is thrown.
 *
 * @param {string} path
 * @param {Buffer[]} patterns
 * @param {number} [limit] most decompressed bytes to read
 * @param {(path: string) => import('node:stream').Readable} [open]
 */
export async function scanFile(path, patterns, limit = MAX_DECOMPRESSED, open = createReadStream) {
  const stored = await findInStream(open(path), patterns);
  const result = { hits: stored.hits, bytes: stored.bytes, warning: undefined };

  const decompress = path.endsWith('.gz') ? createGunzip : path.endsWith('.br') ? createBrotliDecompress : null;
  if (!decompress || stored.bytes === 0) return result;

  const inner = new Map();
  let failed;
  const source = open(path).once('error', (error) => (failed = error));
  try {
    const stream = pipeline(source, decompress(), () => {});
    await findInStream(capped(stream, limit), patterns, inner);
  } catch (error) {
    if (failed) throw failed;
    result.warning = `decompression stopped (${error.code ?? error.message}); searched as stored and as far as it decompressed`;
  }
  for (const [index, hit] of inner) {
    if (!result.hits.has(index)) result.hits.set(index, { ...hit, decompressed: true });
  }
  return result;
}
