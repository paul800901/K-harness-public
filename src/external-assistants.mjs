import {createServer} from 'node:http';
import {createHash, timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {McpServer, WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import {atomicWrite} from './atomic-write.mjs';
import {readLimitedBody} from './mcp-http-guard.mjs';
import {MAX_VOICE_SEND_LENGTH} from './voice-secretary.mjs';

// External assistants (外接助理): assistants that live in their own apps (Muse first) reach the secretary's room
// and file tools through a loopback MCP entry. Relays require an explicit grant at pairing.
// Each assistant has its own bearer token (only its SHA-256 is stored) and relays under its own name.
// The config is read again on every request, so removing an assistant revokes it without restarting K.

// Also the log file name, so letters, digits, space, _ and - only, no leading or trailing space, at most 32.
export const EXTERNAL_ASSISTANT_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N} _-]{0,30}[\p{L}\p{N}_-])?$/u;
export const externalTokenHash = token => createHash('sha256').update(token, 'utf8').digest('hex');

export function validateExternalConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('外接助理設定格式無效。');
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) throw Error('外接助理 port 須為 1024–65535。');
  if (!Array.isArray(config.assistants)) throw Error('外接助理設定缺少 assistants。');
  const names = new Set();
  for (const a of config.assistants) {
    if (typeof a?.name !== 'string' || !EXTERNAL_ASSISTANT_NAME.test(a.name) || names.has(a.name.toLowerCase()))
      throw Error(`外接助理名稱無效或重複：${a?.name}`);
    if (typeof a.tokenHash !== 'string' || !/^[0-9a-f]{64}$/u.test(a.tokenHash)) throw Error(`外接助理「${a.name}」的 tokenHash 無效。`);
    if (a.allowRelay !== undefined && typeof a.allowRelay !== 'boolean') throw Error('外接助理的轉達設定無效。');
    if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/iu.test(a.name)) throw Error('請避開 Windows 保留的裝置名稱。');
    names.add(a.name.toLowerCase());
  }
  return config;
}

// When each assistant last reached K, kept beside the config (minute precision) so the config is never rewritten per request.
const usedFile = file => file.replace(/\.json$/u, '-used.json');
const readUsed = async file => {
  try {
    const used = JSON.parse(await readFile(usedFile(file), 'utf8'));
    return used && typeof used === 'object' && !Array.isArray(used) ? used : {};
  } catch {
    return {};
  }
};

/** The links shown in Settings, like an account's connected apps: name, when linked, when last used. */
export async function listExternalAssistants(file) {
  const [config, used] = await Promise.all([readExternalConfig(file), readUsed(file)]);
  return {
    assistants: (config?.assistants ?? []).map(a => {
      const createdAt = typeof a.createdAt === 'string' ? a.createdAt : null,
        lastUsedAt = typeof used[a.name] === 'string' ? used[a.name] : null;
      // A use from before this link was made belongs to an earlier, removed link of the same name.
      return {name: a.name, allowRelay: a.allowRelay === true, createdAt, lastUsedAt: lastUsedAt && createdAt && lastUsedAt < createdAt ? null : lastUsedAt};
    })
  };
}

// Desktop and phone use the same server. Serialize the whole read/modify/write,
// including after a failed removal, so a stale snapshot cannot restore a link.
let removals = Promise.resolve();

/** Remove one link; its token is refused from its next request, without restarting K. */
export function removeExternalAssistant(file, name) {
  const result = removals.then(() => removeLink(file, name));
  removals = result.catch(() => {});
  return result;
}

async function removeLink(file, name) {
  const config = await readExternalConfig(file),
    index = config?.assistants.findIndex(a => a.name === name) ?? -1;
  if (index < 0) throw Error(`沒有名為「${name}」的已連結外接助理。`);
  config.assistants.splice(index, 1);
  await atomicWrite(file, JSON.stringify(config, null, 2) + '\n');
  return listExternalAssistants(file);
}

export async function readExternalConfig(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw Error('外接助理設定不是有效的 JSON，請檢查設定檔。');
  }
  return validateExternalConfig(config);
}

const text = z.string().min(1);
const TOOLS = [
  {
    name: 'room_list',
    readOnly: true,
    description: '列出 K 的聊天室（threadId、標題、工作區、模型、忙碌或閒置、待處理留言數），以及可開新聊天室的工作區。',
    input: {}
  },
  {
    name: 'options_list',
    readOnly: true,
    description: '列出開新聊天室可選的模型（model）、各模型的推理程度（efforts），以及各家可選的權限（permissions）。',
    input: {}
  },
  {
    name: 'room_read',
    readOnly: true,
    description:
      '讀一間聊天室：最新一則完整回覆，以及你上一次轉達到這間房的處理結果（lastSend）。recent 給 1–20 時附上最近幾則對話。用來查轉達做完沒有、結果是什麼。',
    input: {threadId: text, recent: z.number().int().min(1).max(20).optional()}
  },
  {
    name: 'file_list',
    readOnly: true,
    description: '列出某個工作區裡一個資料夾的內容（名稱與大小）。唯讀；K 的狀態、登入資料與疑似金鑰檔不會出現。',
    input: {workspace: text, path: z.string().optional()}
  },
  {
    name: 'file_find',
    readOnly: true,
    description: '在某個工作區裡依檔名關鍵字找檔案或資料夾（只比對檔名，空格分開的關鍵字要全部符合）。唯讀。',
    input: {workspace: text, query: text, path: z.string().optional()}
  },
  {
    name: 'file_read',
    readOnly: true,
    description: '讀某個工作區裡的一個文字檔；還有後續時回傳 nextOffset，用它當 offset 繼續讀。圖片、PDF、錄音等非文字檔不能讀。唯讀。',
    input: {workspace: text, path: text, offset: z.number().int().min(0).optional()}
  },
  {
    name: 'room_send',
    readOnly: false,
    description: `把本人交代的事送進指定聊天室並叫醒該房的主代理。K 會在訊息開頭標上「（你的名字 轉達 #代碼）」。text 是要交給該房主代理的完整提示詞，最多 ${MAX_VOICE_SEND_LENGTH} 字。同樣內容 10 分鐘內不會重送；結果不明時 K 不會重送，請用 room_read 查，不要自己再送一次。`,
    input: {threadId: text, text: text.max(MAX_VOICE_SEND_LENGTH)}
  },
  {
    name: 'room_create',
    readOnly: false,
    description: `在已登記的工作區開一間新聊天室並送出第一句話。workspace（room_list 的 workspaces）、model、effort（options_list；沒有推理設定的型號傳 null）、permission（options_list 該家可選的 value）、text 五項都必填；本人沒講模型、推理程度或權限時先問本人，不要自己選。text 最多 ${MAX_VOICE_SEND_LENGTH} 字。`,
    input: {
      workspace: text,
      model: text,
      effort: z.string().nullable(),
      permission: text,
      text: text.max(MAX_VOICE_SEND_LENGTH)
    }
  }
];
export const EXTERNAL_TOOL_NAMES = TOOLS.map(t => t.name);

function createAssistantMcp({name, allowRelay}, assistant, {accepting, track}) {
  const server = new McpServer({name: 'k-external-assistant', version: '0.1.0'}, {capabilities: {tools: {}}});
  for (const tool of TOOLS) {
    if (!tool.readOnly && allowRelay !== true) continue;
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: z.strictObject(tool.input),
        annotations: {readOnlyHint: tool.readOnly, destructiveHint: !tool.readOnly, openWorldHint: !tool.readOnly}
      },
      async args => {
        // Checked and counted in one synchronous step, so an update never starts while a tool is running.
        const result = accepting()
          ? await track(() => assistant(name).tool({name: tool.name, args}, 'external'))
          : {error: 'K 正在關閉或更新，沒有執行；請稍後再試。'};
        return {...(result?.error ? {isError: true} : {}), content: [{type: 'text', text: JSON.stringify(result)}]};
      }
    );
  }
  return server;
}

/**
 * Start the loopback MCP entry when `file` exists; resolves to null when there is no config.
 * `accepting()` false (K closing or updating) refuses work; `track(fn)` holds back K updates while a tool runs.
 */
export async function startExternalAssistants({file, assistant, accepting = () => true, track = fn => fn()}) {
  const initial = await readExternalConfig(file);
  if (!initial?.assistants.length) return null;
  // Each configured assistant's relay tracking resumes now, before rooms report replies or get archived.
  for (const a of initial.assistants) assistant(a.name);
  let used = await readUsed(file),
    usedWrite = Promise.resolve();
  const markUsed = ({name, createdAt}) => {
    const now = new Date();
    // A time from an earlier, removed link of the same name does not hold back this link's first use.
    if (!(used[name] < createdAt) && now - Date.parse(used[name] ?? 0) < 60_000) return;
    used = {...used, [name]: now.toISOString()};
    const snapshot = JSON.stringify(used) + '\n';
    usedWrite = usedWrite.then(() => atomicWrite(usedFile(file), snapshot)).catch(() => {});
  };
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return res.writeHead(403).end();
    let config;
    try {
      config = await readExternalConfig(file);
    } catch {
      return res.writeHead(503).end();
    }
    const header = req.headers.authorization;
    const presented = typeof header === 'string' && header.startsWith('Bearer ') ? Buffer.from(externalTokenHash(header.slice(7)), 'hex') : null;
    const found = presented && config?.assistants.find(a => timingSafeEqual(Buffer.from(a.tokenHash, 'hex'), presented));
    if (!found) return res.writeHead(401, {'WWW-Authenticate': 'Bearer'}).end();
    if (req.url !== '/mcp') return res.writeHead(404).end();
    if (req.method !== 'POST') return res.writeHead(405, {Allow: 'POST'}).end();
    if (!accepting()) return res.writeHead(503).end();
    markUsed(found);
    // A stateless server and transport per request: concurrent requests (same JSON-RPC ids) never share replies.
    const mcp = createAssistantMcp(found, assistant, {accepting, track});
    try {
      const body = await readLimitedBody(req);
      if (!accepting()) return res.writeHead(503).end();
      const transport = new WebStandardStreamableHTTPServerTransport({sessionIdGenerator: undefined});
      await mcp.connect(transport);
      const response = await transport.handleRequest(
        new Request('http://127.0.0.1/mcp', {method: 'POST', headers: req.headers, body, duplex: 'half'})
      );
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch {
      if (!res.headersSent)
        res
          .writeHead(400, {'Content-Type': 'application/json'})
          .end(JSON.stringify({jsonrpc: '2.0', error: {code: -32600, message: 'Invalid MCP request.'}}));
      else res.destroy();
    } finally {
      await mcp.close().catch(() => {});
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(initial.port, '127.0.0.1', resolve);
  });
  return {
    server,
    port: server.address().port,
    async close() {
      if (server.listening)
        await new Promise(resolve => {
          server.close(resolve);
          server.closeAllConnections();
        });
      await usedWrite;
    }
  };
}
