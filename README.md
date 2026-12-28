# env-in-bundle

Checks, after a build, that the values in your env files are not in the files you ship to the browser. It is a command for CI, with no dependencies, and it works with any bundler and any env loader.

It takes the values from your `.env` files and from the environment, then searches the build output for each one: as written, inside string literals, HTML-escaped, URL-encoded and base64-encoded. The report names the key and the place. It never prints a value.

```console
$ npx env-in-bundle
env files: .env
searched:  dist (3 files, 1.6 kB)
checked:   2 keys
skipped:   3 keys
  public prefix: VITE_SITE_NAME
  ordinary value: DEPLOY_ENV
  shorter than 8 characters: PORT

LEAK  PAYMENTS_SECRET_KEY
      dist/assets/index-CU1L6DAa.js:1:739  plain
LEAK  SMTP_PASSWORD
      dist/assets/index-CU1L6DAa.js:1:784  escaped

2 of 2 checked keys found in the build output.
```

That is the output for a Vite build whose config passes `loadEnv(mode, process.cwd(), '')` to `define`.

Use it next to a pattern scanner such as gitleaks or secretlint. Those look for strings shaped like known keys. This one searches for the values you give it, so it finds a database password or an internal token that has no known shape, and it knows nothing about a key that is not in your env files or environment.

## Usage

Requires Node.js 20 or later.

```sh
npm install --save-dev github:lucianbudeanu/env-in-bundle
npx env-in-bundle [options] [dir...]
```

The package is not on npm yet; the line above installs it from this repository.

Without `--env` it reads every `.env` and `.env.*` file in the current directory, except `.example`, `.sample`, `.template`, `.dist` and `.d.ts` files.

Without a directory it searches the ones that exist out of `.next/static`, `dist`, `build`, `out`, `.output/public`, `.svelte-kit/output/client`, `.svelte-kit/output/prerendered`, `.vercel/output/static` and `storybook-static`. A server-rendering build keeps the browser files in `client`, next to a `server` directory: where one of these directories holds exactly those two and no HTML file, only `client` is searched. The report names the directories that were searched.

| Option | Effect |
| --- | --- |
| `--env <file>` | Read this env file in place of the default ones. Repeatable. |
| `--var <NAME>` | Also check the value of this environment variable. Repeatable. |
| `--public-prefix <p>` | Treat keys with this prefix as public. Repeatable. |
| `--allow <NAME>` | Do not check this key. Repeatable. |
| `--only <NAME>` | Check only this key, whatever its prefix. Repeatable. |
| `--min-length <n>` | Shortest value to check. Default 8, minimum 6. |
| `--all` | Also check ordinary values (see below). |
| `--json` | Print the report as JSON. |

Exit codes: `0` nothing found, `1` a value was found, `2` the check could not run. Code `2` covers a missing env file or directory, a directory with no files, an unknown option, a `--var` that is not set, a `--only` key that does not exist, and a run in which every key was skipped. It also covers a key named with `--var` or `--only` that cannot be checked, and a run that found nothing but could not read everything: a `.gz` or `.br` file that fails to decompress, or a linked directory that lies outside the ones searched.

### In CI

Loaders let the environment win over the file, so a key in an env file is also checked with the value the environment holds for it. A committed template is then enough to name the keys:

```yaml
- run: npm ci
- run: npm run build
- run: npx --no-install env-in-bundle --env .env.example dist
  env:
    PAYMENTS_SECRET_KEY: ${{ secrets.PAYMENTS_SECRET_KEY }}
    DATABASE_URL: ${{ secrets.DATABASE_URL }}
```

The step is given your secrets, so run the version in your lockfile: `--no-install` keeps `npx` from downloading another one.

The report lists the keys that were checked with a value from the environment. A key that is empty in the file and not set in the environment is listed under `no value`, and the run goes on with the other keys. When no key has a value, as in a pull request from a fork, which gets no secrets, the run ends with code `2`; skip the step there. Name a secret that has to be checked with `--var NAME` or `--only NAME`: the run then ends with code `2` when it has no value or the value is too short to search for. `--var` also takes a variable that is in no file.

Name the env files or the variables in CI. The default takes every `.env*` file it finds, and in a clean checkout that can be a committed `.env.test` with made-up values.

## What is checked

A key is skipped, and listed in the report with the reason, when:

- its name starts with `NEXT_PUBLIC_`, `VITE_`, `REACT_APP_`, `NUXT_PUBLIC_`, `EXPO_PUBLIC_`, `GATSBY_`, `VUE_APP_`, `STORYBOOK_` or a prefix given with `--public-prefix` (Astro and SvelteKit projects need `--public-prefix PUBLIC_`);
- its value is shorter than `--min-length`;
- its value is ordinary: a number of fewer than 12 characters, a word of fewer than 16 letters in one case or capitalized, such as `production`, a loopback address such as `http://localhost:3000`, or a time zone name. Under a key whose name has `pass`, `pwd`, `secret`, `token`, `credential`, `private`, `salt` or `hmac` in it, or has `key`, `keys` or `pw` at its end or as a part of it, as in `API_KEY_LIVE`, a word has to have fewer than 12 letters, the size of a placeholder such as `changeme`. `--all` turns this rule off;
- its value is also the value of a public key, as with `API_URL` and `NEXT_PUBLIC_API_URL`.

A key named with `--only` or `--var` is checked whatever its prefix and its value: the rules about ordinary and public values do not apply to it. `--var` adds to the keys given with `--only`.

A value that is neither secret nor ordinary, such as `eu-central-1`, is checked like any other. Exempt its key with `--allow`.

Every other value is searched for in these forms:

| Form | Example for `p@ss "word"/123` |
| --- | --- |
| plain | `p@ss "word"/123` |
| escaped: a JSON, single-quoted or template string (also with its line breaks kept), JSON inside another string of either quote, `\u0026`-style and `\/` escapes, non-ASCII as `\xHH` or `\uHHHH` | `p@ss \"word\"/123` |
| html-escaped: text and attribute values, with `&#39;`, `&#x27;` or `&apos;` | `p@ss &quot;word&quot;/123` |
| url-encoded: `encodeURIComponent`, the stricter RFC 3986 form, `encodeURI`, form encoding, lower-case hex | `p%40ss%20%22word%22%2F123` |
| base64, standard and URL alphabets, of the value and of its JSON string | `cEBzcyAid29yZCIvMTIz` |

The base64 search covers values of 12 bytes or more. It also finds the value inside a longer encoded string: `user:p@ss "word"/123@host` encodes to `dXNlcjpwQHNzICJ3b3JkIi8xMjNAaG9zdA==`, which contains `wQHNzICJ3b3JkIi8xMj`.

Files ending in `.gz` or `.br` are searched as stored and after decompression. A link to a file is read as the file it points to.

### Reading env files

Loaders disagree on comments, quotes, escapes and `$VAR` expansion, so the tool does not pick one loader. It reads each file the way dotenv reads it and the way Node.js reads it (`util.parseEnv`, which Vite uses). It resolves references the way the dotenv-expand in Vite does, the way the older copy inside Next.js does, and the way a shell does. Each of these runs once with the environment winning over the file and once with the file winning. Every value that comes out for a key is searched for, and so is the value the environment holds for it.

The default files are combined the way a mode loads them, once for each mode that has a file: `.env`, `.env.local`, `.env.<mode>` and `.env.<mode>.local`, the later ones winning, which is the order in Vite, and again with `.env.local` winning over `.env.<mode>`, which is the order in Next.js. Files given with `--env` are read together in the order given, the later ones winning. Each file is also read on its own.

The test suite compares the reader with Node's own parser on 3,000 random files per run. `scripts/compare-loaders.mjs` compares it with the Vite and `@next/env` you have installed; the comment at its top says how to run it.

### Names in the report

A line of a multi-line secret can look like an assignment, and its name is then a piece of the secret: the last line of a base64 block ends in `=`. So a key is printed by its name only when the name is in one case, as `DATABASE_URL` and `database_url` are, and its line does not look like a part of a longer value. Any other key is printed as the place it was read from, such as `.env:14`, or as `a key` when it has no place. A name given with `--var` or `--only` is printed as given.

## Known limitations

- A value that the code assembles at run time, splits, hashes or encrypts is not found. The same goes for a part of a value, such as the password alone out of a database URL, unless that part is a key of its own.
- A JSON secret that is parsed and written out again with other spacing or key order is not found.
- Encodings other than the ones above, hex among them, are not checked.
- A loader that expands `$VAR` in some other way can build a string that is not among the candidates. The values of the keys it is built from are still checked.
- A reference to a variable that is not set where the tool runs resolves to nothing, as it does in a loader. `API_URL=${BASE_URL}/api/v1/users` is then checked as `/api/v1/users`, which a bundle can contain for other reasons. Set the variable, or exempt the key with `--allow`.
- An unquoted value is also searched for as cut at the first `#`, because dotenv reads it that way. For `DOCS_URL=https://example.com/#/start` that is `https://example.com/`.
- A short password made of letters in one case or of digits, such as a 10-letter one, counts as an ordinary value and is skipped. `--all` checks it.
- A secret that is also the value of a public key, as after `VITE_API_KEY=${API_SECRET}`, is listed as `same value as a public variable` and is not reported as a leak. Name it with `--only` or `--var` to check it.
- A value that dotenvx has encrypted is searched for as the encrypted text. Run the tool where the decrypted values are in the environment.
- Next.js writes prerendered HTML and RSC payloads to `.next/server/app` and `.next/server/pages`, next to server code. Those directories are not searched by default. Pass one to look at its pages by hand: the server code there can hold secrets by design, and a hit in it ends the run with code `1` like any other.
- For a server-rendering build that is not laid out as `client` and `server`, pass the directory the browser files are in. A server bundle can hold secret values by design.
- A linked directory is not followed. One that lies inside the searched directories is searched by its own path. One that lies outside is reported, and the run ends with code `2` unless a value was found: pass its target as a directory.
- Decompression stops at 1 GiB per file. A `.gz` or `.br` file that breaks off, goes over that or is no archive at all is searched as far as it decompressed and reported, and the run ends with code `2` unless a value was found. Bytes after the end of a complete `.br` stream are searched as stored only.
- The column in a place is a byte offset in the line.

## Related tools

- [vite-plugin-safe-env](https://github.com/chicong065/vite-plugin-safe-env) does the same value search inside a Vite build and also analyses the module graph.
- [varlock](https://varlock.dev) manages env files with a schema and includes leak detection for the frameworks it integrates with.

## Issues

When you report a problem, replace any real value with a made-up one of the same shape.

## License

MIT
