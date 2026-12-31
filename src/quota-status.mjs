import {modelProvider} from '../shared/model-provider.mjs';
const providers = ['codex', 'claude', 'gemini', 'grok', 'deepseek'];
const number = value => (Number.isFinite(value) ? value : null);
const iso = ms => (Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null);

// Project only quota evidence. Never forward login objects, raw errors or whole provider responses.
function report(q, now, windows = q?.windows ?? []) {
  const checkedAt = iso(Date.parse(q?.checkedAt));
  const stale = !['ready', 'available', 'partial'].includes(q?.status) || q?.temporaryFailure || !checkedAt;
  const periods = windows.map(w => {
    const resetsAt = iso(number(w.resetsAt) === null ? NaN : w.resetsAt * 1000);
    const expired = resetsAt && Date.parse(resetsAt) <= now;
    const percent = number(w.remainingPercent);
    return {
      key: w.key,
      label: w.label,
      minutes: number(w.minutes),
      remainingPercent:
        !w.disabled && !expired && !stale && percent !== null && percent >= 0 && percent <= 100 ? percent : null,
      resetsAt,
      secondsUntilReset: resetsAt && !expired ? Math.ceil((Date.parse(resetsAt) - now) / 1000) : null,
      ...(expired ? {expired: true} : {}),
      ...(w.disabled ? {disabled: true} : {})
    };
  });
  const valid = periods.filter(w => w.remainingPercent !== null).length;
  const status =
    !q || q.status === 'unavailable'
      ? 'unavailable'
      : stale
        ? 'stale'
        : !valid
          ? 'unavailable'
          : valid < periods.filter(w => !w.disabled).length
            ? 'partial'
            : 'available';
  return {status, checkedAt, windows: periods};
}

function providerReport(provider, q, model, now) {
  if (!q) return {status: 'unavailable'};
  if (provider === 'gemini' && q.accounts) return {status: 'unavailable'};
  if (provider === 'deepseek') {
    const checkedAt = iso(Date.parse(q.checkedAt));
    if (!checkedAt || q.status !== 'available' || q.temporaryFailure || !q.balance)
      return {status: q.status === 'stale' ? 'stale' : 'unavailable', checkedAt};
    return {
      status: 'available',
      checkedAt,
      balance: {cny: number(q.balance.cny), usd: number(q.balance.usd), accountAvailable: q.balance.available}
    };
  }
  if (provider === 'claude') {
    const shared = (q.windows ?? []).filter(w => ['five_hour', 'seven_day'].includes(w.key));
    const scoped = (q.windows ?? []).filter(w => {
      const family = /^seven_day_(opus|sonnet)$/u.exec(w.key)?.[1];
      return !shared.includes(w) && (!model || !family || model.startsWith('claude-' + family + '-'));
    });
    // A rate_limit_event belongs to one room. Only the dated subscription report is shared.
    const {windows, ...summary} = report(q, now, [...shared, ...scoped]);
    return {...summary, windows: windows.slice(0, shared.length), modelLimits: windows.slice(shared.length)};
  }
  const result = report(q, now);
  if (provider === 'codex' && result.checkedAt && q.status === 'available' && !q.temporaryFailure) {
    if (q.credits)
      result.credits = {balance: q.credits.balance, unlimited: q.credits.unlimited, hasCredits: q.credits.hasCredits};
    if (q.resetCredits) result.resetCredits = number(q.resetCredits.availableCount);
  }
  return result;
}

export async function readQuotaStatus({provider = 'all', model, refresh = false}, enabled, read) {
  if (provider === 'gpt') provider = 'codex';
  if (model) {
    const target = modelProvider(model);
    if (provider !== 'all' && provider !== target) throw Error('型號與指定的額度來源不符。');
    provider = target;
  }
  const selected = provider === 'all' ? providers : [provider];
  // One clock for the entire answer: a short window can reset while another provider is still reading.
  const results = await Promise.allSettled(
    selected.map(async key => {
      // Public /usage has no quota evidence for these third-party model groups.
      if (!enabled(key) || (key === 'gemini' && model?.startsWith('antigravity:'))) return null;
      return read(key, refresh, model);
    })
  );
  const now = Date.now();
  const reports = selected.map((key, i) => {
    if (!enabled(key)) return [key, {status: 'disabled'}];
    try {
      return [key, providerReport(key, results[i].value, model, now)];
    } catch {
      return [key, {status: 'unavailable'}];
    }
  });
  return {
    asOf: iso(now),
    model,
    providers: Object.fromEntries(reports),
    note: 'windows 是共用或群組額度。modelLimits 按官方標籤另列，僅適用相符模型。有餘額也不代表能派工。'
  };
}
