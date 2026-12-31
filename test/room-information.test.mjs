import test from 'node:test';
import assert from 'node:assert/strict';
import {roomInfo, modelCatalog, projectedInput} from '../src/room-information.mjs';
import {workerPolicyConfig} from '../src/worker-policy.mjs';

test('room info separates execution, billing and model, with bounded attachment metadata and no foreign fields', () => {
  const s = {
    model: 'antigravity:claude-opus-5-5',
    provider: 'gemini',
    accessMode: 'read-only',
    questions: [{kind: 'approval', text: 'private-data'}],
    workerPolicy: {model: 'auto', hidden: 'private-data'},
    progress: {tokenUsage: {last: {totalTokens: 123}}},
    messages: [
      {
        id: 'u',
        role: 'user',
        text: 'private-data',
        attachments: Array.from({length: 15}, (_, id) => ({id, name: String(id), path: 'private-data'}))
      }
    ]
  };
  const info = roomInfo(s, {}, {});
  assert.equal(info.core, 'gemini');
  assert.equal(info.billing, 'gemini-subscription');
  assert.equal(info.pendingApprovals, 1);
  assert.equal(info.context.used, null);
  assert.equal(info.context.lastRequestTokens, 123);
  assert.equal(info.context.compactions, null);
  assert.equal(info.attachments.nextOffset, 12);
  assert.equal(roomInfo(s, {}, {section: 'attachments', offset: 12}).attachments.items.length, 3);
  assert.doesNotMatch(JSON.stringify(info), /private-data/);
  assert.equal(roomInfo(s, {}, {section: 'system'}, () => ({version: 'a'})).system.version, 'a');
  assert.deepEqual(Object.keys(roomInfo(s, {}, {section: 'clock'})), ['clock']);
});

test('displayed input pages only walk eligible messages, reject version changes and preserve Unicode', () => {
  const s = {
    messages: [
      {id: 'a', role: 'user', source: 'local', text: '第一則'},
      {id: 'b', role: 'user', source: 'steer', text: '字'.repeat(1999) + '𠮷尾'},
      {id: 'c', role: 'user', source: 'room-coordination', text: 'other'},
      {id: 'd', role: 'assistant', source: 'local', text: 'other'},
      {id: 'e', role: 'user', kind: 'worker-completion', source: 'local', text: 'other'}
    ]
  };
  const first = projectedInput(s, {});
  assert.equal(first.messageId, 'b');
  const next = {messageId: 'b', version: first.version, offset: first.nextOffset};
  assert.equal(first.text + projectedInput(s, next).text, s.messages[1].text);
  assert.equal(projectedInput(s, {before: first.nextBefore}).text, '第一則');
  for (const messageId of ['c', 'd', 'e', 'foreign']) assert.throws(() => projectedInput(s, {messageId}));
  s.messages[1].text += '變了';
  assert.throws(() => projectedInput(s, next), /版本/);
});

test('catalog preserves capability evidence, excludes disabled components and keeps paid consults out of auto', () => {
  const models = Array.from({length: 15}, (_, i) => ({
    provider: 'codex',
    model: 'gpt-' + i,
    inputModalities: ['audio'],
    supportedReasoningEfforts: [{reasoningEffort: 'high'}],
    nativeValue: 'private-data'
  }));
  const api = 'api:' + 'a'.repeat(32) + '/example';
  models.push(
    {provider: 'api', model: api},
    {provider: 'grok', model: 'grok-hidden'},
    {provider: 'gemma', model: 'gemma-local/demo'},
    {provider: 'gemini', model: 'antigravity:claude-opus-5-5'}
  );
  const query = args => modelCatalog({models}, id => id !== 'grok', args);
  const first = query({});
  assert.equal(first.total, 17);
  assert.equal(query({provider: 'api'}).total, 0);
  assert.deepEqual(first.models[0].inputModalities, ['audio']);
  assert.deepEqual(first.models[0].efforts, ['high']);
  assert.doesNotMatch(JSON.stringify(first), /private-data/);
  assert.equal(query({offset: first.nextOffset, version: first.version}).nextOffset, null);
  assert.throws(() => query({offset: 12, version: first.version, role: 'worker'}));
  assert.deepEqual(query({role: 'consult'}).models[0].roles, ['consult']);
  assert.deepEqual(query({provider: 'gemma'}).models[0].roles, ['main']);
  assert.equal(query({search: 'Opus'}).models[0].billing, 'gemini-subscription');
  const options = {models, geminiGateway: true, claudeGateway: true, catalogTool: true};
  const main = workerPolicyConfig(undefined, options).developer_instructions;
  assert.equal(main.split('gpt-12').length, 2);
  assert.ok(!main.includes(api));
  assert.match(main, /model_catalog/);
  assert.ok(workerPolicyConfig(undefined, {...options, role: 'worker'}).developer_instructions.includes(api));
});
