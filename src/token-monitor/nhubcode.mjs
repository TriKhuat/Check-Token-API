import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BASE_URL = 'https://api.nhubcode.io.vn/check';
export const DEFAULT_CACHE_TTL_MS = 20_000;
export const REFRESH_COOLDOWN_MS = 3_000;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const KEY_REGEX = /^(?:sk-[A-Za-z0-9_-]{12,}|nhubcode-[A-Za-z0-9_-]{12,})$/;

export function isUnresolvedPlaceholder(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return Boolean(trimmed && /^\$\{[^}]+\}$/.test(trimmed));
}

export function splitKeyList(input) {
  const chunks = Array.isArray(input) ? input : typeof input === 'string' ? [input] : [];
  const out = [];
  const seen = new Set();
  for (const chunk of chunks) {
    if (typeof chunk !== 'string') continue;
    for (const part of chunk.split(/[\s,;]+/)) {
      const key = part.trim();
      if (!key || isUnresolvedPlaceholder(key) || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

export function maskKey(key) {
  const k = typeof key === 'string' ? key.trim() : '';
  if (k.length <= 10) return '***';
  return `${k.slice(0, 6)}...${k.slice(-4)}`;
}

export function isValidKeyFormat(key) {
  return typeof key === 'string' && KEY_REGEX.test(key.trim());
}

export function hashKey(key) {
  return crypto.createHash('sha256').update(String(key || '').trim()).digest('hex');
}

export function resolveConfigCandidates({ env = process.env, homeDir = os.homedir() } = {}) {
  const candidates = [];
  const add = (p) => {
    if (!p || isUnresolvedPlaceholder(p)) return;
    const resolved = path.resolve(p);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  const explicit = typeof env?.NHUBCODE_CONFIG === 'string' ? env.NHUBCODE_CONFIG.trim() : '';
  if (explicit && !isUnresolvedPlaceholder(explicit)) add(explicit);

  const pluginData = typeof env?.PLUGIN_DATA === 'string' ? env.PLUGIN_DATA.trim() : '';
  if (pluginData && !isUnresolvedPlaceholder(pluginData)) add(path.join(pluginData, 'config.json'));

  if (homeDir) {
    add(path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'nhubcode-token', 'config.json'));
    add(path.join(homeDir, '.nhubcode-token.json'));
  }
  return candidates;
}

function readKeysFromConfigFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const rawKeys = [];
    if (Array.isArray(parsed.keys)) {
      for (const item of parsed.keys) {
        if (typeof item === 'string' && item.trim()) rawKeys.push(item);
      }
    }
    if (typeof parsed.apiKey === 'string' && parsed.apiKey.trim()) rawKeys.push(parsed.apiKey);
    return splitKeyList(rawKeys);
  } catch {
    return [];
  }
}

export function resolveNhubcodeKeys({ env = process.env, homeDir = os.homedir() } = {}) {
  const envRaw = typeof env?.NHUBCODE_API_KEY === 'string' ? env.NHUBCODE_API_KEY.trim() : '';
  const envKeys = envRaw && !isUnresolvedPlaceholder(envRaw) ? splitKeyList(envRaw) : [];
  if (envKeys.length > 0) return { keys: envKeys, source: 'env' };

  for (const candidate of resolveConfigCandidates({ env, homeDir })) {
    const keys = readKeysFromConfigFile(candidate);
    if (keys.length > 0) return { keys, source: candidate };
  }
  return { keys: [], source: '' };
}

function clampPct(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function levelFor(enabled, limit, remaining, remainingRatio) {
  if (!enabled || limit <= 0) return 'none';
  if (remaining <= 0) return 'empty';
  if (remainingRatio < 0.2) return 'danger';
  if (remainingRatio <= 0.5) return 'warn';
  return 'ok';
}

export function normalizeKeyResult(rawKey, result) {
  const fallbackMasked = maskKey(rawKey);
  if (!result || result.ok !== true) {
    const msg =
      typeof result?.error === 'string'
        ? result.error
        : result?.error?.message || 'Nhubcode request failed';
    return {
      ok: false,
      name: '',
      keyMasked: result?.keyMasked || fallbackMasked,
      status: '',
      enabled: false,
      used: 0,
      limit: 0,
      remaining: 0,
      pct: 0,
      remainingPct: 0,
      level: 'error',
      error: msg,
      fetchedAt: 0,
      cached: false,
      stale: false,
    };
  }

  const d = result.data && typeof result.data === 'object' ? result.data : {};
  const q = d.quota && typeof d.quota === 'object' ? d.quota : null;
  const enabled = Boolean(q && q.enabled === true);
  const limit = enabled ? Math.max(0, Number(q.limit) || 0) : 0;
  const used = enabled ? Math.max(0, Number(q.used) || 0) : 0;
  const remainingRaw = enabled
    ? q.remaining !== undefined && q.remaining !== null
      ? Number(q.remaining)
      : limit - used
    : 0;
  const remaining = Math.max(0, Number.isFinite(remainingRaw) ? remainingRaw : 0);
  const pct = enabled && limit > 0 ? clampPct((used / limit) * 100) : 0;
  const remainingPct = enabled && limit > 0 ? clampPct((remaining / limit) * 100) : 0;
  const remainingRatio = enabled && limit > 0 ? remaining / limit : 0;
  const level = levelFor(enabled, limit, remaining, remainingRatio);

  return {
    ok: true,
    name: String(d.name || '').trim(),
    keyMasked: String(d.keyMasked || result.keyMasked || fallbackMasked),
    status: typeof d.status === 'string' ? d.status : '',
    enabled,
    used,
    limit,
    remaining,
    pct,
    remainingPct,
    level,
    error: null,
    fetchedAt: Number(result.fetchedAt) || 0,
    cached: Boolean(result.cached),
    stale: false,
  };
}

export function computeTotals(keys) {
  let used = 0;
  let limit = 0;
  let remaining = 0;
  for (const k of Array.isArray(keys) ? keys : []) {
    if (!k || !k.ok || !k.enabled || !(k.limit > 0)) continue;
    used += Math.max(0, Number(k.used) || 0);
    limit += Math.max(0, Number(k.limit) || 0);
    remaining += Math.max(0, Number(k.remaining) || 0);
  }
  const pct = limit > 0 ? clampPct((used / limit) * 100) : 0;
  const remainingPct = limit > 0 ? clampPct((remaining / limit) * 100) : 0;
  const remainingRatio = limit > 0 ? remaining / limit : 0;
  const level = levelFor(limit > 0, limit, remaining, remainingRatio);
  return { used, limit, remaining, pct, remainingPct, level };
}

function resolveBaseUrl(override, env) {
  const envRaw = typeof env?.NHUBCODE_BASE_URL === 'string' ? env.NHUBCODE_BASE_URL.trim() : '';
  const envUrl = envRaw && !isUnresolvedPlaceholder(envRaw) ? envRaw : '';
  const raw = (typeof override === 'string' && override.trim()) || envUrl || DEFAULT_BASE_URL;
  return raw.replace(/\/+$/, '');
}

async function postCheck(baseUrl, apiKey, { fetchImpl, timeoutMs }) {
  const url = `${baseUrl}/api`;
  let res;
  try {
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ apiKey }),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new Error('Nhubcode request timed out');
    }
    throw new Error(err?.message || 'Nhubcode network error');
  }

  const text = await res.text();
  let parsed;
  let jsonOk = false;
  try {
    parsed = text ? JSON.parse(text) : undefined;
    jsonOk = true;
  } catch {
    jsonOk = false;
  }

  if (!res.ok) {
    const serverMessage =
      jsonOk && parsed && typeof parsed === 'object' && typeof parsed.error === 'string'
        ? parsed.error
        : '';
    throw new Error(serverMessage || `HTTP ${res.status}`);
  }
  if (!jsonOk || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JSON response from Nhubcode');
  }
  if (typeof parsed.error === 'string' && parsed.error && !parsed.quota && !parsed.name) {
    throw new Error(parsed.error);
  }
  if (
    parsed.quota !== undefined &&
    parsed.quota !== null &&
    (typeof parsed.quota !== 'object' || Array.isArray(parsed.quota))
  ) {
    throw new Error('Invalid quota payload from Nhubcode');
  }
  return parsed;
}

export function createTokenMonitorService(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const cacheTtlMs = Number.isFinite(Number(options.cacheTtlMs))
    ? Math.max(0, Number(options.cacheTtlMs))
    : DEFAULT_CACHE_TTL_MS;
  const cooldownMs = Number.isFinite(Number(options.cooldownMs))
    ? Math.max(0, Number(options.cooldownMs))
    : REFRESH_COOLDOWN_MS;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs))
    ? Math.max(1, Number(options.timeoutMs))
    : DEFAULT_TIMEOUT_MS;
  const baseUrl = resolveBaseUrl(options.baseUrl, env);

  const cache = new Map(); // cacheKey -> { normalized, fetchedAt, expiresAt }
  const inFlight = new Map(); // cacheKey -> Promise<result>
  let lastRefreshAt = 0;

  function cacheKeyFor(rawKey) {
    return `${baseUrl}|${hashKey(rawKey)}`;
  }

  async function fetchKey(rawKey) {
    const cacheKey = cacheKeyFor(rawKey);
    if (inFlight.has(cacheKey)) return inFlight.get(cacheKey);

    const p = (async () => {
      const keyMasked = maskKey(rawKey);
      if (!isValidKeyFormat(rawKey)) {
        return { ok: false, keyMasked, error: { message: 'Invalid API key format' } };
      }
      try {
        const data = await postCheck(baseUrl, rawKey, { fetchImpl, timeoutMs });
        return { ok: true, keyMasked, cached: false, fetchedAt: now(), data };
      } catch (err) {
        const rawMessage = err?.message || 'Nhubcode request failed';
        const safeMessage = rawKey ? String(rawMessage).split(rawKey).join(keyMasked) : String(rawMessage);
        return { ok: false, keyMasked, error: { message: safeMessage } };
      }
    })();

    inFlight.set(cacheKey, p);
    try {
      return await p;
    } finally {
      inFlight.delete(cacheKey);
    }
  }

  async function getSnapshot({ refresh = false } = {}) {
    const nowMs = now();
    const { keys: rawKeys, source } = resolveNhubcodeKeys({ env, homeDir });
    if (rawKeys.length === 0) {
      return {
        ok: true,
        hasKeys: false,
        source: '',
        keys: [],
        totals: computeTotals([]),
        updatedAt: null,
        cached: false,
        stale: false,
        error: null,
        cooldownMs,
        cooldownRemainingMs: 0,
      };
    }

    const refreshCooldownRemaining =
      lastRefreshAt > 0 ? Math.max(0, cooldownMs - (nowMs - lastRefreshAt)) : 0;
    const refreshBlocked = Boolean(refresh) && refreshCooldownRemaining > 0;
    const canRefresh = Boolean(refresh) && !refreshBlocked;
    if (canRefresh) lastRefreshAt = nowMs;

    const normalizedKeys = await Promise.all(
      rawKeys.map(async (rawKey) => {
        const cacheKey = cacheKeyFor(rawKey);
        const cachedEntry = cache.get(cacheKey);
        if (cachedEntry && (refreshBlocked || (!canRefresh && cachedEntry.expiresAt > nowMs))) {
          return {
            ...cachedEntry.normalized,
            cached: true,
            stale: refreshBlocked && cachedEntry.expiresAt <= nowMs ? true : cachedEntry.normalized.stale,
          };
        }

        const result = await fetchKey(rawKey);
        if (result.ok) {
          const normalized = normalizeKeyResult(rawKey, result);
          const fetchedAt = normalized.fetchedAt || now();
          cache.set(cacheKey, {
            normalized: { ...normalized, cached: false },
            fetchedAt,
            expiresAt: now() + cacheTtlMs,
          });
          return { ...normalized, cached: false };
        }

        if (cachedEntry) {
          return {
            ...cachedEntry.normalized,
            cached: true,
            stale: true,
            error: result.error?.message || 'Nhubcode request failed',
          };
        }
        return normalizeKeyResult(rawKey, result);
      })
    );

    const totals = computeTotals(normalizedKeys);
    const anyOk = normalizedKeys.some((k) => k.ok);
    const firstErrorKey = normalizedKeys.find((k) => !k.ok || k.stale);
    const anyError = Boolean(firstErrorKey);
    const allCached = normalizedKeys.every((k) => k.cached);
    const updatedAt =
      normalizedKeys.reduce((max, k) => Math.max(max, Number(k.fetchedAt) || 0), 0) || null;
    const cooldownRemainingMs = canRefresh
      ? cooldownMs
      : Math.max(0, lastRefreshAt > 0 ? cooldownMs - (now() - lastRefreshAt) : 0);

    return {
      ok: anyOk,
      hasKeys: true,
      source,
      keys: normalizedKeys,
      totals,
      updatedAt,
      cached: allCached,
      stale: anyError,
      error: anyError ? firstErrorKey.error || 'Some keys failed' : null,
      cooldownMs,
      cooldownRemainingMs,
    };
  }

  function clearCache() {
    cache.clear();
    inFlight.clear();
    lastRefreshAt = 0;
  }

  return { getSnapshot, clearCache };
}
