// Cases that an outside reading of the tool turned up. Each one was a value
// the tool printed or a value it did not find.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { candidateValues } from '../src/parse-env.js';
import { variants } from '../src/variants.js';

const SECRET = 'fake-server-value-4f9a1c7e2b';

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

test('a line of a quoted block that only Node reads as a key is not printed by name', async (t) => {
  const block = '"-----BEGIN FAKE KEY-----\nTUlJRWZha2VmYWtlZmFrZWZha2UwMTIzNDU2Nzg5\nq7x2k9==\n-----END FAKE KEY-----"\n';
  // Node takes the line under a key that ends in a space as its value, and
  // then reads the lines of the block as assignments.
  const files = [`OTHER_ONE= \nPRIVATE_KEY=${block}`, `OTHER_ONE= \nPRIVATE_KEY: ${block}`, `OTHER_ONE= \nPRIVATE_KEY=\n${block}`];

  for (const file of files) {
    const cwd = await project(t, { '.env': `${file}LAST_ONE=${SECRET}\n`, 'dist/app.js': 'x=1' });
    for (const args of [[], ['--json'], ['--only', 'LAST_ONE'], ['--all', '--min-length', '6']]) {
      const { code, out, err } = await run(cwd, args);
      assert.equal(code, 0, err);
      assert.equal(/q7x2k9/.test(out + err), false, `${JSON.stringify(file)} ${args.join(' ')}`);
    }
  }
});

test('reads a key that has other whitespace in front of it', async (t) => {
  for (const space of ['\u00a0', '\ufeff', '\f', '\u2003']) {
    const found = candidateValues([[`APP_NAME=demo-app\n${space}API_SECRET=${SECRET}\n`]], {});
    assert.ok(found.get('API_SECRET')?.has(SECRET), `U+${space.codePointAt(0).toString(16)}`);
  }

  const afterExport = candidateValues([[`export\u00a0API_SECRET=${SECRET}\n`]], {});
  assert.ok(afterExport.get('API_SECRET')?.has(SECRET));

  const quoted = candidateValues([['MULTI=\u00a0"line one\nline two fake"\n']], {});
  assert.ok(quoted.get('MULTI')?.has('line one\nline two fake'));

  const cwd = await project(t, { '.env': `APP_NAME=demo-app\n\u00a0API_SECRET=${SECRET}\n`, 'dist/app.js': `const k="${SECRET}";` });
  const { code, out } = await run(cwd);
  assert.equal(code, 1);
  assert.match(out, /LEAK {2}API_SECRET\n/);
});

test('finds a multi-line value written as a template literal with its line breaks', async (t) => {
  const value = '{\n  "client_email": "fake-bot@fake-project.invalid",\n  "private_key": "-----BEGIN FAKE KEY-----\\nQUFBQUZBS0VGQUtF\\n-----END FAKE KEY-----\\n"\n}';
  // What a minifier writes: the line breaks stay, each backslash is doubled.
  const literal = value.replace(/[\\`]/g, '\\$&').replace(/\$\{/g, '\\${');
  assert.ok(literal.includes('\n') && literal.includes('\\\\n'));
  assert.ok(variants(value, 8).some(({ bytes }) => bytes.toString('utf8') === literal));

  const cwd = await project(t, { '.env': `SERVICE_ACCOUNT_JSON='${value}'\n`, 'dist/app.js': `const account=\`${literal}\`;` });
  const { code, out } = await run(cwd);
  assert.equal(code, 1);
  assert.match(out, /LEAK {2}SERVICE_ACCOUNT_JSON\n/);

  const carriage = variants('first line fake\r\nsecond line fake', 8).map(({ bytes }) => bytes.toString('utf8'));
  assert.ok(carriage.includes('first line fake\\r\nsecond line fake'));
});

test('a site with pages named client and server is searched whole', async (t) => {
  const site = await project(t, {
    '.env': `API_SECRET=${SECRET}\n`,
    'dist/client/index.html': '<p>clients</p>',
    'dist/server/index.html': '<p>servers</p>',
    'dist/assets/index.js': `const k="${SECRET}";`,
  });
  const whole = await run(site);
  assert.equal(whole.code, 1);
  assert.match(whole.out, /searched: {2}dist \(3 files/);

  const build = await project(t, {
    '.env': `API_SECRET=${SECRET}\n`,
    'dist/client/app.js': 'x=1',
    'dist/server/entry.js': `const k="${SECRET}";`,
    'dist/index.js': `const k="${SECRET}";`,
    'dist/handler.js': 'x=1',
  });
  const split = await run(build);
  assert.equal(split.code, 0);
  assert.match(split.out, /searched: {2}dist\/client \(1 file/);

  // Another directory next to the two, a hidden one included, or an HTML
  // file there: not that layout.
  for (const extra of ['dist/.well-known/app.json', 'dist/assets/app.js', 'dist/index.html']) {
    const other = await project(t, {
      '.env': `API_SECRET=${SECRET}\n`,
      'dist/client/app.js': 'x=1',
      'dist/server/entry.js': 'x=1',
      [extra]: `{"k":"${SECRET}"}`,
    });
    const result = await run(other);
    assert.equal(result.code, 1, extra);
    assert.match(result.out, /searched: {2}dist \(3 files/);
  }
});

test('sixteen lower-case letters are checked, and so is a shorter word under a secret name', async (t) => {
  const cwd = await project(t, {
    '.env': [
      'SMTP_PASSWORD=qzjxkvwpfhgmbtdy',
      'MAIL_TOKEN=hunterfakeword',
      'API_KEY=fakekeyvalueabc',
      'ADMIN_PASSWORD=changeme',
      'DEPLOY_ENV=production',
      'ROLE_NAME=administrator',
      'KEYBOARD_LAYOUT=fakekeyvalueabc',
      '',
    ].join('\n'),
    'dist/app.js': 'a="qzjxkvwpfhgmbtdy";b="hunterfakeword";c="fakekeyvalueabc";d="changeme production administrator"',
  });
  const { code, out } = await run(cwd);
  assert.equal(code, 1);
  assert.match(out, /LEAK {2}SMTP_PASSWORD\n/);
  assert.match(out, /LEAK {2}MAIL_TOKEN\n/);
  assert.match(out, /LEAK {2}API_KEY\n/);
  assert.match(out, /ordinary value: ADMIN_PASSWORD, DEPLOY_ENV, ROLE_NAME, KEYBOARD_LAYOUT\n/);

  // The name can be written without separators, in camel case or in the plural.
  const names = ['SMTPPASSWORD', 'APIKEY', 'smtpPassword', 'AUTH_TOKENS', 'SIGNING_KEYS', 'MAIL_PW', 'PASSPHRASE', 'DB_CREDENTIALS'];
  const named = await project(t, {
    '.env': names.map((name) => `${name}=fakevaluefifteen\n`).join(''),
    'dist/app.js': 'a="fakevaluefifteen"',
  });
  const result = await run(named);
  assert.equal(result.code, 1);
  // A mixed-case name is printed as its place.
  for (const name of names) assert.match(result.out, new RegExp(`LEAK {2}${name === 'smtpPassword' ? '\\.env:3' : name}\\n`));
});
