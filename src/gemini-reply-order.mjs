import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import path from 'node:path';

const transcript = (home, id) =>
  path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');

// Record the boundary before submitting. A repeated short prompt in the same
// second must never recover the previous answer from a stale transcript.
export async function geminiReplyBoundary(home, id) {
  if (!/^[a-f0-9-]{36}$/i.test(id ?? '')) return null;
  const file = transcript(home, id);
  try {
    return {file, start: (await stat(file)).size};
  } catch (error) {
    return error.code === 'ENOENT' ? {file, start: 0} : null;
  }
}

export async function geminiFinalText(boundary, prompt, createdAt, {requireGoal = false} = {}) {
  if (!boundary || !prompt) return null;
  const input = '<USER_REQUEST>\n' + prompt + '\n</USER_REQUEST>';
  const since = Math.floor(Date.parse(createdAt) / 1000) * 1000;
  const stream = createReadStream(boundary.file, {start: boundary.start, encoding: 'utf8'});
  let matched = false, last;
  try {
    for await (const line of createInterface({input: stream, crlfDelay: Infinity})) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (!Number.isSafeInteger(row.step_index) || (last && row.step_index !== last.step_index + 1)) return null;
      if (row.type === 'USER_INPUT') {
        const time = Date.parse(row.created_at);
        if (matched || row.source !== 'USER_EXPLICIT' || row.status !== 'DONE' ||
            !(time >= since && time <= Date.now()) ||
            !(row.content === input || row.content?.startsWith(input + '\n<ADDITIONAL_METADATA>'))) return null;
        // agy 1.6 keeps the literal slash command. Only the native metadata
        // after this exact input proves it expanded the goal in this turn.
        if (requireGoal && !row.content.slice(input.length).split('\n').some(line =>
          line.startsWith('The user has marked this task with /goal,') &&
          line.includes('<!-- GOAL_COMPLETE -->'))) return null;
        matched = true;
      }
      last = row;
    }
    return matched && last?.source === 'MODEL' && last.type === 'PLANNER_RESPONSE' &&
      last.status === 'DONE' && !last.tool_calls?.length && typeof last.content === 'string'
      ? last.content : null;
  } catch {
    return null;
  } finally {
    stream.destroy();
  }
}

// agy may omit the prompt echo on a retained process. Only move an already
// received reply if the native conversation independently records that exact pair.
export async function restoreGeminiReplyOrder(messages, home, sessionId, onlyUser) {
  const candidates = [];
  for (let i = 1; i < messages.length; i++) {
    const user = messages[i], reply = messages[i - 1];
    if ((!onlyUser || user === onlyUser) && user.role === 'user' && user.text && user.groupId &&
        reply.role === 'assistant' && reply.partial && reply.groupId === user.groupId && reply.text &&
        !messages.some(other => other !== reply && other.role === 'assistant' && other.groupId === user.groupId))
      candidates.push({i, user, reply, text: reply.text, hits: 0, confirmed: false});
  }
  if (!candidates.length || !/^[a-f0-9-]{36}$/i.test(sessionId ?? '')) return;
  const file = transcript(home, sessionId);
  const stream = createReadStream(file, {encoding: 'utf8'});
  try {
    let current = null;
    for await (const line of createInterface({input: stream, crlfDelay: Infinity})) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.type === 'USER_INPUT') {
        current = null;
        if (row.source !== 'USER_EXPLICIT' || row.status !== 'DONE' || typeof row.content !== 'string') continue;
        const time = Date.parse(row.created_at);
        const matching = candidates.filter(({user, reply}) => {
          const input = '<USER_REQUEST>\n' + user.text + '\n</USER_REQUEST>';
          return time >= Math.floor(Date.parse(user.createdAt) / 1000) * 1000 && time <= Date.parse(reply.createdAt) &&
            (row.content === input || row.content.startsWith(input + '\n<ADDITIONAL_METADATA>'));
        });
        for (const candidate of matching) candidate.hits++;
        if (matching.length === 1) current = matching[0];
      } else if (current && row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE') {
        current.confirmed = row.status === 'DONE' && !row.tool_calls?.length && row.content === current.text;
      }
    }
  } catch {
    // Missing, incomplete or unrecognised evidence cannot establish ownership.
    return;
  } finally {
    stream.destroy();
  }
  for (const {i, user, reply, text, hits, confirmed} of candidates) {
    if (hits !== 1 || !confirmed || reply.text !== text || messages[i] !== user || messages[i - 1] !== reply) continue;
    messages[i - 1] = user;
    messages[i] = reply;
    if (onlyUser) return reply;
  }
}
