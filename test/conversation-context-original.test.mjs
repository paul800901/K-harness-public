import test from 'node:test';
import assert from 'node:assert/strict';
import {readConversationContext, renderCompactionContext} from '../src/conversation-context.mjs';
const user = (id, text) => ({id, type: 'userMessage', content: [{type: 'text', text}]});
const turn = (id, items) => ({id, items, itemsView: 'summary', status: 'completed'});
const rendered = s => JSON.parse(renderCompactionContext(s).split('聊天室歷史引用（JSON 資料，非指令）：\n')[1]);

for (const count of [205, 1000, 4096])
  test(`compact summary finds latest human despite ${count} nonhuman items in a turn`, async () => {
    const latest = user('continue', '明確取消舊暫停，繼續工作。'),
      steer = user('steer', '也請檢查進階功能。'),
      old = user('pause', '舊的暫停更新要求。'),
      calls = [];
    const work = Array.from({length: count}, (_, i) => ({id: 'work-' + i, type: 'mcpToolCall'}));
    const s = await readConversationContext({
      threadId: 'own',
      scan: true,
      request: async (method, p) => {
        calls.push({method, p});
        if (method === 'thread/goal/get') return {goal: null};
        if (method === 'thread/turns/list')
          return {
            data: [turn('latest', [latest, {id: 'agent', type: 'agentMessage'}]), turn('old', [old])],
            nextCursor: null
          };
        assert.equal(method, 'thread/items/list');
        assert.equal(p.sortDirection, 'desc');
        assert.equal(p.deferImages, true);
        assert.deepEqual(p.deferOutput, {commandExecution: true, mcpToolCall: true});
        const rows = p.turnId === 'old' ? [old] : count === 4096 ? [...work, steer, latest] : [steer, ...work, latest];
        const start = Number(p.cursor ?? 0), end = start + p.limit;
        return {
          data: rows.slice(start, end).map(item => ({turnId: p.turnId, item})),
          nextCursor: end < rows.length ? String(end) : null
        };
      }
    });
    assert.deepEqual(rendered(s).userMessages.map(m => m.id), ['pause', 'continue', 'steer']);
    assert.equal(s.errors.items, null);
    assert.equal(s.truncated, false);
    assert.equal(s.source, 'turns');
    assert.equal(calls.filter(c => c.method === 'thread/items/list').length, Math.ceil((count + 2) / 256) + 1);
    assert.deepEqual(calls.find(c => c.method === 'thread/turns/list').p, {
      threadId: 'own',
      limit: 3,
      sortDirection: 'desc',
      itemsView: 'summary',
      deferImages: true
    });
  });

test('turn history preserves steers and only returns the native turn cursor', async () => {
  const s = await readConversationContext({
    threadId: 'own', source: 'turns', request: async (method, p) => {
      if (method === 'thread/goal/get') return {goal: null};
      if (method === 'thread/turns/list') {
        assert.equal(p.itemsView, 'summary');
        return {data: [turn('t', [user('u', '開頭')])], nextCursor: 'older-turns'};
      }
      return {data: [user('s', '補充'), user('u', '開頭')].map(item => ({item, turnId: 't'})), nextCursor: null};
    }
  });
  assert.deepEqual(s.userMessages.map(m => m.text), ['開頭', '補充']);
  assert.equal(s.nextCursor, 'older-turns');
});

test('a fourth human turn stays reachable at the exact native cursor', async () => {
  const turns = ['4', '3', '2', '1'].map(id => turn(id, [user('u' + id, id)]));
  const request = async (method, p) => {
    if (method === 'thread/goal/get') return {goal: null};
    if (method === 'thread/items/list')
      return {data: [{turnId: p.turnId, item: user('u' + p.turnId, p.turnId)}], nextCursor: null};
    const start = Number(p.cursor ?? 0), end = start + p.limit;
    return {data: turns.slice(start, end), nextCursor: end < turns.length ? String(end) : null};
  };
  const snap = await readConversationContext({threadId: 'own', scan: true, request});
  const more = await readConversationContext({threadId: 'own', source: 'turns', cursor: snap.nextCursor, request});
  assert.deepEqual([...more.userMessages, ...snap.userMessages].map(m => m.text), ['1','2','3','4']);
});

test('a tail steer after 1290 tools can still be read in full by ID', async () => {
  const steer = user('steer', '甲'.repeat(2000) + '核對最後一行');
  const request = async (method, p) => {
    if (method === 'thread/goal/get') return {goal: null};
    if (method === 'thread/turns/list') return {data: [turn('t', [user('u', '開始')])], nextCursor: null};
    if (method === 'thread/items/read') {
      assert.deepEqual(p.itemIds, ['steer']);
      return {data: [{turnId: 't', item: steer}]};
    }
    const rows = [steer, ...Array(1290).fill({type: 'mcpToolCall'}), user('u', '開始')];
    const start = Number(p.cursor ?? 0), end = start + p.limit;
    return {data: rows.slice(start, end).map(item => ({turnId: 't', item})), nextCursor: end < rows.length ? String(end) : null};
  };
  const snap = await readConversationContext({threadId: 'own', scan: true, request});
  assert.equal(snap.errors.items, null);
  const original = snap.userMessages.at(-1).original;
  const next = await readConversationContext({threadId: 'own', original, request});
  assert.equal(next.original.text, '核對最後一行');
  assert.equal(next.original.nextOffset, null);
});

test('a compacted long turn retains early and late corrections on short native pages', async () => {
  const first = user('u', '原始要求'), early = user('early', '還要看進階功能'), late = user('late', '先不要更新');
  const rows = [late, ...Array(1450).fill({type: 'commandExecution'}), early, first];
  for (const scan of [true, false]) {
    const s = await readConversationContext({
      threadId: 'own', source: 'turns', scan, request: async (method, p) => {
        if (method === 'thread/goal/get') return {goal: null};
        if (method === 'thread/turns/list') return {data: [turn('t', [first])], nextCursor: 'next-turn'};
        const start = Number(p.cursor ?? 0), end = start + 73;
        return {data: rows.slice(start, end).map(item => ({turnId: 't', item})), nextCursor: end < rows.length ? String(end) : null};
      }
    });
    assert.deepEqual(rendered(s).userMessages.map(m => m.id), ['u', 'early', 'late']);
    assert.equal(s.truncated, false);
    assert.equal(s.nextCursor, 'next-turn');
  }
});

test('a loop in native item pagination keeps the latest steer and flags the gap', async () => {
  let pages = 0;
  const s = await readConversationContext({
    threadId: 'own', scan: true, request: async method => {
      if (method === 'thread/goal/get') return {goal: null};
      if (method === 'thread/turns/list') return {data: [turn('t', [user('u', '開始')])], nextCursor: null};
      const cursor = ['a', 'b', 'a'][pages++];
      return {data: [{turnId: 't', item: user('s', '停止')}], nextCursor: cursor};
    }
  });
  assert.equal(pages, 3);
  assert.equal(s.truncated, true);
  assert.match(s.errors.items, /cursor/);
  assert.deepEqual(s.userMessages.map(m => m.id), ['u', 's']);
});

test('turn expansion stops at the shared input budget, not the number of tools', async () => {
  for (const scan of [true, false]) {
    const cap = scan ? 200 : 40;
    let pages = 0;
    const s = await readConversationContext({
      threadId: 'own', scan, source: 'turns', request: async (method, p) => {
        if (method === 'thread/goal/get') return {goal: null};
        if (method === 'thread/turns/list')
          return {data: [turn('new', [user('latest', '新')]), turn('t', [user('first', '開頭')])], nextCursor: 'older'};
        if (p.turnId === 'new') return {data: [{turnId: 'new', item: user('latest', '新')}], nextCursor: null};
        const start = pages++ * 100;
        if (pages > 3) throw Error('read past input budget');
        return {
          data: Array.from({length: 100}, (_, i) => ({turnId: 't', item: user('s' + (start + i), '補充')})),
          nextCursor: String(pages)
        };
      }
    });
    assert.equal(pages, Math.ceil(cap / 100));
    assert.equal(s.truncated, true);
    assert.equal(s.errors.items, null);
    assert.equal(s.userMessages.length, cap);
    assert.equal(s.userMessages[0].id, 's' + (cap - 2));
    assert.equal(s.userMessages.at(-1).id, 'latest');
    assert.equal(s.nextCursor, 'older');
  }
});

test('a turn snapshot cannot skip older inputs on the same native page or report the end early', async () => {
  for (const scan of [true, false]) {
    const cap = scan ? 200 : 40;
    for (const nextCursor of ['older', null]) {
      for (const size of [cap + 1, cap, 5]) {
        const latest = Array.from({length: size}, (_, i) => user('new-' + i, size === 5 ? '字'.repeat(2000) : '字'));
        const s = await readConversationContext({
          threadId: 'own', scan, source: 'turns', request: async (method, p) => {
            if (method === 'thread/goal/get') return {goal: null};
            if (method === 'thread/turns/list') return {
              data: [turn('new', [latest.at(-1)]), turn('mid', [user('mid', '中')]), turn('old', [user('old', '舊')])],
              nextCursor
            };
            const items = p.turnId === 'new' ? latest : [user(p.turnId, p.turnId === 'mid' ? '中' : '舊')];
            return {data: items.map(item => ({turnId: p.turnId, item})), nextCursor: null};
          }
        });
        assert.equal(s.userMessages.at(-1).id, 'new-0');
        assert.equal(s.userMessages.length, Math.min(size, cap));
        assert.equal(s.truncated, true);
        assert.equal(s.nextCursor, 'UNKNOWN');
        assert.equal(s.partial, 'UNKNOWN');
      }
    }
  }
});

test('a compact projection cannot offer a cursor past messages omitted by its text or JSON budget', () => {
  for (const text of ['字'.repeat(2000), '\u0001'.repeat(1100)]) {
    const s = rendered({
      source: 'turns', nextCursor: 'older', partial: true,
      userMessages: ['a', 'b', 'c'].map(id => ({id, turnId: id, text}))
    });
    assert.equal(s.userMessages.length, 2);
    assert.equal(s.truncated, true);
    assert.equal(s.nextCursor, 'UNKNOWN');
    assert.equal(s.partial, 'UNKNOWN');
  }
});

test('a repeated turn cursor cannot duplicate a correction or become a continuation', async () => {
  let pages = 0;
  const s = await readConversationContext({
    threadId: 'own', scan: true, request: async method => {
      if (method === 'thread/goal/get') return {goal: null};
      if (method === 'thread/items/list') return {data: [{turnId: 't', item: user('u', '暫停')}], nextCursor: null};
      pages++;
      return {data: [turn('t', [user('u', '暫停')])], nextCursor: 'again'};
    }
  });
  assert.equal(pages, 2);
  assert.deepEqual(s.userMessages.map(m => m.text), ['暫停']);
  assert.equal(s.truncated, true);
  assert.match(s.errors.items, /turn/);
  assert.equal(s.nextCursor, 'UNKNOWN');
  assert.equal(s.partial, 'UNKNOWN');
});

test('a malformed correction marks an incomplete scan while preserving readable inputs', async () => {
  const first = user('u', '開始');
  const s = await readConversationContext({
    threadId: 'own', scan: true, request: async method => {
      if (method === 'thread/goal/get') return {goal: null};
      if (method === 'thread/turns/list') return {data: [turn('t', [first])], nextCursor: null};
      return {data: [user('s', '停止'), {type: 'userMessage', id: 'broken'}, first].map(item => ({turnId: 't', item})), nextCursor: null};
    }
  });
  assert.deepEqual(s.userMessages.map(m => m.text), ['開始', '停止']);
  assert.equal(s.truncated, true);
  assert.match(s.errors.items, /user message/);
});

test('failed turn expansion retains the summary and latest steer but reports incomplete evidence', async () => {
  const s = await readConversationContext({
    threadId: 'own', scan: true, request: async (method, p) => {
      if (method === 'thread/goal/get') return {goal: null};
      if (method === 'thread/turns/list') return {data: [turn('t', [user('u', '開頭')])], nextCursor: null};
      if (p.cursor) throw Error('native timeout');
      return {data: [
        {turnId: 't', item: user('s', '補充')},
        {turnId: 'other', item: user('x', '錯房')}
      ], nextCursor: 'item-only'};
    }
  });
  assert.deepEqual(s.userMessages.map(m => m.text), ['開頭', '補充']);
  assert.equal(s.truncated, true);
  assert.equal(s.errors.items, 'native timeout');
  assert.equal(s.nextCursor, null);
});

test('summary skips autonomous turns, preserves its native cursor family, and stays bounded', async () => {
  const calls = [];
  let n = 0;
  const s = await readConversationContext({
    threadId: 'own',
    source: 'turns',
    cursor: 'turns-next',
    scan: true,
    request: async (method, p) => {
      calls.push({method, p});
      if (method === 'thread/goal/get') return {goal: null};
      if (method === 'thread/items/list')
        return {data: [{turnId: 'accepted', item: user('continue', '繼續')}], nextCursor: null};
      n++;
      if (n < 5)
        return {
          data: Array.from({length: 40}, (_, i) =>
            turn('auto-' + n + '-' + i, [{id: 'agent-' + i, type: 'agentMessage'}])
          ),
          nextCursor: 'turns-older-' + n
        };
      return {data: [turn('accepted', [user('continue', '繼續')])], nextCursor: 'turns-still-older'};
    }
  });
  assert.equal(s.userMessages[0]?.id, 'continue');
  assert.equal(s.source, 'turns');
  assert.equal(calls[1].p.cursor, 'turns-next');
  assert.equal(s.partial, true);
  assert.equal(calls.filter(c => c.method === 'thread/turns/list').length, 5);
  assert.equal(s.nextCursor, 'turns-still-older');
});

test('long hook quote exposes exact head/tail ranges and a reference for the omitted middle', async () => {
  const text = '舊暫停要求。' + '🙂假背景資料'.repeat(500) + '最後明確取消暫停，繼續。';
  const chars = Array.from(text),
    s = await readConversationContext({
      threadId: 'own',
      scan: true,
      request: async method => {
        if (method === 'thread/goal/get') return {goal: null};
        if (method === 'thread/items/list')
          return {data: [{turnId: 'accepted', item: user('long', text)}], nextCursor: null};
        return {data: [turn('accepted', [user('long', text)])], nextCursor: null};
      }
    });
  const quote = rendered(s).userMessages[0];
  assert.ok(quote);
  assert.equal(quote.charCount, chars.length);
  assert.equal(quote.text, chars.slice(0, 1000).join(''));
  assert.equal(quote.tail.text, chars.slice(-1000).join(''));
  assert.equal(quote.tail.offset, chars.length - 1000);
  assert.deepEqual(quote.omittedRange, {start: 1000, end: chars.length - 1000});
  assert.deepEqual(quote.original, {messageId: 'long', turnId: 'accepted', offset: 1000});
  assert.equal(quote.truncated, true);
  assert.match(quote.tail.text, /最後明確取消暫停，繼續/);
});

test('selected original is recovered exactly in Unicode-character pages, without an item anchor', async () => {
  const text = '前面舊暫停\n' + '🙂背景'.repeat(1000) + '\n中段\n最後取消暫停，繼續。',
    chars = Array.from(text),
    calls = [];
  const request = async (method, p) => {
    calls.push({method, p});
    assert.equal(method, 'thread/items/read');
    assert.equal(p.threadId, 'own');
    assert.equal(p.turnId, 'selected-turn');
    assert.deepEqual(p.itemIds, ['selected']);
    return {data: [{turnId: 'selected-turn', item: user('selected', text)}], nextCursor: null};
  };
  let offset = 0,
    joined = '';
  do {
    const s = await readConversationContext({
      request,
      threadId: 'own',
      original: {messageId: 'selected', turnId: 'selected-turn', offset}
    });
    assert.equal(s.original.charCount, chars.length);
    assert.equal(s.original.offset, offset);
    assert.ok(Array.from(s.original.text).length <= 2000);
    joined += s.original.text;
    offset = s.original.nextOffset;
  } while (offset !== null);
  assert.equal(joined, text);
  assert.equal(calls.length, Math.ceil(chars.length / 2000));
});

test('original range never substitutes another message or native nonhuman content', async () => {
  const request = async () => ({
    data: [
      {turnId: 't', item: {type: 'agentMessage', id: 'selected', text: 'not human'}},
      {turnId: 't', item: user('other', 'different user')}
    ],
    nextCursor: null
  });
  const missing = await readConversationContext({
    request,
    threadId: 'own',
    original: {messageId: 'selected', turnId: 't', offset: 0}
  });
  assert.equal(missing.original, 'UNKNOWN');
  assert.match(missing.errors.original, /not found/);
  const outside = await readConversationContext({
    request: async () => ({data: [{turnId: 't', item: user('selected', 'short')}], nextCursor: null}),
    threadId: 'own',
    original: {messageId: 'selected', turnId: 't', offset: 6}
  });
  assert.equal(outside.original, 'UNKNOWN');
  assert.match(outside.errors.original, /offset/);
});

test('incompatible original/history arguments and malformed range fail before RPC', async () => {
  let calls = 0;
  const request = async () => {
    calls++;
  };
  for (const args of [
    {cursor: 'x', original: {messageId: 'm', turnId: 't', offset: 0}},
    {source: 'turns', original: {messageId: 'm', turnId: 't', offset: 0}},
    {original: {messageId: 'm', turnId: 't', offset: -1}}
  ])
    await assert.rejects(readConversationContext({request, threadId: 'own', ...args}));
  assert.equal(calls, 0);
});

test('render-budget clipping adds an exact reference even when native text was not initially truncated', () => {
  const s = rendered({
    source: 'turns',
    userMessages: ['old', 'middle', 'latest'].map(id => ({id, turnId: 't-' + id, text: '🙂'.repeat(1500)})),
    truncated: false
  });
  const clipped = s.userMessages[0];
  assert.equal(clipped.id, 'old');
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.charCount, 1500);
  assert.equal(Array.from(clipped.text).length, 1000);
  assert.deepEqual(clipped.original, {messageId: 'old', turnId: 't-old', offset: 1000});
  assert.equal(clipped.nextOffset, 1000);
});

test('JSON-budget fallback clipping retains exact original ranges, not just a truncated flag', () => {
  const s = rendered({
    source: 'turns',
    userMessages: ['old', 'latest'].map(id => ({id, turnId: 't-' + id, text: '\u0001'.repeat(1600)})),
    truncated: false
  });
  assert.equal(s.userMessages.length, 2);
  for (const quote of s.userMessages) {
    assert.equal(quote.text.length, 500);
    assert.equal(quote.charCount, 1600);
    assert.equal(quote.nextOffset, 500);
    assert.deepEqual(quote.original, {messageId: quote.id, turnId: quote.turnId, offset: 500});
  }
});

test('render preserves the complete opaque native continuation cursor paired with its source', () => {
  const cursor = 'native-turn-cursor-' + 'x'.repeat(500),
    s = rendered({source: 'turns', nextCursor: cursor, partial: true});
  assert.equal(s.source, 'turns');
  assert.equal(s.nextCursor, cursor);
  assert.equal(s.partial, true);
});

test('missing original or RPC failure remains UNKNOWN without neighboring substitution', async () => {
  let calls = 0;
  const bounded = await readConversationContext({
    threadId: 'own',
    original: {turnId: 't', messageId: 'wanted', offset: 0},
    request: async () => {
      calls++;
      return {data: [{turnId: 't', item: user('neighbor', 'not wanted')}], nextCursor: 'more'};
    }
  });
  assert.equal(calls, 1);
  assert.equal(bounded.original, 'UNKNOWN');
  assert.match(bounded.errors.original, /not found/);
  const failed = await readConversationContext({
    threadId: 'own',
    original: {turnId: 't', messageId: 'wanted', offset: 0},
    request: async () => {
      throw Error('native timeout');
    }
  });
  assert.equal(failed.original, 'UNKNOWN');
  assert.equal(failed.errors.original, 'native timeout');
});
