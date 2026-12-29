import test from 'node:test';
import assert from 'node:assert/strict';
import {applyStateEvent} from '../shared/state-stream.mjs';
import {groupConversationMessages} from '../shared/conversation-groups.mjs';
import {
  createTranscriptIndex,
  estimateHeight,
  rowOffsets,
  rowsBetween,
  shownRows
} from '../frontend/transcript-window.mjs';

const user = (id, extra) => ({id: `u${id}`, role: 'user', groupId: id, turnId: id, text: `問 ${id}`, ...extra}),
  reply = (id, extra) => ({id: `a${id}`, role: 'assistant', groupId: id, turnId: id, text: `答 ${id}`, completedAt: '2026-12-30T00:00:00Z', ...extra}),
  work = (id, n) => ({id: `p${id}-${n}`, role: 'assistant', groupId: id, turnId: id, text: `過程 ${n}`, partial: true});
const room = () => ({
  messages: [user('1'), work('1', 1), reply('1'), user('2'), work('2', 1), reply('2', {completedAt: undefined, streaming: true})],
  tools: [{id: 't1', groupId: '1', output: ''}, {id: 't2', groupId: '2', output: ''}],
  reasoning: [{id: 'r2', turnId: '2', text: '想'}]
});
const patch = (state, changes) => applyStateEvent(state, {type: 'patch', changes}),
  append = (id, text) => ({messages: {remove: [], upsert: [{id, op: 'append', text}]}});
// The incremental lookups must equal a fresh read of the same state.
const same = (index, state) => {
  const fresh = createTranscriptIndex().update(state);
  for (const key of ['byId', 'groups', 'userTurns', 'replyModels']) assert.deepEqual(index[key], fresh[key], key);
  assert.deepEqual(index.rows, fresh.rows);
  assert.equal(index.latestConclusionId, fresh.latestConclusionId);
  for (const group of groupConversationMessages(state.messages))
    for (const message of group.messages) assert.deepEqual(index.groups.get(message.id), group);
};

test('only messages that show something take a row', () => {
  const index = createTranscriptIndex().update(room());
  assert.deepEqual(index.rows, ['u1', 'a1', 'u2', 'a2']);
  const discussion = [
    user('1'),
    {id: 'd1', role: 'assistant', kind: 'discussion', runId: 'r', text: '甲'},
    {id: 'd2', role: 'assistant', kind: 'discussion', runId: 'r', text: '乙'},
    {id: 'd3', role: 'assistant', kind: 'discussion', runId: 'r', text: '整理', summary: true}
  ];
  assert.deepEqual(createTranscriptIndex().update({messages: discussion}).rows, ['u1', 'd1', 'd3']);
});

test('a streamed word touches only its own turn', () => {
  let state = room();
  const index = createTranscriptIndex().update(state),
    {version, rows} = index,
    settled = index.groups.get('a1');
  state = patch(state, append('a2', '，更多'));
  index.update(state);
  assert.equal(index.version, version);
  assert.equal(index.rows, rows);
  assert.equal(index.groups.get('a1'), settled);
  assert.equal(index.groups.get('u2').latestAssistant.text, '答 2，更多');
  same(index, state);
});

test('completion, additions, removal, reordering and a reload all match a fresh read', () => {
  let state = {...room(), modelChanges: [{turnId: '2', fromModel: 'old', toModel: 'new'}]};
  const index = createTranscriptIndex().update(state);
  assert.equal(index.replyModels.get('a1'), 'old');
  assert.equal(index.replyModels.get('a2'), 'new');
  const steps = [
    append('a2', '完'),
    {messages: {remove: [], upsert: [{id: 'a2', op: 'fields', message: {id: 'a2', role: 'assistant', groupId: '2', turnId: '2', completedAt: 'x'}}]}},
    {messages: {remove: [], upsert: [{id: 'u3', op: 'set', message: user('3')}, {id: 'a3', op: 'set', message: reply('3', {text: ''})}]}},
    append('a3', '第一個字'),
    {messages: {remove: ['p1-1'], order: ['u1', 'a1', 'u2', 'p2-1', 'a2', 'u3', 'a3']}},
    {messages: {remove: [], order: ['u2', 'p2-1', 'a2', 'u1', 'a1', 'u3', 'a3']}},
    {messages: {remove: [], upsert: [{id: 'a1', op: 'set', text: '改寫舊回覆'}]}},
    {modelChanges: []}
  ];
  for (const step of steps) {
    state = patch(state, step);
    same(index.update(state), state);
  }
  const {rows} = index;
  state = applyStateEvent(state, {type: 'snapshot', state: structuredClone(state)});
  same(index.update(state), state);
  assert.equal(index.rows, rows, 'the same history keeps its rows after reconnecting');
  same(index.update({messages: []}), {messages: []});
});

test('tool and thought changes mark their own turn only', () => {
  let state = room();
  const index = createTranscriptIndex().update(state),
    marks = () => ['a1', 'a2'].map(id => index.detailMark(index.groups.get(id)));
  let before = marks();
  const step = changes => {
    state = patch(state, changes);
    index.update(state);
    const after = marks(),
      moved = after.map((mark, i) => mark !== before[i]);
    before = after;
    return moved;
  };
  assert.deepEqual(step({tools: {remove: [], upsert: [{id: 't2', op: 'append', output: 'x'}]}}), [false, true]);
  assert.deepEqual(step({tools: {remove: [], upsert: [{id: 't1', op: 'append', output: 'x'}]}}), [true, false]);
  assert.deepEqual(step({reasoning: [{id: 'r2', turnId: '2', text: '想了'}]}), [false, true]);
  assert.deepEqual(step({reasoning: [{id: 'r2', turnId: '2', text: '想了'}]}), [false, false]);
  assert.deepEqual(step({tools: {remove: ['t1']}}), [true, true]);
});

test('window: rows in view, kept rows and the last row', () => {
  const rows = ['a', 'b', 'c', 'd', 'e'],
    position = new Map(rows.map((id, i) => [id, i])),
    offsets = rowOffsets(rows, id => (id === 'c' ? 1000 : 90), 10);
  assert.deepEqual(offsets, [0, 100, 200, 1210, 1310, 1410]);
  assert.deepEqual(rowsBetween(offsets, -500, 50), [0, 0]);
  assert.deepEqual(rowsBetween(offsets, 150, 1250), [1, 3]);
  assert.deepEqual(rowsBetween(offsets, 5000, 9000), [4, 4]);
  assert.deepEqual(rowsBetween([0], 0, 10), [0, -1]);
  assert.deepEqual(shownRows(rows, position, {from: 'b', to: 'c'}), [1, 2, 4]);
  assert.deepEqual(shownRows(rows, position, {from: 'c', to: 'c', keep: ['a', 'gone']}), [0, 2, 4]);
  assert.deepEqual(shownRows(rows, position, {from: 'd', to: null}), [3, 4]);
  assert.deepEqual(shownRows(rows, position, {from: 'c', to: 'b'}), [1, 2, 4]);
  assert.deepEqual(shownRows([], new Map(), {from: undefined, to: null}), []);
  assert(estimateHeight({role: 'assistant', text: '字'.repeat(3000)}) > estimateHeight({role: 'assistant', text: '字'}));
  assert(estimateHeight({role: 'user', text: '行\n'.repeat(500)}) < 400);
});
