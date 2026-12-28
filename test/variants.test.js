import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { test } from 'node:test';

import { variants } from '../src/variants.js';

const texts = (value, min = 8) => variants(value, min).map(({ encoding, bytes }) => [encoding, bytes.toString('utf8')]);

test('a simple value has its plain and base64 forms only', () => {
  const encodings = new Set(texts('fake-value-0123456789').map(([encoding]) => encoding));
  assert.deepEqual([...encodings], ['plain', 'base64']);
});

test('covers string escapes and URL encoding', () => {
  const value = 'p@ss "word" it\'s\\here/ok?';
  const all = texts(value).map(([, text]) => text);
  assert.ok(all.includes(value));
  assert.ok(all.includes('p@ss \\"word\\" it\'s\\\\here/ok?'));
  assert.ok(all.includes('p@ss "word" it\\\'s\\\\here/ok?'));
  assert.ok(all.includes(encodeURIComponent(value)));
});

test('leaves out forms shorter than the minimum', () => {
  assert.deepEqual(texts('abcdefgh', 8), [['plain', 'abcdefgh']]);
  assert.deepEqual(texts('abcdefg', 8), []);
});

test('finds the value inside a larger base64 blob at any offset', () => {
  for (let round = 0; round < 300; round++) {
    const value = randomBytes(randomInt(9, 40)).toString('hex');
    const blob = Buffer.concat([randomBytes(randomInt(0, 7)), Buffer.from(value), randomBytes(randomInt(0, 7))]);
    const forms = variants(value, 8).filter(({ encoding }) => encoding === 'base64').map(({ bytes }) => bytes.toString());

    assert.ok(forms.some((form) => blob.toString('base64').includes(form)), `standard alphabet, round ${round}`);
    assert.ok(forms.some((form) => blob.toString('base64url').includes(form)), `URL alphabet, round ${round}`);
  }
});

test('a value with a lone surrogate does not throw', () => {
  assert.ok(variants('broken-\uD800-value', 8).length > 0);
});

const has = (value, text) => texts(value).some(([, form]) => form === text);

test('covers tabs and carriage returns in single-quoted and template strings', () => {
  assert.ok(has("it's\ta-fake-value", "it\\'s\\ta-fake-value"));
  assert.ok(has('fake`value\r${x}-end', 'fake\\`value\\r\\${x}-end'));
});

test('covers a string inside a string', () => {
  const value = 'fake "quoted" value\nline two';
  assert.ok(has(value, JSON.stringify(JSON.stringify(value)).slice(3, -3)));
});

test('covers the escapes that page serializers use', () => {
  const value = 'fake://h/p?a=1&b=<2>';
  assert.ok(has(value, 'fake://h/p?a=1\\u0026b=\\u003c2\\u003e'));
  assert.ok(has(value, 'fake://h/p?a=1&b=\\u003C2>'));
  assert.ok(has(value, 'fake:\\u002F\\u002Fh\\u002Fp?a=1&b=\\u003C2\\u003E'));
  assert.ok(has(value, 'fake:\\/\\/h\\/p?a=1&b=<2>'));
});

test('covers HTML text and attribute escaping', () => {
  const value = `fake&value<with>"both"'quotes'`;
  assert.ok(has(value, 'fake&amp;value&lt;with&gt;"both"\'quotes\''));
  assert.ok(has(value, 'fake&amp;value&lt;with&gt;&quot;both&quot;&#x27;quotes&#x27;'));
  assert.ok(has(value, 'fake&amp;value&lt;with&gt;&quot;both&quot;&#39;quotes&#39;'));
});

test('covers the ways a URL can carry the value', () => {
  const value = "fake pass/word?x=1&y='z'";
  assert.ok(has(value, encodeURIComponent(value)));
  assert.ok(has(value, encodeURIComponent(value).toLowerCase().replace('fake', 'fake')));
  assert.ok(has(value, encodeURI(value)));
  assert.ok(has(value, new URLSearchParams({ v: value }).toString().slice(2)));
  assert.ok(has(value, 'fake+pass%2Fword%3Fx%3D1%26y%3D\'z\''));
});

test('covers non-ASCII characters written as escapes', () => {
  const value = 'fake-pässwörd-\u{1F511}';
  for (const form of ['fake-p\\xE4ssw\\xF6rd-\\uD83D\\uDD11', 'fake-p\\xe4ssw\\xf6rd-\\ud83d\\udd11', 'fake-p\\u00e4ssw\\u00f6rd-\\u{1f511}', 'fake-p\\xE4ssw\\xF6rd-\\u{1F511}']) {
    assert.ok(has(value, form), form);
  }
});

test('covers base64 of the value as a JSON string', () => {
  const value = 'fake "service" account\n';
  const blob = Buffer.from(JSON.stringify({ key: value })).toString('base64');
  assert.ok(texts(value).some(([encoding, form]) => encoding === 'base64' && blob.includes(form)));
});

test('base64 forms start at 12 bytes', () => {
  assert.equal(texts('abcdefghijk').some(([encoding]) => encoding === 'base64'), false);
  assert.equal(texts('abcdefghijkl').some(([encoding]) => encoding === 'base64'), true);
});
