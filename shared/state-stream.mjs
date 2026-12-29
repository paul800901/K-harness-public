import {deferTool, desktopTool} from './remote-state.mjs';

const clone = value => structuredClone(value);
const jsonEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function entities(value) {
  return Array.isArray(value) ? value : [];
}

function withoutPayload(item, key) {
  const result = {...item};
  delete result[key];
  return result;
}

function signatures(items, key) {
  return entities(items).map(item => ({
    id: item.id,
    value: typeof item[key] === 'string' ? item[key] : '',
    // Retain the wire representation once. It survives in-place mutations
    // without cloning and re-serializing both sides on every comparison.
    rest: JSON.stringify(withoutPayload(item, key))
  }));
}

function buildCollection(previous, current, key) {
  const newItems = current;
  const prefix = previous.length <= newItems.length && previous.every((item, i) => item.id === newItems[i].id);
  const oldItems = prefix ? null : new Map(previous.map(item => [item.id, item]));
  const newIds = prefix ? null : new Set(newItems.map(item => item.id));
  const remove = prefix ? [] : [...oldItems.keys()].filter(id => !newIds.has(id));
  const upsert = [];
  for (const [i, item] of newItems.entries()) {
    const old = prefix ? previous[i] : oldItems.get(item.id);
    const payloadKey = key === 'text' ? 'message' : 'tool';
    if (!old) {
      const record = JSON.parse(item.rest);
      if (!record.detailsDeferred) record[key] = item.value;
      upsert.push({id: item.id, op: 'set', [payloadKey]: record});
      continue;
    }
    if (old.value !== item.value) {
      const before = old.value;
      const after = item.value;
      if (after.startsWith(before)) upsert.push({id: item.id, op: 'append', [key]: after.slice(before.length)});
      else if (key === 'output') upsert.push({id: item.id, op: 'tail', output: after});
      else upsert.push({id: item.id, op: 'set', [key]: after});
    }
    if (old.rest !== item.rest)
      upsert.push({id: item.id, op: 'fields', [payloadKey]: {id: item.id, ...JSON.parse(item.rest)}});
  }
  // New items are already emitted in arrival order. Only send a full order for
  // removals, insertions and moves, never for a simple tail extension.
  return {remove, ...(upsert.length ? {upsert} : {}), ...(prefix ? {} : {order: newItems.map(item => item.id)})};
}

/**
 * Makes compact SSE state events while tolerating controllers that mutate state
 * and entities in place. The retained entity baseline contains only IDs, the
 * message/output string, and serialized metadata; bulky message
 * text and tool output are never repeatedly JSON-serialized.
 */
export function createStateStream({deferDetails = false} = {}) {
  let revision = 0;
  let baseline = null;
  let baselineVersion;
  // Keep only references to the previous immutable strings, never a clone of the diffs.
  // An open record can then refresh even when a replacement has exactly the same length.
  let diffs = new Map(), diffVersion = 0;
  const fieldsForScreen = fields => {
    if (deferDetails) {
      const next = new Map();
      if (fields.turnDiffs) fields.turnDiffs = fields.turnDiffs.map(({turnId, diff}) => {
        const prior = diffs.get(turnId);
        const version = prior && prior.diff === diff ? prior.version : ++diffVersion;
        next.set(turnId, {diff, version});
        return {turnId, diffDeferred: true, version};
      });
      diffs = next;
    }
    return clone(fields);
  };
  const toolsForScreen = tools => deferDetails ? tools.map(desktopTool) : tools;
  const snapshot = ({messages = [], tools = [], ...fields}, historyVersion) => {
    const visibleTools = toolsForScreen(tools);
    baseline = {
      fields: fieldsForScreen(fields),
      messages: signatures(messages, 'text'),
      tools: signatures(visibleTools, 'output')
    };
    baselineVersion = historyVersion;
    return {
      type: 'snapshot',
      revision,
      state: {...baseline.fields, messages: clone(messages), tools: clone(visibleTools)}
    };
  };
  const update = (state, historyVersion) => {
    if (!baseline) return snapshot(state, historyVersion);
    const {messages = [], tools = [], ...fields} = state;
    const current = {...baseline, fields: fieldsForScreen(fields)};
    const changes = {};
    // A controller without a change hint may have mutated either collection in place.
    const unchanged = name => fields.threadId === baseline.fields.threadId && historyVersion !== undefined && (
      historyVersion === baselineVersion ||
      (historyVersion?.[name] !== undefined && historyVersion[name] === baselineVersion?.[name])
    );
    for (const name of ['messages', 'tools']) {
      if (unchanged(name)) continue;
      const key = name === 'messages' ? 'text' : 'output';
      if (name === 'messages') current.messages = signatures(messages, key);
      else if (unchanged('toolMetadata') && tools.length === baseline.tools.length &&
               tools.every((tool, i) => tool.id === baseline.tools[i].id)) {
        // Only command output moved. Keep the metadata strings of thousands of older records.
        current.tools = tools.map((tool, i) => {
          const old = baseline.tools[i];
          if (deferDetails && deferTool(tool)) return old;
          const value = typeof tool.output === 'string' ? tool.output : '';
          return old.value === value ? old : {...old, value};
        });
      } else current.tools = signatures(toolsForScreen(tools), key);
      const delta = buildCollection(baseline[name], current[name], key);
      if (delta.remove.length || delta.upsert?.length || delta.order) changes[name] = delta;
    }
    for (const key of new Set([...Object.keys(baseline.fields), ...Object.keys(current.fields)])) {
      if (
        !Object.hasOwn(baseline.fields, key) ||
        !Object.hasOwn(current.fields, key) ||
        !jsonEqual(baseline.fields[key], current.fields[key])
      ) {
        changes[key] = Object.hasOwn(current.fields, key) ? current.fields[key] : null;
      }
    }
    // Keep independent copies so subsequent in-place controller mutations cannot
    // rewrite the baseline. Do not stringify the messages/tools collections.
    baseline = current;
    baselineVersion = historyVersion;
    if (!Object.keys(changes).length) return null;
    return {type: 'patch', revision: ++revision, changes};
  };
  return {snapshot, update};
}

// EventSource hands us a freshly parsed JSON value. Treat both the event and the
// previous render as immutable; copy only the arrays and records we edit. In a
// room switch the old per-record structuredClone duplicated the entire new room.
export function applyStateEvent(previous, event) {
  if (event?.type === 'snapshot') return event.state;
  if (event?.type !== 'patch' || !previous) return previous;
  const next = {...previous};
  const changes = event.changes ?? {};
  for (const [key, value] of Object.entries(changes)) {
    if (key === 'messages' || key === 'tools') continue;
    next[key] = value;
  }
  for (const collection of ['messages', 'tools']) {
    const delta = changes[collection];
    if (!delta) continue;
    let values = [...entities(previous[collection])];
    if (delta.remove?.length) {
      const removed = new Set(delta.remove);
      values = values.filter(item => !removed.has(item.id));
    }
    const indexes = delta.upsert?.length > 1 ? new Map(values.map((item, i) => [item.id, i])) : null;
    for (const op of delta.upsert ?? []) {
      const index = indexes ? (indexes.get(op.id) ?? -1) : values.findIndex(item => item.id === op.id);
      const payloadKey = collection === 'messages' ? 'message' : 'tool';
      if (op.op === 'set' && op[payloadKey]) {
        if (index < 0) {
          indexes?.set(op.id, values.length);
          values.push(op[payloadKey]);
        } else values[index] = op[payloadKey];
      } else if (op.op === 'append' && index >= 0) {
        const field = collection === 'messages' ? 'text' : 'output';
        values[index] = {...values[index], [field]: (values[index][field] ?? '') + op[field]};
      } else if (op.op === 'tail' && index >= 0) {
        values[index] = {...values[index], output: op.output};
      } else if (op.op === 'fields') {
        const fieldValues = op[payloadKey] ?? {};
        if (index < 0) continue;
        const field = collection === 'messages' ? 'text' : 'output';
        values[index] = fieldValues.detailsDeferred ? fieldValues : {...fieldValues, [field]: values[index][field]};
      } else if (op.op === 'set' && !op[payloadKey]) {
        const field = collection === 'messages' ? 'text' : 'output';
        if (index >= 0) values[index] = {...values[index], [field]: op[field]};
      }
    }
    if (delta.order) {
      const byId = new Map(values.map(item => [item.id, item]));
      values = delta.order.map(id => byId.get(id)).filter(Boolean);
      // Preserve any items omitted by a partial order defensively.
      const ordered = new Set(delta.order);
      for (const item of byId.values()) if (!ordered.has(item.id)) values.push(item);
    }
    next[collection] = values;
  }
  return next;
}
