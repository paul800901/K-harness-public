import test from 'node:test';
import assert from 'node:assert/strict';
import {readQuotaStatus} from '../src/quota-status.mjs';
import {claudeQuota} from '../src/claude-host.mjs';
import {codexQuota} from '../src/usage.mjs';

const enabled = () => true;
const current = () => ({status: 'ready', checkedAt: new Date().toISOString()});
const period = remainingPercent => ({
  key: 'five_hour',
  remainingPercent,
  resetsAt: Math.floor(Date.now() / 1000) + 3600
});

test('Claude status includes model windows and never projects a room rejection', async () => {
  const read = async windows =>
    (
      await readQuotaStatus({provider: 'claude'}, enabled, async () => ({
        ...current(),
        rateLimitStatus: 'rejected',
        windows
      }))
    ).providers.claude;
  const opus = {...period(30), key: 'seven_day_opus'};
  const only = await read([opus]);
  assert.equal(only.status, 'available');
  assert.deepEqual(only.windows, []);
  assert.equal(only.modelLimits[0].remainingPercent, 30);
  assert.equal('lastRateLimitStatus' in only, false);
  const mixed = await read([period(100), {...opus, resetsAt: 1}]);
  assert.equal(mixed.status, 'partial');
  assert.equal(mixed.modelLimits[0].remainingPercent, null);
});

test('quota status selects one source, separates shared and model limits, and checks the route', async () => {
  const calls = [];
  const result = await readQuotaStatus({model: 'claude-opus-5-6', refresh: true}, enabled, async (...args) => {
    calls.push(args);
    return claudeQuota({
      rate_limits_available: true,
      rate_limits: {
        five_hour: {utilization: 55},
        seven_day: {utilization: 53},
        seven_day_opus: {utilization: 100},
        seven_day_sonnet: {utilization: 16},
        model_scoped: [{display_name: 'Fable', utilization: 25}]
      }
    });
  });
  assert.deepEqual(calls, [['claude', true, 'claude-opus-5-6']]);
  assert.deepEqual(
    result.providers.claude.windows.map(w => w.remainingPercent),
    [45, 47]
  );
  assert.deepEqual(
    result.providers.claude.modelLimits.map(w => [w.label, w.remainingPercent]),
    [
      ['Opus 每週', 0],
      ['Fable', 75]
    ]
  );
  await assert.rejects(
    readQuotaStatus({provider: 'claude', model: 'antigravity:claude-opus-5-5'}, enabled, () => {}),
    /不符/u
  );
});

test('quota status isolates failures, hides stale balances and auth, and never reads disabled sources', async () => {
  const calls = [];
  const result = await readQuotaStatus(
    {},
    key => key !== 'grok',
    async key => {
      calls.push(key);
      if (key === 'claude') throw Error('private-detail');
      if (key === 'gemini') return {accounts: []};
      if (key === 'deepseek') return {...current(), status: 'stale', balance: {cny: 12345}};
      return {
        ...codexQuota({
          rateLimits: {
            primary: {usedPercent: 18, resetsAt: 1},
            secondary: {usedPercent: 99},
            credits: {balance: '13.4', hasCredits: true}
          },
          rateLimitResetCredits: {availableCount: 2}
        }),
        auth: 'private-detail'
      };
    }
  );
  const {codex, claude, deepseek, grok} = result.providers;
  assert.equal(codex.status, 'partial');
  assert.equal(codex.windows[0].expired, true);
  assert.equal(codex.windows[0].remainingPercent, null);
  assert.equal(codex.windows[1].remainingPercent, 1);
  assert.equal(codex.credits.balance, '13.4');
  assert.equal(codex.resetCredits, 2);
  assert.equal(claude.status, 'unavailable');
  assert.equal(deepseek.status, 'stale');
  assert.equal(deepseek.balance, undefined);
  assert.equal(grok.status, 'disabled');
  assert.ok(!calls.includes('grok'));
  assert.doesNotMatch(JSON.stringify(result), /private-detail/u);
});

test('quota status never substitutes Gemini or Claude subscription percentages for an Antigravity group', async () => {
  const read = async () => ({...current(), windows: [period(90)], auth: 'private-detail'});
  let called = false;
  const result = await readQuotaStatus({model: 'antigravity:claude-opus-5-5', refresh: true}, enabled, () => {
    called = true;
    return read();
  });
  assert.equal(called, false);
  assert.deepEqual(result.providers.gemini, {status: 'unavailable'});
  const official = await readQuotaStatus({provider: 'gemini'}, enabled, read);
  assert.equal(official.providers.gemini.windows[0].remainingPercent, 90);
  assert.doesNotMatch(JSON.stringify(official), /private-detail/);
});

test('quota status preserves actual wallet currencies, missing values and expired observations', async () => {
  const {providers: p} = await readQuotaStatus({}, enabled, async key => {
    if (key === 'deepseek') return {...current(), status: 'available', balance: {available: true, cny: 0, usd: 4}};
    if (key === 'claude') return {...current(), status: 'stale', windows: [period(82)]};
    if (key === 'grok') return {...current(), status: 'partial', windows: [period(null)]};
    if (key === 'gemini') return {...current(), windows: [period(0)]};
  });
  assert.deepEqual(p.deepseek.balance, {accountAvailable: true, cny: 0, usd: 4});
  assert.equal(p.claude.windows[0].remainingPercent, null);
  assert.equal(p.grok.windows[0].remainingPercent, null);
  assert.equal(p.gemini.windows[0].remainingPercent, 0);
});
