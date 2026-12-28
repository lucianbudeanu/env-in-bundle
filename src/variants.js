// The byte sequences a value can take once a bundler, a serializer or a
// developer has written it into a file.

const MIN_BYTES_FOR_BASE64 = 12;

/**
 * @param {string} value
 * @param {number} minBytes forms shorter than this are left out
 * @returns {{ encoding: string, bytes: Buffer }[]}
 */
export function variants(value, minBytes) {
  const found = new Map();
  const add = (encoding, text) => {
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length < minBytes) return;
    const id = bytes.toString('latin1');
    if (!found.has(id)) found.set(id, { encoding, bytes });
  };

  add('plain', value);

  // String literals: JSON and double-quoted, single-quoted, template.
  const json = JSON.stringify(value).slice(1, -1);
  add('escaped', json);
  add('escaped', control(value.replace(/[\\']/g, '\\$&')));
  const template = value.replace(/[\\`]/g, '\\$&').replace(/\$\{/g, '\\${');
  add('escaped', control(template));
  // Minifiers write a multi-line value as a template literal with the line
  // breaks in it.
  add('escaped', template.replace(/\r/g, '\\r'));
  // A string inside a string: source maps, serialized page data.
  const twice = JSON.stringify(json).slice(1, -1);
  add('escaped', twice);
  // JSON inside a single-quoted string, as webpack writes a JSON module.
  const single = json.replace(/[\\']/g, '\\$&');
  add('escaped', single);
  // JSON made safe for a <script> tag, as the common serializers write it,
  // and the same inside a string, as Next.js writes its page data.
  add('escaped', codes(json, /[&<>]/g, 'u', false));
  add('escaped', codes(twice, /[&<>]/g, 'u', false));
  add('escaped', codes(json, /[<\u2028\u2029]/g, 'u', true));
  add('escaped', codes(json, /[<>/\u2028\u2029]/g, 'u', true));
  add('escaped', json.replace(/\//g, '\\/'));
  // Minifiers that write ASCII only.
  if (/[^\x00-\x7f]/.test(json)) {
    for (const source of new Set([json, control(value.replace(/[\\']/g, '\\$&'))])) {
      for (const upper of [true, false]) {
        for (const style of ['x', 'u']) {
          add('escaped', codes(source, /[^\x00-\x7f]/gu, style, upper));
          add('escaped', codes(source, /[^\x00-\x7f]/gu, style, upper, true));
        }
      }
    }
  }

  const text = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  add('html-escaped', text);
  add('html-escaped', text.replace(/"/g, '&quot;').replace(/'/g, '&#x27;'));
  add('html-escaped', text.replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  add('html-escaped', text.replace(/"/g, '&quot;').replace(/'/g, '&apos;'));
  // An attribute value as a DOM serializer writes it: `<` and `>` stay.
  add('html-escaped', value.replace(/&/g, '&amp;').replace(/"/g, '&quot;'));

  // `strict` is the form of RFC 3986, which also encodes `!'()*`.
  const component = percent(encodeURIComponent, value);
  const strict = component.replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  for (const encoded of [component, strict, percent(encodeURI, value), form(value)]) {
    add('url-encoded', encoded);
    add('url-encoded', encoded.replace(/%20/g, '+'));
    add('url-encoded', encoded.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase()));
  }

  for (const source of new Set([value, json])) {
    const raw = Buffer.from(source, 'utf8');
    if (raw.length < MIN_BYTES_FOR_BASE64) continue;
    for (const core of base64Cores(raw)) {
      add('base64', core);
      add('base64', core.replace(/\+/g, '-').replace(/\//g, '_'));
    }
  }

  return [...found.values()];
}

function control(text) {
  return text.replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
}

// Writes the matched characters as escapes: `\xHH` (style `x`, below U+0100)
// or `\uHHHH`. A character above U+FFFF is two `\uHHHH` units, or `\u{H}`
// with `braces`.
function codes(text, chars, style, upper, braces = false) {
  const hex = (number, width) => {
    const digits = number.toString(16).padStart(width, '0');
    return upper ? digits.toUpperCase() : digits;
  };
  return text.replace(chars, (char) => {
    if (braces && char.length > 1) return `\\u{${hex(char.codePointAt(0), 1)}}`;
    let out = '';
    for (let index = 0; index < char.length; index++) {
      const unit = char.charCodeAt(index);
      out += style === 'x' && unit < 0x100 ? `\\x${hex(unit, 2)}` : `\\u${hex(unit, 4)}`;
    }
    return out;
  });
}

function percent(encode, value) {
  try {
    return encode(value);
  } catch {
    return value;
  }
}

function form(value) {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

// Base64 works on groups of three bytes, so the text for a value depends on
// where the value starts inside a larger encoded blob. For each of the three
// possible starts, this keeps the characters that depend on the value alone.
function base64Cores(raw) {
  const cores = [];
  for (let lead = 0; lead < 3; lead++) {
    const encoded = Buffer.concat([Buffer.alloc(lead), raw]).toString('base64').replace(/=+$/, '');
    const head = lead === 0 ? 0 : lead + 1;
    const tail = (lead + raw.length) % 3 === 0 ? 0 : 1;
    cores.push(encoded.slice(head, encoded.length - tail));
  }
  return cores;
}
