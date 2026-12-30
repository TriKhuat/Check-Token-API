import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigStore } from '../src/config/store.mjs';
import { AtelierServer } from '../src/server/http-server.mjs';
import {
  DEFAULT_BASE_URL,
  DEFAULT_CACHE_TTL_MS,
  REFRESH_COOLDOWN_MS,
  computeTotals,
  createTokenMonitorService,
  hashKey,
  isUnresolvedPlaceholder,
  isValidKeyFormat,
  maskKey,
  normalizeKeyResult,
  resolveConfigCandidates,
  resolveNhubcodeKeys,
  splitKeyList,
} from '../src/token-monitor/nhubcode.mjs';
import { WallpaperVault } from '../src/wallpaper/vault.mjs';

const KEY_A = 'sk-aaaaaaaaaaaaaaaa1111';
const KEY_B = 'sk-bbbbbbbbbbbbbbbb2222';
const KEY_C = 'sk-cccccccccccccccc3333';
const KEY_D = 'sk-dddddddddddddddd4444';

function mockResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

function makeQuotaPayload({ name, keyMasked, enabled = true, limit = 1000, used = 200, status = 'active' }) {
  return {
    name,
    keyMasked,
    status,
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2027-01-01T00:00:00.000Z',
    quota: {
      enabled,
      limit,
      used,
      remaining: Math.max(0, limit - used),
      resetAt: '2026-12-31T00:00:00.000Z',
      costLimit: 99,
      costUsed: 12.5,
      costRemaining: 86.5,
    },
    totals: {
      totalTokens: 12345,
      requests: 42,
      promptTokens: 8000,
      completionTokens: 4345,
      cost: 12.5,
    },
  };
}

test('token monitor helpers split, mask, validate keys and hash deterministically', () => {
  assert.equal(isUnresolvedPlaceholder('${NHUBCODE_API_KEY}'), true);
  assert.equal(isUnresolvedPlaceholder('  ${PLUGIN_DATA}  '), true);
  assert.equal(isUnresolvedPlaceholder('sk-real-key'), false);
  assert.equal(isUnresolvedPlaceholder(''), false);

  assert.deepEqual(
    splitKeyList(`  ${KEY_A}, ${KEY_B};${KEY_C}\n${KEY_A}\t\${IGNORED}  ${KEY_D} `),
    [KEY_A, KEY_B, KEY_C, KEY_D]
  );
  assert.deepEqual(splitKeyList([KEY_A, `${KEY_B} ${KEY_A}`, '${PLACEHOLDER}']), [KEY_A, KEY_B]);
  assert.deepEqual(splitKeyList(null), []);

  assert.equal(maskKey(KEY_A), 'sk-aaa...1111');
  assert.equal(maskKey('short'), '***');
  assert.equal(maskKey(''), '***');

  assert.equal(isValidKeyFormat(KEY_A), true);
  assert.equal(isValidKeyFormat('nhubcode-1234567890abcdef'), true);
  assert.equal(isValidKeyFormat('bad-key'), false);
  assert.equal(isValidKeyFormat('sk-short'), false);

  assert.equal(hashKey(KEY_A), hashKey(` ${KEY_A} `));
  assert.notEqual(hashKey(KEY_A), hashKey(KEY_B));
  assert.equal(hashKey(KEY_A).length, 64);
});

test('resolveNhubcodeKeys follows env -> NHUBCODE_CONFIG -> PLUGIN_DATA -> plugin_data -> home precedence', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-tm-resolve-'));
  try {
    const homeDir = path.join(tempDir, 'home');
    const explicitConfig = path.join(tempDir, 'explicit.json');
    const pluginDataDir = path.join(tempDir, 'plugin-data');
    const pluginDataConfig = path.join(pluginDataDir, 'config.json');
    const pluginDataFile = path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'nhubcode-token', 'config.json');
    const homeConfig = path.join(homeDir, '.nhubcode-token.json');

    fs.mkdirSync(path.dirname(pluginDataFile), { recursive: true });
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.writeFileSync(explicitConfig, JSON.stringify({ keys: [KEY_A] }));
    fs.writeFileSync(pluginDataConfig, JSON.stringify({ apiKey: KEY_B }));
    fs.writeFileSync(pluginDataFile, JSON.stringify({ keys: [KEY_C] }));
    fs.writeFileSync(homeConfig, JSON.stringify({ apiKey: KEY_D }));

    // Env wins over all config files
    let res = resolveNhubcodeKeys({ env: { NHUBCODE_API_KEY: `${KEY_D},${KEY_C}` }, homeDir });
    assert.equal(res.source, 'env');
    assert.deepEqual(res.keys, [KEY_D, KEY_C]);

    // Placeholder env is ignored -> falls through to plugin_data config
    res = resolveNhubcodeKeys({ env: { NHUBCODE_API_KEY: '${NHUBCODE_API_KEY}' }, homeDir });
    assert.equal(res.source, path.resolve(pluginDataFile));
    assert.deepEqual(res.keys, [KEY_C]);

    // NHUBCODE_CONFIG wins over PLUGIN_DATA/plugin_data/home
    res = resolveNhubcodeKeys({ env: { NHUBCODE_CONFIG: explicitConfig }, homeDir });
    assert.equal(res.source, path.resolve(explicitConfig));
    assert.deepEqual(res.keys, [KEY_A]);

    // PLUGIN_DATA/config.json next
    res = resolveNhubcodeKeys({ env: { PLUGIN_DATA: pluginDataDir }, homeDir });
    assert.equal(res.source, path.resolve(pluginDataConfig));
    assert.deepEqual(res.keys, [KEY_B]);

    // ~/.gemini/antigravity/plugin_data/nhubcode-token/config.json next
    res = resolveNhubcodeKeys({ env: {}, homeDir });
    assert.equal(res.source, path.resolve(pluginDataFile));
    assert.deepEqual(res.keys, [KEY_C]);

    // Fallback to ~/.nhubcode-token.json when plugin_data config is absent
    fs.rmSync(pluginDataFile);
    res = resolveNhubcodeKeys({ env: {}, homeDir });
    assert.equal(res.source, path.resolve(homeConfig));
    assert.deepEqual(res.keys, [KEY_D]);

    // No files -> empty
    fs.rmSync(homeConfig);
    res = resolveNhubcodeKeys({ env: {}, homeDir });
    assert.deepEqual(res, { keys: [], source: '' });

    // Placeholder candidate paths are skipped
    const emptyHome = path.join(tempDir, 'empty-home');
    const candidates = resolveConfigCandidates({
      env: { NHUBCODE_CONFIG: '${IGNORED}', PLUGIN_DATA: '${IGNORED}' },
      homeDir: emptyHome,
    });
    assert.equal(candidates.some((p) => p.includes('${')), false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('normalizeKeyResult and computeTotals classify levels and strip cost fields', () => {
  const ok = normalizeKeyResult(
    KEY_A,
    {
      ok: true,
      fetchedAt: 1000,
      data: makeQuotaPayload({ name: 'Main', keyMasked: 'sk-aaa...1111', limit: 1000, used: 490 }),
    }
  );
  assert.equal(ok.level, 'ok');
  assert.equal(ok.pct, 49);
  assert.equal(ok.remainingPct, 51);
  assert.equal('costUsed' in ok, false);
  assert.equal('costLimit' in ok, false);
  assert.equal('costRemaining' in ok, false);

  const warn50 = normalizeKeyResult(
    KEY_A,
    { ok: true, fetchedAt: 1000, data: makeQuotaPayload({ name: 'Warn50', limit: 1000, used: 500 }) }
  );
  assert.equal(warn50.level, 'warn');

  const warn20 = normalizeKeyResult(
    KEY_A,
    { ok: true, fetchedAt: 1000, data: makeQuotaPayload({ name: 'Warn20', limit: 1000, used: 800 }) }
  );
  assert.equal(warn20.level, 'warn');

  const danger = normalizeKeyResult(
    KEY_A,
    { ok: true, fetchedAt: 1000, data: makeQuotaPayload({ name: 'Danger', limit: 1000, used: 801 }) }
  );
  assert.equal(danger.level, 'danger');

  const empty = normalizeKeyResult(
    KEY_A,
    { ok: true, fetchedAt: 1000, data: makeQuotaPayload({ name: 'Empty', limit: 1000, used: 1000 }) }
  );
  assert.equal(empty.level, 'empty');
  assert.equal(empty.remaining, 0);

  const disabled = normalizeKeyResult(
    KEY_A,
    { ok: true, fetchedAt: 1000, data: makeQuotaPayload({ name: 'Off', enabled: false, limit: 1000, used: 100 }) }
  );
  assert.equal(disabled.level, 'none');
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.used, 0);
  assert.equal(disabled.limit, 0);

  const zeroLimit = normalizeKeyResult(
    KEY_A,
    { ok: true, fetchedAt: 1000, data: makeQuotaPayload({ name: 'Zero', enabled: true, limit: 0, used: 0 }) }
  );
  assert.equal(zeroLimit.level, 'none');

  const failed = normalizeKeyResult(KEY_A, { ok: false, error: { message: 'boom' } });
  assert.equal(failed.level, 'error');
  assert.equal(failed.error, 'boom');
  assert.equal(failed.keyMasked, 'sk-aaa...1111');

  const totals = computeTotals([ok, warn50, danger, disabled, failed]);
  assert.equal(totals.used, 490 + 500 + 801);
  assert.equal(totals.limit, 3000);
  assert.equal(totals.remaining, 510 + 500 + 199);
  assert.equal(totals.pct, Math.round((1791 / 3000) * 100));
  assert.equal(totals.level, 'warn');
});

test('createTokenMonitorService caches for 20s, enforces 3s refresh cooldown, supports stale fallback, and never leaks raw keys or cost', async () => {
  let nowMs = 1_700_000_000_000;
  const calls = [];
  const responses = new Map([
    [KEY_A, () => mockResponse(200, makeQuotaPayload({ name: 'Key A', keyMasked: 'sk-aaa...1111', limit: 1000, used: 200 }))],
    [KEY_B, () => mockResponse(200, makeQuotaPayload({ name: 'Key B', keyMasked: 'sk-bbb...2222', limit: 2000, used: 1800 }))],
    [KEY_C, () => mockResponse(200, makeQuotaPayload({ name: 'Key C', keyMasked: 'sk-ccc...3333', limit: 500, used: 500 }))],
    [KEY_D, () => mockResponse(200, makeQuotaPayload({ name: 'Key D', keyMasked: 'sk-ddd...4444', limit: 1000, used: 700 }))],
  ]);
  let failKeys = new Set();

  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, apiKey: body.apiKey, method: init.method });
    if (failKeys.has(body.apiKey)) {
      throw new Error(`upstream rejected ${body.apiKey}`);
    }
    return responses.get(body.apiKey)();
  };

  const service = createTokenMonitorService({
    fetchImpl,
    env: { NHUBCODE_API_KEY: [KEY_A, KEY_B, KEY_C, KEY_D].join(',') },
    homeDir: os.tmpdir(),
    now: () => nowMs,
  });

  // First snapshot fetches all 4 keys
  const snap1 = await service.getSnapshot();
  assert.equal(calls.length, 4);
  assert.equal(calls[0].url, `${DEFAULT_BASE_URL}/api`);
  assert.equal(calls[0].method, 'POST');
  assert.equal(snap1.ok, true);
  assert.equal(snap1.hasKeys, true);
  assert.equal(snap1.cached, false);
  assert.equal(snap1.stale, false);
  assert.equal(snap1.keys.length, 4);
  assert.equal(snap1.keys[0].level, 'ok');
  assert.equal(snap1.keys[1].level, 'danger');
  assert.equal(snap1.keys[2].level, 'empty');
  assert.equal(snap1.keys[3].level, 'warn');
  assert.equal(snap1.totals.used, 3200);
  assert.equal(snap1.totals.limit, 4500);
  assert.equal(snap1.totals.remaining, 1300);
  assert.equal(snap1.updatedAt, nowMs);
  assert.equal(snap1.cooldownRemainingMs, 0);

  const rawJson = JSON.stringify(snap1);
  for (const rawKey of [KEY_A, KEY_B, KEY_C, KEY_D]) {
    assert.equal(rawJson.includes(rawKey), false, 'Snapshot must never include raw API keys');
  }
  assert.equal(rawJson.includes('costUsed'), false);
  assert.equal(rawJson.includes('costLimit'), false);
  assert.equal(rawJson.includes('costRemaining'), false);
  assert.equal(rawJson.includes('"cost"'), false);

  // Second call within 20s uses cache
  nowMs += DEFAULT_CACHE_TTL_MS - 1;
  const snap2 = await service.getSnapshot();
  assert.equal(calls.length, 4);
  assert.equal(snap2.cached, true);
  assert.equal(snap2.stale, false);
  assert.equal(snap2.totals.used, 3200);

  // After 20s TTL expires -> refetches
  nowMs += 1;
  const snap3 = await service.getSnapshot();
  assert.equal(calls.length, 8);
  assert.equal(snap3.cached, false);

  // Manual refresh triggers immediate fetch and starts 3s cooldown
  nowMs += 1000;
  const snapRefresh = await service.getSnapshot({ refresh: true });
  assert.equal(calls.length, 12);
  assert.equal(snapRefresh.cached, false);
  assert.equal(snapRefresh.cooldownRemainingMs, REFRESH_COOLDOWN_MS);

  // Immediate second refresh is blocked by cooldown (no new fetch)
  nowMs += 1000;
  const snapBlocked = await service.getSnapshot({ refresh: true });
  assert.equal(calls.length, 12);
  assert.equal(snapBlocked.cached, true);
  assert.equal(snapBlocked.cooldownRemainingMs, REFRESH_COOLDOWN_MS - 1000);

  // After cooldown passes (3s total), refresh works again
  nowMs += 2000;
  const snapAfterCooldown = await service.getSnapshot({ refresh: true });
  assert.equal(calls.length, 16);
  assert.equal(snapAfterCooldown.cached, false);
  assert.equal(snapAfterCooldown.cooldownRemainingMs, REFRESH_COOLDOWN_MS);

  // Stale fallback: expire cache, make KEY_A fail with raw key in error message
  nowMs += DEFAULT_CACHE_TTL_MS + 1;
  failKeys = new Set([KEY_A]);
  const snapStale = await service.getSnapshot();
  assert.equal(snapStale.ok, true);
  assert.equal(snapStale.stale, true);
  assert.equal(snapStale.cached, false);
  assert.equal(snapStale.keys[0].ok, true);
  assert.equal(snapStale.keys[0].stale, true);
  assert.equal(snapStale.keys[0].cached, true);
  assert.equal(snapStale.keys[0].used, 200);
  assert.equal(snapStale.keys[0].limit, 1000);
  assert.equal(snapStale.keys[0].level, 'ok');
  assert.equal(snapStale.keys[0].error.includes(KEY_A), false, 'Key error must sanitize raw API key');
  assert.equal(snapStale.keys[0].error.includes('sk-aaa...1111'), true);
  assert.equal(snapStale.error.includes(KEY_A), false, 'Error message must sanitize raw API key');
  assert.equal(snapStale.error.includes('sk-aaa...1111'), true);
  assert.equal(snapStale.totals.used, 3200);
  assert.equal(snapStale.totals.limit, 4500);

  // Invalid key format fails without network call
  const invalidCallsBefore = calls.length;
  const invalidService = createTokenMonitorService({
    fetchImpl,
    env: { NHUBCODE_API_KEY: 'not-a-valid-key' },
    homeDir: os.tmpdir(),
    now: () => nowMs,
  });
  const invalidSnap = await invalidService.getSnapshot();
  assert.equal(calls.length, invalidCallsBefore);
  assert.equal(invalidSnap.ok, false);
  assert.equal(invalidSnap.stale, true);
  assert.equal(invalidSnap.keys.length, 1);
  assert.equal(invalidSnap.keys[0].level, 'error');

  // All keys fail initially -> ok:false, stale:true, error present
  const failService = createTokenMonitorService({
    fetchImpl: async () => mockResponse(500, { error: 'Server down' }),
    env: { NHUBCODE_API_KEY: KEY_A },
    homeDir: os.tmpdir(),
    now: () => nowMs,
  });
  const failSnap = await failService.getSnapshot();
  assert.equal(failSnap.ok, false);
  assert.equal(failSnap.stale, true);
  assert.equal(failSnap.error, 'Server down');
  assert.equal(failSnap.keys[0].level, 'error');

  // No keys -> hasKeys:false, no fetch
  const noKeyService = createTokenMonitorService({
    fetchImpl: async () => {
      throw new Error('should not fetch');
    },
    env: {},
    homeDir: path.join(os.tmpdir(), 'atelier-tm-empty-home-does-not-exist'),
    now: () => nowMs,
  });
  const noKeySnap = await noKeyService.getSnapshot();
  assert.equal(noKeySnap.ok, true);
  assert.equal(noKeySnap.hasKeys, false);
  assert.deepEqual(noKeySnap.keys, []);
  assert.equal(noKeySnap.totals.used, 0);
  assert.equal(noKeySnap.totals.limit, 0);
});

function rawHttpRequest(port, method, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('AtelierServer exposes GET /api/token-monitor with refresh cooldown, origin guard, and composer.tokenMonitor config persistence', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-tm-api-'));
  const dataDir = path.join(tempDir, 'data');
  let server = null;

  try {
    const store = new ConfigStore({ dataDir });
    store.load();
    const vault = new WallpaperVault(store.paths.wallpapersDir);
    vault.load();

    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;
    const mockFetch = async (url, init) => {
      fetchCount++;
      const { apiKey } = JSON.parse(init.body);
      if (apiKey === KEY_A) {
        return mockResponse(200, makeQuotaPayload({ name: 'Primary', keyMasked: 'sk-aaa...1111', limit: 1000, used: 300 }));
      }
      return mockResponse(200, makeQuotaPayload({ name: 'Backup', keyMasked: 'sk-bbb...2222', limit: 500, used: 450 }));
    };

    server = new AtelierServer({
      store,
      vault,
      defaultSteamRoots: [],
      env: { NHUBCODE_API_KEY: `${KEY_A},${KEY_B}` },
      homeDir: tempDir,
      tokenMonitorOptions: {
        fetchImpl: mockFetch,
        now: () => nowMs,
      },
    });
    const { port, url: baseUrl } = await server.listen(0);

    // Initial GET /api/token-monitor
    const res1 = await fetch(`${baseUrl}/api/token-monitor`);
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('vary'), 'Origin');
    const json1 = await res1.json();
    assert.equal(json1.ok, true);
    assert.equal(json1.hasKeys, true);
    assert.equal(json1.keys.length, 2);
    assert.equal(json1.totals.used, 750);
    assert.equal(json1.totals.limit, 1500);
    assert.equal(json1.cooldownRemainingMs, 0);
    assert.equal(fetchCount, 2);

    const rawBody = JSON.stringify(json1);
    assert.equal(rawBody.includes(KEY_A), false);
    assert.equal(rawBody.includes(KEY_B), false);
    assert.equal(rawBody.includes('costUsed'), false);

    // Cached within 20s
    nowMs += 5_000;
    const res2 = await fetch(`${baseUrl}/api/token-monitor`);
    const json2 = await res2.json();
    assert.equal(json2.cached, true);
    assert.equal(fetchCount, 2);

    // ?refresh=1 bypasses cache and sets cooldown
    const res3 = await fetch(`${baseUrl}/api/token-monitor?refresh=1`);
    const json3 = await res3.json();
    assert.equal(json3.cached, false);
    assert.equal(fetchCount, 4);
    assert.equal(json3.cooldownRemainingMs, REFRESH_COOLDOWN_MS);

    // Immediate ?refresh=true blocked by cooldown
    nowMs += 500;
    const res4 = await fetch(`${baseUrl}/api/token-monitor?refresh=true`);
    const json4 = await res4.json();
    assert.equal(json4.cached, true);
    assert.equal(fetchCount, 4);
    assert.equal(json4.cooldownRemainingMs, REFRESH_COOLDOWN_MS - 500);

    // Foreign Origin rejected with 403
    const badOrigin = await rawHttpRequest(port, 'GET', '/api/token-monitor', {
      Host: `127.0.0.1:${port}`,
      Origin: 'https://evil.example.com',
    });
    assert.equal(badOrigin.status, 403);

    // PUT /api/config persists composer.tokenMonitor
    const putRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ composer: { tokenMonitor: true } }),
    });
    assert.equal(putRes.status, 200);
    const putJson = await putRes.json();
    assert.equal(putJson.config.composer.tokenMonitor, true);

    const getCfg = await (await fetch(`${baseUrl}/api/config`)).json();
    assert.equal(getCfg.config.composer.tokenMonitor, true);
  } finally {
    if (server) await server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
