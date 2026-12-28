import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { test } from 'node:test';
import * as util from 'node:util';

import { candidateValues, parseEnv } from '../src/parse-env.js';

// Not in Node.js before 20.12.
const parseEnvFile = util.parseEnv;

const pairs = (text) => parseEnv(text).map(({ key, value }) => [key, value]);
const forms = (text, outer) => Object.fromEntries([...candidateValues([[text]], outer)].map(([key, set]) => [key, [...set]]));
const has = (list, ...values) => {
  for (const value of values) assert.ok(list?.includes(value), `${JSON.stringify(value)} not in ${JSON.stringify(list)}`);
};

test('reads plain, exported and spaced assignments', () => {
  assert.deepEqual(pairs('A=1\nexport B=two\n  C = three  \n'), [
    ['A', '1'],
    ['B', 'two'],
    ['C', 'three'],
  ]);
});

test('skips comments, blank lines and lines that are not assignments', () => {
  assert.deepEqual(pairs('# note\n\nnot an assignment\nA=1\n#B=2\n'), [['A', '1']]);
});

test('cuts an inline comment only after whitespace', () => {
  assert.deepEqual(pairs('A=value # note\nB=value#kept\nC=#\n'), [
    ['A', 'value'],
    ['B', 'value#kept'],
    ['C', ''],
  ]);
});

test('keeps quoted values as written, including # and line breaks', () => {
  assert.deepEqual(pairs('A="one # two"\nB=\'x y\'\nC=`z`\nD="line1\nline2" # note\nE=after\n'), [
    ['A', 'one # two'],
    ['B', 'x y'],
    ['C', 'z'],
    ['D', 'line1\nline2'],
    ['E', 'after'],
  ]);
});

test('numbers the lines, also after a value that spans lines', () => {
  const lines = parseEnv('A=1\n\nB="x\ny"\nC=3\n').map(({ key, lineNumber }) => [key, lineNumber]);
  assert.deepEqual(lines, [['A', 1], ['B', 3], ['C', 5]]);
});

test('handles a byte order mark and Windows line endings', () => {
  assert.deepEqual(pairs('\uFEFFA=1\r\nB="x"\r\n'), [
    ['A', '1'],
    ['B', 'x'],
  ]);
});

test('an escaped quote does not close a double-quoted value', () => {
  const result = forms('A="say \\"hi\\" now"\nB=next\n');
  has(result.A, 'say \\"hi\\" now', 'say "hi" now');
  assert.deepEqual(result.B, ['next']);
});

test('offers the escaped and the unescaped reading of a double-quoted value', () => {
  has(forms('A="a\\nb\\"c"\n').A, 'a\\nb\\"c', 'a\nb\\"c', 'a\nb"c');
});

test('a doubled backslash before n is a backslash and an n', () => {
  has(forms('A="foo\\\\nbar\\tend"\n').A, 'foo\\nbar\tend', 'foo\\\nbar\\tend');
});

test('a single-quoted value keeps its backslashes and is offered expanded too', () => {
  has(forms("A='a\\\\nb $HOME ${X}'\n", { HOME: '/home/u' }).A, 'a\\\\nb $HOME ${X}', 'a\\\\nb /home/u ');
});

test('offers the expanded reading next to the literal one', () => {
  const result = forms('HOST=db.internal\nURL=db://user:pw@${HOST}/app\nBARE=$HOST:5432\n');
  has(result.URL, 'db://user:pw@${HOST}/app', 'db://user:pw@db.internal/app');
  has(result.BARE, '$HOST:5432', 'db.internal:5432');
});

test('expansion uses defaults, outer variables and escaped dollars', () => {
  const result = forms('A=${MISSING:-fallback}\nB=${OUTER}\nC=price\\$5\nD=${MISSING}\n', { OUTER: 'from-outside' });
  has(result.A, 'fallback');
  has(result.B, 'from-outside');
  has(result.C, 'price$5');
  has(result.D, '');
});

test('a key set more than once keeps every value', () => {
  has(forms('A=first-value\nA=second-value\n').A, 'first-value', 'second-value');
});

test('the value the environment holds for a key is a candidate', () => {
  has(forms('API=dev-placeholder-0000\n', { API: 'fake-real-value-9999' }).API, 'dev-placeholder-0000', 'fake-real-value-9999');
  has(forms('API=\n', { API: 'fake-real-value-9999' }).API, '', 'fake-real-value-9999');
});

test('a key that refers to itself takes the value from the environment', () => {
  has(forms('TOKEN=${TOKEN}\n', { TOKEN: 'fake-real-value-9999' }).TOKEN, 'fake-real-value-9999');
  has(forms('TOKEN=${TOKEN}\n').TOKEN, '${TOKEN}', '');
});

test('a reference uses the environment value and the file value of the other key', () => {
  has(forms('PASS=dev-pass\nURL=db://u:${PASS}@h/main\n', { PASS: 'fake-real-pass' }).URL, 'db://u:dev-pass@h/main', 'db://u:fake-real-pass@h/main');
});

test('references are resolved through several keys, in any order', () => {
  const result = forms('T=${P2}-Lm7Tr2Vb8\nP2=${P1}Kq4\nP1=Zx9\n');
  has(result.T, 'Zx9Kq4-Lm7Tr2Vb8');
  has(result.P2, 'Zx9Kq4');
});

test('a file that wins gives its value to a reference in another file', () => {
  const sets = [['HOST=dev.internal\nURL=db://${HOST}/main\n', 'HOST=prod.internal\n']];
  has([...candidateValues(sets).get('URL')], 'db://prod.internal/main');
});

test('understands the :+ and + forms, and the older reading that knows :- only', () => {
  const result = forms('SET=yes\nA=${SET:+alt}-tail\nB=${MISSING:+alt}\nC=${SET+alt}\nD=${MISSING-d2}x\nE=${SET:-dflt}\n');
  has(result.A, 'alt-tail', 'yes:+alt}-tail');
  has(result.B, '');
  has(result.C, 'alt');
  has(result.D, 'd2x', '-d2}x');
  has(result.E, 'yes', 'dflt');
});

test('a name from the prototype chain is not a variable', () => {
  has(forms('A=${constructor}x\n', {}).A, 'x');
  assert.equal(forms('A=${constructor}x\n', {}).A.some((form) => form.includes('function')), false);
});

test('offers an unquoted value cut at the first # as well', () => {
  has(forms('K=fakeTokenPart1234#rest99\n').K, 'fakeTokenPart1234#rest99', 'fakeTokenPart1234');
});

test('reads the KEY: value form', () => {
  assert.deepEqual(pairs('TOKEN: fake-value-12345678\nhttp://not-a-key\n'), [['TOKEN', 'fake-value-12345678']]);
});

test('a backslash before the closing quote does not swallow the next lines', () => {
  const result = forms('D="C:\\backups\\"\nS=fake-secret-12345678\nO="x"\n');
  assert.deepEqual(result.S, ['fake-secret-12345678']);
  has(result.D, 'C:\\backups\\');
  assert.deepEqual(result.O, ['x']);
});

test('an unclosed quote does not swallow the next lines', () => {
  const result = forms('A="open\nS=fake-secret-12345678\nO="x"\n');
  has(result.S, 'fake-secret-12345678');
  has(result.A, '"open');
});

test('lines inside a value that every loader ends at the same quote are not assignments', () => {
  const result = forms('A="first\nSupport: support@example.test\nINNER=fake-inner-value-1234\nlast"\nB=after\n');
  assert.deepEqual(Object.keys(result), ['A', 'B']);
  has(result.A, 'first\nSupport: support@example.test\nINNER=fake-inner-value-1234\nlast');
});

test('lines inside a value that loaders end at different places are read as assignments too', () => {
  const result = forms('A="first \\" more\nINNER=fake-inner-value-1234\nlast"\nB=after\n');
  has(result.INNER, 'fake-inner-value-1234');
  has(result.B, 'after');
});

test('a quoted value followed by more text is read as unquoted', () => {
  has(forms('A="abc"def\n').A, '"abc"def');
});

test('reads a key whose separator or quoted value is on the next line', () => {
  has(forms('A\n=fake-value-12345678\n').A, 'fake-value-12345678');
  has(forms('A=\n"fake-value-12345678"\n').A, 'fake-value-12345678');
  has(forms('A:\n"fake-value-12345678"\n').A, 'fake-value-12345678');
});

test('an empty key does not take the next assignment as its value', () => {
  const result = forms('DB_HOST=\nDB_NAME=\nURL=db://${DB_HOST}/${DB_NAME}\n');
  assert.deepEqual(result.DB_HOST, ['']);
  assert.deepEqual(result.DB_NAME, ['']);
});

test('a template with many empty keys and references stays small', () => {
  const names = Array.from({ length: 60 }, (_, index) => `KEY_${index}`);
  const text = `${names.map((name) => `${name}=`).join('\n')}\nURL=db://${names.slice(0, 8).map((name) => `\${${name}}`).join(':')}\n`;
  const outer = Object.fromEntries(names.map((name, index) => [name, `fake-env-value-${index}`]));
  const result = candidateValues([[text], [text, text], [text]], outer);
  assert.ok(result.get('URL').size < 10, `${result.get('URL').size} candidates`);
  has([...result.get('URL')], `db://${names.slice(0, 8).map((name) => outer[name]).join(':')}`);
});

test('files that feed on themselves end quickly', () => {
  const hostile = [
    "PW=fakePw$'1234\nA=${PW}-${PW}\nB=${A}${A}\n",
    "E=\nB='${B}${E}http://h'\\\n",
    'A=$B$B$B$B\nB=$C$C$C$C\nC=$D$D$D$D\nD=$A$A$A$A\n',
    Array.from({ length: 12 }, (_, index) => `K${index}=$K${index + 1}/$K${index + 1}`).join('\n') + '\nK12=x\n',
    'A=a-${B}\nB=b-${A}\n',
  ];
  for (const text of hostile) {
    const started = performance.now();
    const result = candidateValues([[text]], { PW: "fakePw$'1234" });
    assert.ok(performance.now() - started < 2000, JSON.stringify(text));
    for (const set of result.values()) for (const form of set) assert.ok(form.length <= 70000);
  }
});

const ROUNDS = Number(process.env.FUZZ_ROUNDS ?? 3000);

// Whatever Node's own parser returns for a key has to be among the
// candidates, with or without Node's reading built in. Node keeps a no-break
// space or a form feed at the ends of a value. Without Node's reading the
// candidate is the value without them, which a search finds inside Node's.
test('covers what the Node.js env file parser returns', { skip: typeof parseEnvFile !== 'function' }, () => {
  const pieces = ['A', 'B_1', '=', '=', ' ', '"', "'", '`', '#', '\\', '\n', '\n', 'x', 'fake', '$A', '${B_1}', ' # c', '\\n', 'export ', '\u00a0', '\f'];
  for (let round = 0; round < ROUNDS; round++) {
    const text = Array.from({ length: randomInt(1, 14) }, () => pieces[randomInt(pieces.length)]).join('');
    if (/(^|\n)\s*(export\s+)?=/.test(text)) continue; // a line with no key
    for (const parser of [parseEnvFile, null]) {
      const mine = candidateValues([[text]], {}, parser);
      for (const [key, value] of Object.entries(parseEnvFile(text))) {
        if (!/^[A-Za-z0-9_.-]+$/.test(key)) continue;
        const found = mine.get(key);
        const inside = parser === null && (value.trim() === '' || found?.has(value.trim()));
        assert.ok(found?.has(value) || inside, `${JSON.stringify(text)}: ${key} = ${JSON.stringify(value)}`);
      }
    }
  }
});

test('a value with a replace pattern in it is also kept whole where another key refers to it', () => {
  // Vite and Next.js put the value in with String.prototype.replace, which
  // reads `$'` and `$1` in it. A shell or Docker Compose does not.
  const quote = forms("PASS=pa$'word-fake1\nURL=db://u:${PASS}@h/db\n");
  has(quote.URL, "db://u:pa$'word-fake1@h/db", 'db://u:pa@h/dbword-fake1@h/db');

  const match = forms('PASS=pa$&word-fake1\nURL=db://u:${PASS}@h/db\n');
  has(match.URL, 'db://u:pa$&word-fake1@h/db');

  const group = forms('PASS=pa$1word-fake1\nURL=db://u:$PASS@h/db\n');
  has(group.URL, 'db://u:pa$1word-fake1@h/db', 'db://u:pa-fake1@h/db');
});

test('the plain expansion knows the shell operators and an escaped dollar', () => {
  const found = forms('SET=fake-value-1\nEMPTY=\nA=${SET:-d}/${EMPTY:-d1}/${EMPTY-d2}/${MISSING-d3}\nB=${SET:+alt}/${EMPTY:+alt}/${EMPTY+alt2}\nC=cost \\$5 for $SET\nD=${MISSING:-$SET}\n');
  has(found.A, 'fake-value-1/d1//d3');
  has(found.B, 'alt//alt2');
  has(found.C, 'cost $5 for fake-value-1');
  has(found.D, 'fake-value-1');
});

test('marks an assignment that may be a line of a longer value', () => {
  const stray = (text) => [...new Set(parseEnv(text).filter((entry) => entry.stray).map((entry) => entry.key))];

  assert.deepEqual(stray('A=1\nB="two"\n\n# note\nC=three\nD="multi\nline"\nE=5\n'), []);
  assert.deepEqual(stray('KEY=-----BEGIN-----\nTUlJRWZha2U/\nQK8=\n-----END-----\n\nNEXT=1\n# note\nLAST=2\n'), ['KEY', 'QK8', 'NEXT']);
  assert.deepEqual(stray('KEY="fake \\" header\nQK8="\n# note\nLAST="2"\nMORE=3\n'), ['QK8', 'LAST']);
  assert.deepEqual(stray('KEY="never closed\nQK8=\nLAST=2\n'), ['QK8', 'LAST']);
});

test('a key on a line that dotenv does not see is also left out when references are resolved', () => {
  // dotenv ends the first value at the second escaped quote, so for it INNER
  // is not a key and the reference to it resolves to nothing. Node ends the
  // value earlier and reads INNER.
  const found = forms('FIRST="a \\" b\nINNER=fake-inner-value\\" # note\nURL=pre-${INNER}-post\n');
  has(found.URL, 'pre--post', 'pre-fake-inner-value\\"-post');
  has(found.INNER, 'fake-inner-value\\"');
});

