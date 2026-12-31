import {createHash} from 'node:crypto';
import {reasoningEfforts} from './main-models.mjs';
import {availableWorkerModels} from './worker-policy.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const number = n => (Number.isFinite(n) && n >= 0 ? n : null);

// The source is supplied by the owning controller, never a path or a caller-selected room.
// Offsets count UTF-16 units, as do outputLength and String.slice. Never split a surrogate pair.
export function textPage(text, {offset = 0, version} = {}) {
  if (typeof text !== 'string') throw Error('沒有可讀取的文字。');
  const current = digest(text);
  if ((offset && !version) || (version !== undefined && version !== current))
    throw Error('請核對同一版本，不能接續其他版本的文字。');
  const split = i => /[\uD800-\uDBFF]/u.test(text[i - 1]) && /[\uDC00-\uDFFF]/u.test(text[i]);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length || split(offset))
    throw Error('起點超出範圍或位於字元中間。');
  let end = Math.min(offset + 2000, text.length);
  if (split(end)) end--;
  return {
    version: current,
    offset,
    totalLength: text.length,
    text: text.slice(offset, end),
    nextOffset: end < text.length ? end : null
  };
}

// K preserves the displayed input, which can also be a schedule, a relay or a combined message.
// Do not label it native history, classify it as human authorization, or expose internal events.
export function projectedInput(state, {messageId, before, offset, version}) {
  const messages = state.messages.filter(
    m => m.role === 'user' && !m.kind && !m.runId && ['local', 'steer', 'continuation'].includes(m.source)
      && m.id && typeof m.text === 'string'
  );
  const index = before ? messages.findIndex(m => m.id === before) : messages.length;
  const m = messageId ? messages.find(item => item.id === messageId) : messages[index - 1];
  if (index === -1 || (messageId && !m)) throw Error('找不到這筆本房訊息。');
  const source = 'k-projection';
  if (!m) return {source, message: null, nextBefore: null};
  const page = textPage(m.displayText ?? m.text, {offset, version});
  return {source, inputSource: m.source, messageId: m.id, createdAt: m.createdAt, ...page,
    nextBefore: messages.indexOf(m) > 0 ? m.id : null};
}

function route(provider) {
  return {
    core: provider === 'gemma' ? 'codex' : provider,
    billing:
      {api: 'api-consult', deepseek: 'deepseek-api', gemma: 'self-hosted'}[provider] ?? provider + '-subscription'
  };
}

export function modelCatalog(snapshot, enabled, {provider, role, search, offset = 0, version}) {
  if (!snapshot) throw Error('本房尚無模型目錄。');
  const {models, checkedAt, unavailable} = snapshot;
  const workers = new Set(availableWorkerModels(models, {geminiGateway: true, claudeGateway: true}));
  const rows = [];
  for (const m of models) {
    if (
      (m.provider === 'api' && role !== 'consult') ||
      m.hidden ||
      m.available === false ||
      !enabled(m.component ?? m.provider) ||
      (provider && m.provider !== provider) ||
      (search && ![m.model, m.displayName].some(v => v?.toLowerCase().includes(search.toLowerCase())))
    )
      continue;
    const roles = [];
    if (m.provider !== 'api') roles.push('main');
    if (workers.has(m)) roles.push(m.provider === 'api' ? 'consult' : 'worker');
    if (role && !roles.includes(role)) continue;
    rows.push({
      model: m.model,
      displayName: m.displayName,
      provider: m.provider,
      ...route(m.provider),
      roles,
      efforts: reasoningEfforts(m),
      defaultEffort: m.defaultReasoningEffort ?? null,
      inputModalities: m.inputModalities ?? null
    });
  }
  const current = digest(JSON.stringify([checkedAt, rows]));
  if ((offset && !version) || (version != null && version !== current) || offset > rows.length)
    throw Error('請從同一份目錄的第一頁重新查詢。');
  const page = rows.slice(offset, offset + 12);
  return {
    checkedAt,
    unavailable,
    version: current,
    models: page,
    total: rows.length,
    nextOffset: offset + page.length < rows.length ? offset + page.length : null
  };
}

export function roomInfo(s, activity, {section, offset = 0}, runtime) {
  const now = new Date();
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const clock = {utc: now.toISOString(), timezone, local: now.toLocaleString(undefined, {
    timeZone: timezone, dateStyle: 'full', timeStyle: 'long'
  }), scheduleTimezone: timezone};
  if (section === 'clock') return {clock};
  if (section === 'system') return {clock, system: runtime?.() ?? null};
  const attachments = s.messages
    .flatMap(m =>
      (m.role === 'user' ? (m.attachments ?? []) : []).map(a => ({
        messageId: m.id,
        id: a.id,
        name: a.name,
        kind: a.kind,
        size: a.size,
        hasWarning: !!a.warning
      }))
    )
    .reverse();
  const page = {
    items: attachments.slice(offset, offset + 12),
    total: attachments.length,
    nextOffset: offset + 12 < attachments.length ? offset + 12 : null
  };
  if (section === 'attachments') return {attachments: page};
  const p = s.progress,
    tokens = p?.tokenUsage,
    native = p?.contextUsage;
  const context = {
    used: number(native?.used),
    size: number(native?.size ?? tokens?.modelContextWindow),
    lastRequestTokens: number(tokens?.last?.totalTokens),
    compactions: number(p?.compactions),
    countComplete: p?.compactionsComplete === true
  };
  return {
    clock,
    ...activity,
    model: s.model,
    ...route(s.provider),
    effort: s.effort ?? null,
    accessMode: s.accessMode,
    workerPolicy: {model: s.workerPolicy?.model ?? null, effort: s.workerPolicy?.effort ?? null},
    goalStatus: s.goal?.status ?? null,
    pendingNotes: s.roomNotes?.length ?? null,
    pendingApprovals: s.questions?.filter(q => q.kind === 'approval').length ?? null,
    context,
    attachments: page
  };
}
