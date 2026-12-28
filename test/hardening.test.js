// Cases from a second outside reading: an argument or a piece of a value
// that was printed, a form or an order of files that was not searched, and a
// run that ended as clean without having read everything.

import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { main } from '../src/cli.js';
import { candidateValues } from '../src/parse-env.js';
import { scanFile } from '../src/scan.js';

const SECRET = 'fake-server-value-7c1e9b3d5a';
const CLEAN = { 'dist/app.js': 'console.log("nothing to see")\n' };

async function project(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'env-in-bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), content);
  }
  return dir;
}

async function run(cwd, args = [], env = {}) {
  let out = '';
  let err = '';
  const code = await main(args, {
    cwd,
    env,
    write: (text) => (out += text),
    writeError: (text) => (err += text),
    version: '0.0.0-test',
  });
  return { code, out, err };
}

test('an argument that starts with a dash is not printed', async (t) => {
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\n`, ...CLEAN });
  const value = 'qk8x7z2m9a1-made-up';
  const cases = [
    [`--${value}`],
    [`-${value}`],
    ['--var', `--${value}`],
    ['--var', `-----BEGIN ${value}-----`],
    ['--only', `-${value}`],
    ['--allow', `--${value}`],
    ['--env', `--${value}`],
    ['dist', `--${value}=x`],
    [`--json=${value}`],
  ];
  for (const args of cases) {
    const { code, out, err } = await run(cwd, args);
    assert.equal(code, 2, args.join(' '));
    assert.equal(out, '');
    assert.doesNotMatch(err, /qk8x7z2m9a1|made-up/, args.join(' '));
    assert.match(err, /^env-in-bundle: /);
  }

  const dashed = await run(cwd, ['--var', '--only']);
  assert.match(dashed.err, /--var needs a value/);
});

test('the last line of a block is not printed as a name', async (t) => {
  const long = 'RkFLRUZBS0VGQUtFRkFLRUZBS0VGQUtFRkFLRUZBS0VGQUtFRkFLRUZBS0VGQUtF';
  const files = [
    'SOME_CERT=-----BEGIN FAKE KEY-----\nQK8X7Z2M9A1==\n',
    `SOME_CERT=${long}\nQK8X7Z2M9A1=\n# end\n`,
    `SOME_CERT=${long}\nqk8x7z2m9a1=\n`,
    'SOME_TOKEN=\nQK8X7Z2M9A1==\nOTHER=fake-other-value-01\n',
    'FIRST=fake-other-value-02\nQK8X7Z2M9A1\n==\n',
    "DATA='it's made up\nqk8x7z2m9a1=fake-other-value-03\n# end\n'\n",
  ];
  for (const env of files) {
    for (const args of [[], ['--json']]) {
      const { out, err } = await run(await project(t, { '.env': env, ...CLEAN }), args);
      assert.doesNotMatch(out + err, /qk8x7z2m9a1/i, JSON.stringify(env));
    }
  }

  // A key with no value under an ordinary line keeps its name, also under
  // a placeholder or a token of 32 characters.
  for (const above of [SECRET, 'replace-me-with-a-32-character-string', '0123456789abcdef0123456789abcdef']) {
    const { out } = await run(await project(t, { '.env': `API_SECRET=${above}\nNOT_SET=\n`, ...CLEAN }));
    assert.match(out, /no value: NOT_SET\n/, above);
  }
});

test('a key asked for by name is checked or the run fails', async (t) => {
  const word = 'abcdefghij';
  const env = `API_SECRET=${SECRET}\nVITE_API_KEY=\${API_SECRET}\nOTHER_SECRET=fake-other-value-09\nDB_PASSWORD=${word}\nSHORT=abc12\nEMPTY=\n`;
  const cwd = await project(t, { '.env': env, 'dist/app.js': `a="${SECRET}";b="${word}"` });

  // Left to itself, a secret that a public key repeats is listed and passes.
  const plain = await run(cwd);
  assert.equal(plain.code, 0);
  assert.match(plain.out, /same value as a public variable: API_SECRET\n/);

  for (const args of [['--only', 'API_SECRET', '--only', 'OTHER_SECRET'], ['--only', 'DB_PASSWORD']]) {
    const { code, out } = await run(cwd, args);
    assert.equal(code, 1, args.join(' '));
    assert.match(out, new RegExp(`LEAK {2}${args[1]}\n`));
  }
  const named = await run(cwd, ['--var', 'API_SECRET'], { API_SECRET: SECRET });
  assert.equal(named.code, 1);

  // --var adds to --only.
  const both = await run(cwd, ['--only', 'OTHER_SECRET', '--var', 'DB_PASSWORD'], { DB_PASSWORD: word });
  assert.match(both.out, /LEAK {2}DB_PASSWORD\n/);

  for (const [args, reason] of [
    [['--only', 'SHORT', '--only', 'OTHER_SECRET'], /SHORT \(shorter than 8 characters\)/],
    [['--only', 'EMPTY', '--only', 'OTHER_SECRET'], /EMPTY \(no value\)/],
    [['--only', 'OTHER_SECRET', '--allow', 'OTHER_SECRET'], /OTHER_SECRET \(allowed\)/],
  ]) {
    const { code, out, err } = await run(cwd, args);
    assert.equal(code, 2, args.join(' '));
    assert.equal(out, '');
    assert.match(err, /a key named with --var or --only is not checked/);
    assert.match(err, reason);
  }
});

test('an option that takes no value says so, and an env file is named by its number', async (t) => {
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\n`, ...CLEAN });
  assert.match((await run(cwd, ['--json=x'])).err, /--json does not take a value/);
  assert.match((await run(cwd, ['--all=x'])).err, /--all does not take a value/);
  for (const args of [['--env=--qk8x7z2m9a1'], ['--env', 'qk8x7z2m9a1'], ['--env', '.env', '--env', 'qk8x7z2m9a1']]) {
    const { code, err } = await run(cwd, args);
    assert.equal(code, 2);
    assert.match(err, /env file number [12] does not exist/);
    assert.doesNotMatch(err, /qk8x7z2m9a1/);
  }
});

test('an empty .gz or .br file is a file like any other', async (t) => {
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\n`, ...CLEAN, 'dist/a.gz': '', 'dist/b.br': '' });
  const { code, out } = await run(cwd);
  assert.equal(code, 0);
  assert.doesNotMatch(out, /warning/);
});

test('two keys with no place to show are told apart', async (t) => {
  const block = '"-----BEGIN FAKE KEY-----\nq7x2k9==\nz4m8w1==\n-----END FAKE KEY-----"\n';
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\nSOME_CERT=${block}`, ...CLEAN });
  const { out } = await run(cwd, ['--json']);
  assert.doesNotMatch(out, /q7x2k9|z4m8w1/);
  const names = JSON.parse(out).skipped.map((entry) => entry.key);
  assert.equal(new Set(names).size, names.length, names.join(', '));
});

test('a name given with --only is printed as given', async (t) => {
  const cwd = await project(t, { '.env': `dbPassword=${SECRET}\n`, 'dist/app.js': `p="${SECRET}"` });
  assert.match((await run(cwd)).out, /LEAK {2}\.env:1\n/);
  assert.match((await run(cwd, ['--only', 'dbPassword'])).out, /LEAK {2}dbPassword\n/);
});

test('finds JSON inside a single-quoted string and inside a string made safe for a script tag', async (t) => {
  const value = 'fake"value\'with&both<0004>';
  const env = `A_KEY=fake"value'with&both<0004>\n`;
  const json = JSON.stringify({ k: value });
  const outputs = {
    'webpack JSON module': `m.exports=JSON.parse('${json.replace(/[\\']/g, '\\$&')}')`,
    'page data in a string': `self.__next_f.push([1,${JSON.stringify(json).replace(/&/g, '\\u0026').replace(/</g, '\\u003c').replace(/>/g, '\\u003e')}])`,
    'attribute from a DOM serializer': `<a title="${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">`,
    'attribute with &apos;': `<a title='${value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')}'>`,
    'strict percent-encoding': `u="?k=${encodeURIComponent(value).replace(/'/g, '%27')}"`,
  };
  for (const [name, output] of Object.entries(outputs)) {
    const { code } = await run(await project(t, { '.env': env, 'dist/app.js': output }));
    assert.equal(code, 1, name);
  }
});

test('an ASCII-only single-quoted string is found', async (t) => {
  const cwd = await project(t, { '.env': 'A_KEY=fäke"välue-0005\n', 'dist/app.js': "s='f\\xe4ke\"v\\xe4lue-0005'" });
  assert.equal((await run(cwd)).code, 1);
});

test('.env.local wins over the file of a mode, as in Next.js, and the other way round, as in Vite', async (t) => {
  const files = { '.env.production': 'PASS=fake-mode-pass-0006\nA_URL=db://u:${PASS}@h\n', '.env.local': 'PASS=fake-local-pass-0006\n' };
  for (const pass of ['fake-local-pass-0006', 'fake-mode-pass-0006']) {
    const cwd = await project(t, { ...files, 'dist/app.js': `u=btoa("db://u:${pass}@h")+"${Buffer.from(`db://u:${pass}@h`).toString('base64')}"` });
    const { code, out } = await run(cwd, ['--only', 'A_URL']);
    assert.equal(code, 1, pass);
    assert.match(out, /LEAK {2}A_URL\n/);
  }
});

test('a key the file leaves empty stays empty where the file wins', async (t) => {
  const cwd = await project(t, { '.env': 'FOO=\nBAR=${FOO:-fake-fallback-0007}\n', 'dist/app.js': 'f="fake-fallback-0007"' });
  assert.equal((await run(cwd, [], { FOO: 'set-somewhere-else' })).code, 1);
  assert.equal((await run(cwd)).code, 1);
});

test('a default that is itself a reference keeps a value with a dollar sign whole', () => {
  const values = candidateValues([['A=\nB=fake$&value$\'0008\nC=x-${A:-${B}}-y\n']], {}, null);
  assert.ok(values.get('C').has("x-fake$&value$'0008-y"), [...values.get('C')].join(' | '));
});

test('key or pw as a part of a name, salt and hmac make a long word a value to check', async (t) => {
  const word = 'abcdefghijklm';
  for (const key of ['API_KEY_LIVE', 'SIGNING_KEYS_V1', 'DB_PW_MAIN', 'ADMINPW', 'AUTH_SALT', 'HMAC_SEED']) {
    const cwd = await project(t, { '.env': `${key}=${word}\n`, 'dist/app.js': `k="${word}"` });
    assert.equal((await run(cwd)).code, 1, key);
  }
  const cwd = await project(t, { '.env': `MONKEY_NAME=${word}\nA_SECRET=${SECRET}\n`, 'dist/app.js': `k="${word}"` });
  assert.equal((await run(cwd)).code, 0);
});

test('every directory given has to exist, also one inside another', async (t) => {
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\n`, ...CLEAN });
  for (const args of [['dist', 'dist/missing'], ['.', 'missing'], ['dist', 'dist/app.js'], [''], ['dist', '']]) {
    const { code, out, err } = await run(cwd, args);
    assert.equal(code, 2, JSON.stringify(args));
    assert.equal(out, '');
    assert.match(err, /directory number [12] (does not exist|is not a directory|is an empty name)/);
    assert.doesNotMatch(err, /ENOENT|missing|app\.js/);
  }
});

test('a compressed file that does not decompress to its end is not a clean run', async (t) => {
  const whole = gzipSync(`x=1;\n${'0123456789abcdef'.repeat(40_000)}`);
  const files = { '.env': `API_SECRET=${SECRET}\n`, 'dist/cut.js.gz': whole.subarray(0, whole.length - 200) };

  const unread = await run(await project(t, { ...files, ...CLEAN }));
  assert.equal(unread.code, 2);
  assert.match(unread.out, /warning: {3}dist\/cut\.js\.gz: decompression stopped/);
  assert.match(unread.err, /could not read all of: dist\/cut\.js\.gz/);

  const json = await run(await project(t, { ...files, ...CLEAN }), ['--json']);
  assert.equal(json.code, 2);
  assert.deepEqual(JSON.parse(json.out).unread, ['dist/cut.js.gz']);

  // A value that is found is still the answer.
  const leak = await run(await project(t, { ...files, 'dist/app.js': `s="${SECRET}"` }));
  assert.equal(leak.code, 1);
  assert.equal(leak.err, '');
});

test('an error from reading a compressed file a second time is not taken for a broken archive', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'env-in-bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'app.js.gz');
  await writeFile(path, gzipSync('x=1'));

  let opened = 0;
  const open = (file) => {
    if (opened++ === 0) return createReadStream(file);
    return new Readable({
      read() {
        this.destroy(Object.assign(new Error('made-up read error'), { code: 'EIO', syscall: 'read' }));
      },
    });
  };
  await assert.rejects(scanFile(path, [Buffer.from('nothing')], undefined, open), { code: 'EIO' });
});

test('a linked directory outside the ones searched is not a clean run; one inside is', async (t) => {
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\n`, ...CLEAN, 'dist/assets/a.js': 'a=1', 'elsewhere/x.js': `s="${SECRET}"` });
  try {
    await symlink(join(cwd, 'dist', 'assets'), join(cwd, 'dist', 'same'), 'junction');
  } catch (error) {
    t.skip(`cannot create a link here: ${error.code}`);
    return;
  }
  const inside = await run(cwd);
  assert.equal(inside.code, 0, inside.err);
  assert.doesNotMatch(inside.out, /warning/);

  await symlink(join(cwd, 'elsewhere'), join(cwd, 'dist', 'linked'), 'junction');
  const outside = await run(cwd);
  assert.equal(outside.code, 2);
  assert.match(outside.out, /warning: {3}dist\/linked: linked directory outside the ones searched, not followed/);
  assert.match(outside.err, /could not read all of: dist\/linked/);

  // Passing the target makes the run whole, and finds what is there.
  assert.equal((await run(cwd, ['dist', 'elsewhere'])).code, 1);

  await rm(join(cwd, 'elsewhere'), { recursive: true });
  const nowhere = await run(cwd);
  assert.equal(nowhere.code, 0, nowhere.err);
  assert.match(nowhere.out, /warning: {3}dist\/linked: link that points nowhere/);
});

test('a linked file is read as the file it points to', async (t) => {
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\n`, ...CLEAN, 'shared/chunk.js': `s="${SECRET}"` });
  try {
    await symlink(join(cwd, 'shared', 'chunk.js'), join(cwd, 'dist', 'chunk.js'), 'file');
  } catch (error) {
    t.skip(`cannot create a link here: ${error.code}`);
    return;
  }
  const { code, out } = await run(cwd);
  assert.equal(code, 1);
  assert.match(out, /dist\/chunk\.js:1:4/);
});

test('a quoted value ends at a quote followed by whitespace of any kind, as in dotenv', () => {
  // Found by the comparison with @next/env: a byte order mark after the last quote.
  for (const space of ['\uFEFF', '\u00a0', '\f', '\u2003', ' \t']) {
    const values = candidateValues([[`A="$$\`\nA=\n\nB=\\""${space}`]], {}, null);
    assert.ok(values.get('A').has('$$`\nA=\n\nB=\\"'), JSON.stringify(space));
  }
});
