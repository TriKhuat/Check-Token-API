import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { DICT, LANGUAGES } from '../studio/i18n.js';
import { compileThemeCss } from '../src/themes/compiler.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RUNTIME_SRC = fs.readFileSync(path.resolve(__dirname, '../src/runtime/in-app-runtime.js'), 'utf8');

test('runtime exposes Token Monitor constants, functions and i18n keys in all 6 languages', () => {
  for (const symbol of [
    'TOKEN_MONITOR_POPOVER_ID',
    'renderTokenMonitorPopover',
    'fetchTokenMonitor',
    'tokenMonitorPollTimer',
  ]) {
    assert.ok(RUNTIME_SRC.includes(symbol), `Missing ${symbol} in src/runtime/in-app-runtime.js`);
  }

  const i18nMatch = RUNTIME_SRC.match(/const I18N = (\{[\s\S]*?\n  \});/);
  assert.ok(i18nMatch, 'Expected const I18N = {...}; in src/runtime/in-app-runtime.js');
  const runtimeI18n = vm.runInNewContext(`(${i18nMatch[1]})`);

  const requiredKeys = ['tokenMonitor', 'tokenMonitorUsed', 'tokenMonitorRefresh', 'tokenMonitorNoKeys'];
  for (const lang of LANGUAGES) {
    const block = runtimeI18n[lang.code];
    assert.ok(block, `Missing runtime I18N.${lang.code}`);
    for (const key of requiredKeys) {
      assert.equal(typeof block[key], 'string', `Expected string at runtime I18N.${lang.code}.${key}`);
      assert.ok(block[key].trim().length > 0, `Empty string at runtime I18N.${lang.code}.${key}`);
    }
  }
});

test('studio DICT has identical non-empty tokenMonitor value across all 6 languages', () => {
  const values = LANGUAGES.map((lang) => {
    const value = DICT[lang.code]?.theme?.tokenMonitor;
    assert.equal(typeof value, 'string', `Expected string at DICT.${lang.code}.theme.tokenMonitor`);
    assert.ok(value.trim().length > 0, `Empty string at DICT.${lang.code}.theme.tokenMonitor`);
    return value;
  });
  for (const value of values) {
    assert.equal(value, values[0]);
  }
});

test('compileThemeCss gates Token Monitor CSS behind composer.tokenMonitor and keeps a single :has(', () => {
  const off = compileThemeCss({});
  assert.equal(off.includes('.ag-atelier-tm-'), false);
  assert.equal(off.includes('#ag-atelier-token-monitor-popover'), false);
  assert.ok(Buffer.byteLength(off, 'utf8') < 64000, 'Default CSS should stay under 64000 bytes');
  assert.equal((off.match(/:has\(/g) || []).length, 1);

  const on = compileThemeCss({ composer: { tokenMonitor: true } });
  assert.ok(on.includes('.ag-atelier-tm-pill-btn'), 'Expected .ag-atelier-tm-pill-btn when tokenMonitor enabled');
  assert.ok(on.includes('#ag-atelier-token-monitor-popover'), 'Expected #ag-atelier-token-monitor-popover when tokenMonitor enabled');
  assert.equal((on.match(/:has\(/g) || []).length, 1);
});
