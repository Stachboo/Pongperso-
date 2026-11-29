const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { BlobNotFoundError, BlobStoreSuspendedError } = require('@vercel/blob');

function loadCatalog({ head, fetch, env = {} }) {
  const seed = [{ id: 1, name: 'Seed', voicings: [] }];
  let cacheOptions;

  function loadModule(relative) {
    const filename = path.join(__dirname, '..', relative);
    const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
    } }).outputText;
    const module = { exports: {} };
    const context = {
      module, exports: module.exports, console, fetch, process: { env },
      require(name) {
        if (name === '@/lib/catalogue-blob') return loadModule('lib/catalogue-blob.ts');
        if (name === '@vercel/blob') return { head, BlobNotFoundError };
        if (name === 'next/cache') return { unstable_cache: (fn, _keys, options) => { cacheOptions = options; return fn; } };
        if (name === '@/data/riddims.json') return { default: seed };
        return require(name);
      },
    };
    vm.runInNewContext(code, context, { filename });
    return module.exports;
  }

  const catalog = loadModule('lib/data.ts').getAllRiddims;
  return { catalog, seed, cacheOptions };
}

const entry = { pathname: 'riddims.json', url: 'https://example.test/riddims.json', uploadedAt: new Date(), etag: '"fresh"' };
const runtime = { BLOB_READ_WRITE_TOKEN: 'test-only' };

test('only the absence of the exact catalogue pathname returns the seed', async () => {
  const head = test.mock.fn(async () => { throw new BlobNotFoundError(); });
  const result = loadCatalog({ head, env: runtime });
  assert.equal(await result.catalog(), result.seed);
  assert.deepEqual(head.mock.calls.map(call => Array.from(call.arguments)), [['riddims.json']]);
});

test('local build without a token can use the seed without contacting Blob', async () => {
  let called = false;
  const result = loadCatalog({ head: async () => { called = true; throw Error('unexpected'); }, env: { NEXT_PHASE: 'phase-production-build' } });
  assert.equal(await result.catalog(), result.seed);
  assert.equal(called, false);
});

test('a configured build surfaces Blob failures rather than caching seed', async () => {
  const result = loadCatalog({ head: async () => { throw Error('Blob unavailable'); }, env: { ...runtime, NEXT_PHASE: 'phase-production-build' } });
  await assert.rejects(result.catalog(), /Blob unavailable/);
});

test('a local build configured with OIDC and store ID does not hide Blob failures', async () => {
  const result = loadCatalog({ head: async () => { throw Error('OIDC Blob unavailable'); }, env: {
    NEXT_PHASE: 'phase-production-build', VERCEL_OIDC_TOKEN: 'test-only', BLOB_STORE_ID: 'store-test',
  } });
  await assert.rejects(result.catalog(), /OIDC Blob unavailable/);
});

test('a Vercel build without Blob credentials does not pretend the seed is live data', async () => {
  const result = loadCatalog({ head: async () => { throw Error('Missing Blob credentials'); }, env: { VERCEL: '1', NEXT_PHASE: 'phase-production-build' } });
  await assert.rejects(result.catalog(), /Missing Blob credentials/);
});

test('runtime network errors are not returned as the seed catalog', async () => {
  const result = loadCatalog({ head: async () => { throw Error('Blob unavailable'); }, env: runtime });
  await assert.rejects(result.catalog(), /Blob unavailable/);
});

test('a suspended store cannot replace the public catalogue with seed data', async () => {
  const error = new BlobStoreSuspendedError();
  const head = test.mock.fn(async () => { throw error; });
  const fetch = test.mock.fn();
  const result = loadCatalog({ head, fetch, env: runtime });
  await assert.rejects(result.catalog(), thrown => thrown === error);
  assert.deepEqual(head.mock.calls.map(call => Array.from(call.arguments)), [['riddims.json']]);
  assert.equal(fetch.mock.callCount(), 0);
});

test('HTTP errors cannot be cached as a successful catalog', async () => {
  const result = loadCatalog({ head: async () => entry, fetch: async () => ({ ok: false, status: 503 }), env: runtime });
  await assert.rejects(result.catalog());
});

test('a missing or stale CDN ETag cannot be cached as current data', async () => {
  for (const etag of [null, '"stale"', 'W/"stale"']) {
    const result = loadCatalog({ head: async () => entry, fetch: async () => ({ ok: true, headers: { get: () => etag }, json: async () => [{ id: 1 }] }), env: runtime });
    await assert.rejects(result.catalog());
  }
});

test('a compressed CDN response with the same weak ETag is current', async () => {
  const fresh = [{ id: 2, name: 'Fresh', voicings: [] }];
  const result = loadCatalog({ head: async () => entry, fetch: async () => ({
    ok: true, headers: { get: () => `W/${entry.etag}` }, json: async () => fresh,
  }), env: runtime });
  assert.equal(await result.catalog(), fresh);
});

test('missing authoritative ETag and unexpected metadata pathname are rejected', async () => {
  for (const blob of [{ ...entry, etag: undefined }, { ...entry, pathname: 'riddims.json.backup' }]) {
    const fetch = test.mock.fn();
    const result = loadCatalog({ head: async () => blob, fetch, env: runtime });
    await assert.rejects(result.catalog());
    assert.equal(fetch.mock.callCount(), 0);
  }
});

test('non-array Blob content is not accepted as a catalog', async () => {
  const result = loadCatalog({ head: async () => entry, fetch: async () => ({
    ok: true, headers: { get: () => entry.etag }, json: async () => ({ error: 'bad data' }),
  }), env: runtime });
  await assert.rejects(result.catalog());
});

test('a fresh catalogue revalidates after fifteen minutes and retains its invalidation tag', async () => {
  const fresh = [{ id: 2, name: 'Fresh', voicings: [] }];
  const result = loadCatalog({ head: async () => entry, fetch: async () => ({ ok: true, headers: { get: () => entry.etag }, json: async () => fresh }), env: runtime });
  assert.equal(await result.catalog(), fresh);
  assert.equal(result.cacheOptions.revalidate, 900);
  assert.deepEqual(Array.from(result.cacheOptions.tags), ['riddims']);
});
