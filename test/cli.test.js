import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { main } from '../src/cli.js';

const SECRET = 'fake-server-value-4f9a1c7e2b';
const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'env-in-bundle.js');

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

test('exits 0 when no checked value is in the output', async (t) => {
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\n`, 'dist/app.js': 'console.log("hello")' });
  const { code, out, err } = await run(cwd);
  assert.equal(code, 0);
  assert.equal(err, '');
  assert.match(out, /checked: {3}1 key\n/);
  assert.match(out, /No checked value was found/);
});

test('exits 1, names the key and the place, and never prints the value', async (t) => {
  const cwd = await project(t, {
    '.env': `API_SECRET=${SECRET}\nOTHER_SECRET=fake-other-value-99887766\n`,
    'dist/assets/app.js': `const a=1;\nfetch(u,{headers:{k:"${SECRET}"}})`,
  });
  const { code, out, err } = await run(cwd);
  assert.equal(code, 1);
  assert.match(out, /LEAK {2}API_SECRET\n {6}dist\/assets\/app\.js:2:22 {2}plain/);
  assert.match(out, /1 of 2 checked keys found/);
  assert.equal((out + err).includes(SECRET), false);

  const json = await run(cwd, ['--json']);
  assert.equal(json.code, 1);
  assert.equal(json.out.includes(SECRET), false);
  assert.deepEqual(JSON.parse(json.out).leaks, [
    { key: 'API_SECRET', file: 'dist/assets/app.js', line: 2, column: 22, encoding: 'plain', decompressed: false, count: 1 },
  ]);
});

test('finds escaped, URL-encoded and base64 forms', async (t) => {
  const value = 'p@ss "quoted" & more/1234';
  const cwd = await project(t, {
    '.env': `DB_PASSWORD='${value}'\n`,
    'dist/a.js': `x=${JSON.stringify(value)}`,
    'dist/b.js': `u="https://h/?p=${encodeURIComponent(value)}"`,
    'dist/c.js': `b="${Buffer.from(`user:${value}`).toString('base64')}"`,
  });
  const { code, out } = await run(cwd, ['--json']);
  assert.equal(code, 1);
  assert.deepEqual(
    JSON.parse(out).leaks.map(({ file, encoding }) => [file, encoding]),
    [
      ['dist/a.js', 'escaped'],
      ['dist/b.js', 'url-encoded'],
      ['dist/c.js', 'base64'],
    ],
  );
});

test('finds a value copied into the output as an env file', async (t) => {
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\n`, 'dist/.env': `API_SECRET=${SECRET}\n` });
  const { code, out } = await run(cwd);
  assert.equal(code, 1);
  assert.match(out, /dist\/\.env:1:12/);
});

test('public keys are not checked, and neither is a value they share', async (t) => {
  const cwd = await project(t, {
    '.env': 'NEXT_PUBLIC_API_URL=https://api.example.test\nAPI_URL=https://api.example.test\nMY_APP_KEY=fake-custom-public-123\n',
    '.env.local': `API_SECRET=${SECRET}\n`,
    'dist/app.js': 'u="https://api.example.test";k="fake-custom-public-123"',
  });
  const { code, out } = await run(cwd, ['--public-prefix', 'MY_APP_']);
  assert.equal(code, 0);
  assert.match(out, /public prefix: NEXT_PUBLIC_API_URL, MY_APP_KEY/);
  assert.match(out, /same value as a public variable: API_URL/);
});

test('ordinary values are skipped unless --all is given', async (t) => {
  const cwd = await project(t, {
    '.env': `NODE_ENV=production\nPORT=3000\nDEBUG_MODE=false\nAPI_SECRET=${SECRET}\n`,
    'dist/app.js': 'if("production"!==e)throw 1',
  });
  const plain = await run(cwd);
  assert.equal(plain.code, 0);
  assert.match(plain.out, /ordinary value: NODE_ENV/);
  assert.match(plain.out, /shorter than 8 characters: PORT, DEBUG_MODE/);

  const all = await run(cwd, ['--all']);
  assert.equal(all.code, 1);
  assert.match(all.out, /LEAK {2}NODE_ENV/);
});

test('--allow and --only narrow the check', async (t) => {
  const cwd = await project(t, {
    '.env': `API_SECRET=${SECRET}\nSITE_ORIGIN=https://www.example.test\n`,
    'dist/app.js': `o="https://www.example.test";s="${SECRET}"`,
  });
  assert.match((await run(cwd)).out, /2 of 2 checked keys found/);
  assert.match((await run(cwd, ['--allow', 'SITE_ORIGIN'])).out, /1 of 1 checked key found/);
  assert.match((await run(cwd, ['--only', 'SITE_ORIGIN'])).out, /LEAK {2}SITE_ORIGIN\n.*\n\n1 of 1 checked key found/);
});

test('--var reads a value from the environment', async (t) => {
  const cwd = await project(t, { 'out/app.js': `t="${SECRET}"` });
  const found = await run(cwd, ['--var', 'DEPLOY_TOKEN'], { DEPLOY_TOKEN: SECRET });
  assert.equal(found.code, 1);
  assert.match(found.out, /LEAK {2}DEPLOY_TOKEN\n {6}out\/app\.js:1:4/);

  const unset = await run(cwd, ['--var', 'DEPLOY_TOKEN'], {});
  assert.equal(unset.code, 2);
  assert.match(unset.err, /--var number 1 names a variable that is not set/);
});

test('checks the expanded form of a value that refers to another one', async (t) => {
  const cwd = await project(t, {
    '.env': 'DB_HOST=db.internal.test\nDATABASE_URL=postgres://app:fakepw@${DB_HOST}/main\n',
    'build/app.js': 'c="postgres://app:fakepw@db.internal.test/main"',
  });
  const { code, out } = await run(cwd, ['--only', 'DATABASE_URL']);
  assert.equal(code, 1);
  assert.match(out, /LEAK {2}DATABASE_URL/);
});

test('uses the given env files and directories instead of the defaults', async (t) => {
  const cwd = await project(t, {
    '.env': 'IGNORED_SECRET=fake-ignored-value-0001\n',
    'config/prod.env': `API_SECRET=${SECRET}\n`,
    'dist/app.js': 'x="fake-ignored-value-0001"',
    'public/site/app.js': `y="${SECRET}"`,
  });
  const { code, out } = await run(cwd, ['--env', 'config/prod.env', 'public/site']);
  assert.equal(code, 1);
  assert.match(out, /env files: config\/prod\.env\n/);
  assert.match(out, /searched: {2}public\/site \(1 file,/);
  assert.match(out, /LEAK {2}API_SECRET/);
});

test('example files are not read by default', async (t) => {
  const cwd = await project(t, {
    '.env.example': 'API_SECRET=fake-example-value-0001\n',
    '.env.production': `API_SECRET=${SECRET}\n`,
    'dist/app.js': 'x="fake-example-value-0001"',
  });
  const { code, out } = await run(cwd);
  assert.equal(code, 0);
  assert.match(out, /env files: \.env\.production\n/);
});

test('exits 2 whenever the check could not run', async (t) => {
  const withOutput = { 'dist/app.js': 'x=1' };
  const cases = [
    [{ ...withOutput }, [], /no values to check/],
    [{ '.env': `API_SECRET=${SECRET}\n` }, [], /no build output found/],
    [{ '.env': `API_SECRET=${SECRET}\n`, 'dist/.keep/x': '' }, ['missing-dir'], /directory number 1 does not exist/],
    [{ '.env': `API_SECRET=${SECRET}\n`, ...withOutput }, ['dist/app.js'], /is not a directory/],
    [{ '.env': `API_SECRET=${SECRET}\n`, 'empty/sub/.gitkeep': '' }, ['empty/none'], /directory number 1 does not exist/],
    [{ '.env': `API_SECRET=${SECRET}\n`, ...withOutput }, ['--env', 'nope.env'], /env file number 1 does not exist/],
    [{ '.env': `API_SECRET=${SECRET}\n`, ...withOutput }, ['--only', 'API_SECRE'], /--only number 1 names a key that is not among the ones read/],
    [{ '.env': 'PORT=3000\nNEXT_PUBLIC_X=fake-public-value-01\n', ...withOutput }, [], /nothing to check: all 2 keys were skipped/],
    [{ '.env': `API_SECRET=${SECRET}\n`, ...withOutput }, ['--min-length', '3'], /--min-length must be a whole number/],
    [{ '.env': `API_SECRET=${SECRET}\n`, ...withOutput }, ['--min-length', '8.5'], /--min-length must be a whole number/],
    [{ '.env': `API_SECRET=${SECRET}\n`, ...withOutput }, ['--min-length', '-8'], /min-length/],
    [{ '.env': `API_SECRET=${SECRET}\n`, ...withOutput }, ['--unknown'], /not an option of this tool/],
    [{ '.env': `API_SECRET=${SECRET}\n`, ...withOutput }, ['--public-prefix', ''], /non-empty prefix/],
  ];
  for (const [files, args, message] of cases) {
    const cwd = await project(t, files);
    const { code, out, err } = await run(cwd, args);
    assert.equal(code, 2, `${args.join(' ')}: ${err}`);
    assert.match(err, message);
    assert.equal(out, '');
  }
});

test('exits 2 when the directory has no files', async (t) => {
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\n` });
  await mkdir(join(cwd, 'dist'));
  const { code, err } = await run(cwd);
  assert.equal(code, 2);
  assert.match(err, /no files in dist/);
});

test('the installed command sets the exit code', async (t) => {
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\n`, 'dist/app.js': `s="${SECRET}"` });
  const leak = spawnSync(process.execPath, [BIN], { cwd, encoding: 'utf8' });
  assert.equal(leak.status, 1);
  assert.equal((leak.stdout + leak.stderr).includes(SECRET), false);

  const clean = spawnSync(process.execPath, [BIN, '--allow', 'API_SECRET', '--var', 'OTHER'], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, OTHER: 'fake-other-value-55443322' },
  });
  assert.equal(clean.status, 0, clean.stderr);

  assert.match(spawnSync(process.execPath, [BIN, '--version'], { encoding: 'utf8' }).stdout, /^\d+\.\d+\.\d+\n$/);
  assert.match(spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' }).stdout, /^Usage: env-in-bundle/);
});

test('a mixed-case word, a long number and a short secret-looking word are checked', async (t) => {
  const cwd = await project(t, {
    '.env': 'A=kJhGfDsAqWeRtYuI\nB=12345678901234567890\nC=http://localhost:3000\nD=Europe/Bucharest\nE=86400000\nF=Production\n',
    'dist/app.js': 'a="kJhGfDsAqWeRtYuI";b=12345678901234567890;c="http://localhost:3000";d="Europe/Bucharest";e=86400000;f="Production"',
  });
  const { code, out } = await run(cwd);
  assert.equal(code, 1);
  assert.match(out, /ordinary value: C, D, E, F\n/);
  assert.match(out, /LEAK {2}A\n/);
  assert.match(out, /LEAK {2}B\n/);
  assert.match(out, /2 of 2 checked keys found/);
});

test('the value the environment holds for a key in the file is checked', async (t) => {
  const real = 'fake-real-value-7d2e9c41';
  const cwd = await project(t, { '.env': 'API_SECRET=dev-placeholder-0000\nPASS_THROUGH=${PASS_THROUGH}\n', 'dist/app.js': `k="${real}"` });

  assert.equal((await run(cwd)).code, 0);

  const overridden = await run(cwd, [], { API_SECRET: real });
  assert.equal(overridden.code, 1);
  assert.match(overridden.out, /also with the value from the environment: API_SECRET\n/);
  assert.match(overridden.out, /LEAK {2}API_SECRET\n/);

  const passed = await run(cwd, [], { PASS_THROUGH: real });
  assert.equal(passed.code, 1);
  assert.match(passed.out, /LEAK {2}PASS_THROUGH\n/);
  assert.equal((overridden.out + passed.out).includes(real), false);
});

test('an argument that should be a name is never printed', async (t) => {
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\n`, 'dist/app.js': 'x=1' });
  for (const args of [['--var', SECRET], ['--only', SECRET], ['--var', 'toString'], ['--var', '']]) {
    const { code, out, err } = await run(cwd, args, { OTHER: 'x' });
    assert.equal(code, 2, args.join(' '));
    assert.equal((out + err).includes(SECRET), false);
  }
});

test('a key asked for by name is checked whatever its prefix', async (t) => {
  const cwd = await project(t, {
    '.env': `VITE_OOPS=${SECRET}\nOTHER=fake-other-value-99887766\n`,
    'none.env': '',
    'dist/app.js': `s="${SECRET}"`,
  });
  assert.equal((await run(cwd)).code, 0);

  const only = await run(cwd, ['--only', 'VITE_OOPS']);
  assert.equal(only.code, 1);
  assert.match(only.out, /LEAK {2}VITE_OOPS\n/);

  const named = await run(cwd, ['--var', 'NEXT_PUBLIC_TOKEN', '--env', 'none.env'], { NEXT_PUBLIC_TOKEN: SECRET });
  assert.equal(named.code, 1);
  assert.match(named.out, /LEAK {2}NEXT_PUBLIC_TOKEN\n/);
});

test('PUBLIC_ is not a public prefix unless asked for', async (t) => {
  const cwd = await project(t, { '.env': `PUBLIC_KEY_PASSPHRASE=${SECRET}\n`, 'dist/app.js': `s="${SECRET}"` });
  assert.equal((await run(cwd)).code, 1);
  const allowed = await run(cwd, ['--public-prefix', 'PUBLIC_']);
  assert.equal(allowed.code, 2);
  assert.match(allowed.err, /nothing to check/);
});

test('every directory given must hold files, and none is searched twice', async (t) => {
  const cwd = await project(t, { '.env': `API_SECRET=${SECRET}\n`, 'public/a.js': `s="${SECRET}"`, 'public/sub/b.js': 'x=1' });
  await mkdir(join(cwd, 'dist'));

  const empty = await run(cwd, ['dist', 'public']);
  assert.equal(empty.code, 2);
  assert.match(empty.err, /no files in dist/);

  const twice = await run(cwd, ['public', 'public/sub', 'public']);
  assert.equal(twice.code, 1);
  assert.match(twice.out, /searched: {2}public \(2 files, /);
  assert.equal(twice.out.match(/LEAK/g).length, 1);
});

test('a build with client and server parts is searched in the client part', async (t) => {
  const cwd = await project(t, {
    '.env': `API_SECRET=${SECRET}\n`,
    'dist/client/app.js': 'x=1',
    'dist/server/entry.js': `s="${SECRET}"`,
  });
  const { code, out } = await run(cwd);
  assert.equal(code, 0);
  assert.match(out, /searched: {2}dist\/client \(1 file, /);
  assert.equal((await run(cwd, ['dist'])).code, 1);
});

test('reports the earliest place and the count, also for a second value of the key', async (t) => {
  const second = 'fake-second-value-222333';
  const cwd = await project(t, {
    '.env': `K=${SECRET}\nK=${second}\n`,
    'dist/app.js': `a="${second}";\nb=1;\nc="${SECRET}";d="${SECRET}";\n`,
  });
  const { code, out } = await run(cwd);
  assert.equal(code, 1);
  assert.match(out, /LEAK {2}K\n {6}dist\/app\.js:1:4 {2}plain, 2 times\n/);
});

test('finds the forms that page data and markup use', async (t) => {
  const value = 'fake://user:fakepw@db.internal/main?ssl=1&pool=5';
  const cwd = await project(t, {
    '.env': `DB=${value}\n`,
    'dist/page.html': `<a href="${value.replace(/&/g, '&amp;')}">x</a>`,
    'dist/data.js': `self.__data=${JSON.stringify(value).replace(/&/g, '\\u0026')}`,
    'dist/app.js.map': JSON.stringify({ sourcesContent: [`const u = ${JSON.stringify(value + '"')}`] }),
    'dist/packed.js.gz': gzipSync(`u="${value}"`),
  });
  const { code, out } = await run(cwd, ['--json']);
  assert.equal(code, 1);
  const found = JSON.parse(out).leaks.map(({ file, encoding, decompressed }) => [file, encoding, decompressed]);
  assert.deepEqual(found, [
    ['dist/app.js.map', 'plain', false],
    ['dist/data.js', 'escaped', false],
    ['dist/packed.js.gz', 'plain', true],
    ['dist/page.html', 'html-escaped', false],
  ]);
  assert.match((await run(cwd)).out, /packed\.js\.gz:1:4 {2}plain, after decompression\n/);
});

test('key material that reads as a key name is shown as a place, not as text', async (t) => {
  const tail = 'Zm9vYmFyZmFrZXRhaWwx';
  const blocks = [
    `PRIVATE_KEY=-----BEGIN FAKE KEY-----\nTUlJRWZha2VmYWtlZmFrZWZha2UwMTIzNDU2Nzg5YWJjZGVm\n${tail}==\n-----END FAKE KEY-----\n`,
    `PRIVATE_KEY=-----BEGIN FAKE KEY-----\n${tail}=\n-----END FAKE KEY-----\n`,
    `PRIVATE_KEY="-----BEGIN FAKE KEY-----\nTUlJRWZha2VmYWtlZmFrZWZha2Uw\n${tail}=\n-----END FAKE KEY-----"\n`,
    `PRIVATE_KEY="fake \\" header\n${tail}=="\n`,
    `PRIVATE_KEY="fake \\" header\n${tail}= \nTUlJRWZha2VmYWtlZmFrZWZha2Uw\n`,
  ];
  // The last line of a block can also be in one case, as a name is.
  for (const end of ['QK8X7Z2M9A1', 'qk8x7z2m9a1', 'QK8']) {
    blocks.push(
      `PRIVATE_KEY=-----BEGIN FAKE KEY-----\nTUlJRWZha2VmYWtlZmFrZWZha2Uw\n${end}=\n-----END FAKE KEY-----\n`,
      `PRIVATE_KEY=-----BEGIN FAKE KEY-----\nTUlJRWZha2VmYWtlZmFrZWZha2Uw\n${end}=\n\n`,
      `PRIVATE_KEY="fake \\" header\nTUlJRWZha2VmYWtlZmFrZWZha2Uw\n${end}="\n`,
      `PRIVATE_KEY="-----BEGIN FAKE KEY-----\n${end}=\n`,
      `PRIVATE_KEY='-----BEGIN FAKE KEY-----\n${end}==\n-----END FAKE KEY-----\n`,
    );
  }

  for (const block of blocks) {
    const end = /\n([A-Za-z0-9]+)=+ ?"?\n/.exec(block)[1];
    const cwd = await project(t, { '.env': `FIRST_ONE=\n${block}`, '.env.local': `OTHER=${SECRET}\n`, 'dist/app.js': 'x=1' });
    for (const args of [[], ['--json'], ['--only', 'OTHER'], ['--all', '--min-length', '6']]) {
      const { code, out, err } = await run(cwd, args);
      assert.equal(code, 0, err);
      assert.equal(new RegExp(`\\b${end}\\b`).test(out + err), false, `${JSON.stringify(block)} ${args.join(' ')}`);
    }
  }

  // A key right under such a block is shown as a place too; one that is
  // set apart from it keeps its name.
  const cwd = await project(t, { '.env': `${blocks[0]}NEXT_ONE=\n# more\nEMPTY_ONE=\n`, 'dist/app.js': 'x=1' });
  const { out } = await run(cwd);
  assert.match(out, /no value: \.env:3, \.env:5, EMPTY_ONE\n/);
});

test('a template with empty keys works with the environment and stops without it', async (t) => {
  const template = 'DB_HOST=\nDB_USER=\nDB_PASSWORD=\nDB_NAME=\nDATABASE_URL=db://${DB_USER}:${DB_PASSWORD}@${DB_HOST}/${DB_NAME}\nPAYMENTS_SECRET_KEY=\n';
  const env = { DB_HOST: 'db.internal.test', DB_USER: 'fake-user', DB_PASSWORD: 'fake-db-pass-5521', DB_NAME: 'main', PAYMENTS_SECRET_KEY: SECRET };
  const url = 'db://fake-user:fake-db-pass-5521@db.internal.test/main';

  const leaky = await project(t, { '.env.example': template, 'dist/app.js': `u="${url}"` });
  const found = await run(leaky, ['--env', '.env.example', '--allow', 'DB_HOST', 'dist'], env);
  assert.equal(found.code, 1, found.err);
  assert.match(found.out, /LEAK {2}DATABASE_URL\n/);
  assert.match(found.out, /LEAK {2}DB_PASSWORD\n/);

  const clean = await project(t, { '.env.example': template, 'dist/app.js': 'x=1' });
  assert.equal((await run(clean, ['--env', '.env.example', 'dist'], env)).code, 0);

  const bare = await project(t, { '.env.example': 'PAYMENTS_SECRET_KEY=\nDATABASE_URL=\nSMTP_PASSWORD=\n', 'dist/app.js': 'x=1' });
  const unset = await run(bare, ['--env', '.env.example', 'dist'], {});
  assert.equal(unset.code, 2);
  assert.match(unset.err, /nothing to check: all 3 keys were skipped \(3 no value\)/);
});

test('files of one mode are read together, and the mode that wins gives the value', async (t) => {
  const cwd = await project(t, {
    '.env': 'HOST=dev.internal.test\nURL=db://${HOST}/main\n',
    '.env.production': 'HOST=prod.internal.test\n',
    '.env.local': 'EXTRA=fake-local-value-1234\n',
    'dist/app.js': 'u="db://prod.internal.test/main"',
  });
  const { code, out } = await run(cwd);
  assert.equal(code, 1);
  assert.match(out, /env files: \.env, \.env\.local, \.env\.production\n/);
  assert.match(out, /LEAK {2}URL\n/);
});

test('reads a linked env file and reports a link in the output', async (t) => {
  const cwd = await project(t, { 'real/shared.env': `API_SECRET=${SECRET}\n`, 'dist/app.js': `s="${SECRET}"`, 'elsewhere/x.js': 'x=1' });
  try {
    await symlink(join(cwd, 'real', 'shared.env'), join(cwd, '.env'), 'file');
    await symlink(join(cwd, 'elsewhere'), join(cwd, 'dist', 'linked'), 'junction');
  } catch (error) {
    t.skip(`cannot create a link here: ${error.code}`);
    return;
  }
  const { code, out } = await run(cwd);
  assert.equal(code, 1);
  assert.match(out, /env files: \.env\n/);
  assert.match(out, /warning: {3}dist\/linked: linked directory outside the ones searched, not followed/);
});
