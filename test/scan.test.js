import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { brotliCompressSync, gzipSync } from 'node:zlib';

import { findInStream, scanFile, walk } from '../src/scan.js';

async function* inChunks(buffer, size) {
  for (let at = 0; at < buffer.length; at += size) yield buffer.subarray(at, at + size);
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'env-in-bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('finds a pattern wherever the chunk boundaries fall', async () => {
  const pattern = Buffer.from('needle-0123456789');
  for (let round = 0; round < 200; round++) {
    const before = Buffer.from(randomBytes(randomInt(0, 60)).toString('hex'));
    const after = Buffer.from(randomBytes(randomInt(0, 60)).toString('hex'));
    const data = Buffer.concat([before, pattern, after]);

    const { hits, bytes } = await findInStream(inChunks(data, randomInt(1, 40)), [pattern]);
    assert.equal(bytes, data.length);
    assert.deepEqual(hits.get(0), { line: 1, column: before.length + 1, count: 1 }, `round ${round}`);
  }
});

test('counts every occurrence once and reports the first position', async () => {
  const data = Buffer.from('aaXYZXYZaa\nbbXYZXYZXYZ\n');
  for (const size of [1, 2, 3, 4, 5, 7, 11, 64]) {
    const { hits } = await findInStream(inChunks(data, size), [Buffer.from('XYZXYZ')]);
    assert.deepEqual(hits.get(0), { line: 1, column: 3, count: 3 }, `chunk size ${size}`);
  }
});

test('reports line and column for any chunk size', async () => {
  const data = Buffer.from('first line\nsecond line\n\n   target-value here\nlast\n');
  for (let size = 1; size <= data.length; size++) {
    const { hits } = await findInStream(inChunks(data, size), [Buffer.from('target-value'), Buffer.from('absent-value')]);
    assert.deepEqual(hits.get(0), { line: 4, column: 4, count: 1 }, `chunk size ${size}`);
    assert.equal(hits.has(1), false);
  }
});

test('handles several patterns of different lengths', async () => {
  const data = Buffer.from('x'.repeat(50) + 'short-one' + 'y'.repeat(50) + 'a-much-longer-pattern-than-the-other' + 'z'.repeat(50));
  for (const size of [1, 8, 9, 33, 500]) {
    const { hits } = await findInStream(inChunks(data, size), [Buffer.from('short-one'), Buffer.from('a-much-longer-pattern-than-the-other')]);
    assert.equal(hits.get(0).column, 51, `chunk size ${size}`);
    assert.equal(hits.get(1).column, 110, `chunk size ${size}`);
  }
});

test('an empty stream has no hits', async () => {
  const { hits, bytes } = await findInStream(inChunks(Buffer.alloc(0), 8), [Buffer.from('anything')]);
  assert.equal(hits.size, 0);
  assert.equal(bytes, 0);
});

test('walks nested directories in a stable order', async (t) => {
  const dir = await tempDir(t);
  await mkdir(join(dir, 'b', 'deep'), { recursive: true });
  await writeFile(join(dir, 'z.js'), '');
  await writeFile(join(dir, 'a.js'), '');
  await writeFile(join(dir, 'b', 'deep', 'c.js'), '');

  const found = [];
  for await (const path of walk(dir)) found.push(relative(dir, path).split(sep).join('/'));
  assert.deepEqual(found, ['a.js', 'b/deep/c.js', 'z.js']);
});

test('does not follow symbolic links', async (t) => {
  const outside = await tempDir(t);
  const dir = await tempDir(t);
  await writeFile(join(outside, 'secret.txt'), 'outside');
  await writeFile(join(dir, 'inside.txt'), 'inside');
  try {
    await symlink(outside, join(dir, 'link'), 'junction');
  } catch (error) {
    t.skip(`cannot create a link here: ${error.code}`);
    return;
  }

  const found = [];
  for await (const path of walk(dir)) found.push(relative(dir, path));
  assert.deepEqual(found, ['inside.txt']);
});

test('searches compressed files after decompression', async (t) => {
  const dir = await tempDir(t);
  const pattern = Buffer.from('value-hidden-by-compression');
  const content = Buffer.from(`line one\nconst x = "${pattern}";\n`);
  await writeFile(join(dir, 'app.js.gz'), gzipSync(content));
  await writeFile(join(dir, 'app.js.br'), brotliCompressSync(content));

  for (const name of ['app.js.gz', 'app.js.br']) {
    const result = await scanFile(join(dir, name), [pattern]);
    assert.deepEqual(result.hits.get(0), { line: 2, column: 12, count: 1, decompressed: true }, name);
    assert.equal(result.warning, undefined);
  }
});

test('a broken compressed file is searched as stored and reported', async (t) => {
  const dir = await tempDir(t);
  const pattern = Buffer.from('value-in-a-broken-archive');
  await writeFile(join(dir, 'broken.gz'), Buffer.concat([Buffer.from('not gzip '), pattern]));

  const result = await scanFile(join(dir, 'broken.gz'), [pattern]);
  assert.deepEqual(result.hits.get(0), { line: 1, column: 10, count: 1 });
  assert.match(result.warning, /decompression stopped \(Z_DATA_ERROR\)/);
});

test('keeps what was found before a compressed file breaks off', async (t) => {
  const dir = await tempDir(t);
  const pattern = Buffer.from('value-before-the-broken-end');
  const whole = gzipSync(`x="${pattern}";\n${randomBytes(1_500_000).toString('hex')}`);
  await writeFile(join(dir, 'cut.js.gz'), whole.subarray(0, whole.length - 500_000));

  const result = await scanFile(join(dir, 'cut.js.gz'), [pattern]);
  assert.deepEqual(result.hits.get(0), { line: 1, column: 4, count: 1, decompressed: true });
  assert.match(result.warning, /decompression stopped/);
});

test('stops decompressing at the limit and says so', async (t) => {
  const dir = await tempDir(t);
  const pattern = Buffer.from('value-near-the-start');
  await writeFile(join(dir, 'big.js.gz'), gzipSync(Buffer.concat([pattern, Buffer.alloc(5_000_000, 97)])));

  const result = await scanFile(join(dir, 'big.js.gz'), [pattern], 100_000);
  assert.equal(result.hits.get(0).decompressed, true);
  assert.match(result.warning, /decompression stopped \(over 100000 bytes\)/);
});

test('a search for nothing reads the stream and finds nothing', async () => {
  const { hits, bytes } = await findInStream(inChunks(Buffer.from('line one\nline two\n'), 4), []);
  assert.equal(hits.size, 0);
  assert.equal(bytes, 18);
});

test('reports each link it does not follow', async (t) => {
  const outside = await tempDir(t);
  const dir = await tempDir(t);
  await writeFile(join(dir, 'inside.txt'), 'inside');
  try {
    await symlink(outside, join(dir, 'link'), 'junction');
  } catch (error) {
    t.skip(`cannot create a link here: ${error.code}`);
    return;
  }
  const links = [];
  for await (const path of walk(dir, (link) => links.push(relative(dir, link)))) assert.equal(relative(dir, path), 'inside.txt');
  assert.deepEqual(links, ['link']);
});
