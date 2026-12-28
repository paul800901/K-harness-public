import path from 'node:path';
import {mkdir} from 'node:fs/promises';
import {atomicWrite} from './atomic-write.mjs';
import {killAcpTree, openAcpAgent} from './acp-agent.mjs';

// DeepSeek Harness (DSH) is DeepSeek's own agent core. K runs the official desktop package's bundled CLI
// (`dsh --profile acp`, ACP JSON-RPC over stdio) under Electron-as-Node. DeepSeek has no subscription: the
// core uses the human's DeepSeek API key, the one saved in K's discussion API settings.
export const dshHome = (root, env = {}) =>
  env.K_DSH_HOME && path.isAbsolute(env.K_DSH_HOME) ? env.K_DSH_HOME : path.join(root, 'agent-home', 'deepseek');
export function dshExecutable(env = process.env, explicit) {
  const value = explicit ?? env.K_DSH_EXECUTABLE;
  return value ? path.resolve(value) : null;
}
// The CLI entry inside the official package, beside `DeepSeek Harness.exe`.
export const dshCli = executable =>
  path.join(
    path.dirname(executable),
    'resources',
    'app.asar',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-desktop-host',
    'lib',
    'cli.js'
  );

// K-owned profile overlays (written on every start). A main agent keeps DSH's goal rounds and background
// jobs: K watches DSH's own session log, shows that autonomous work as a turn and can stop it. A K worker
// is one bounded turn that never delegates: its goal rounds, background execution (run_in_background, or
// a command moved to the background when it outlives its timeout), subagents and workflows are off.
const off = id => `- id: ${id}\n  disabled: true\n`;
const patches = {
  main: [],
  worker: [
    ...['goal', 'goal-round-driver', 'command-goal', 'tool-goal', 'tool-jobs'].map(off),
    '- id: tool-pwsh\n  config:\n    enableRunInBackground: false\n    promoteOnTimeout: false\n',
    ...['tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-subagent-list-agents', 'tool-workflow'].map(off)
  ]
};
export const dshPatch = (home, role = 'main') => path.join(home, `k-${role}.patch.yml`);
export async function ensureDshHome(home) {
  await mkdir(home, {recursive: true});
  // Atomic: a worker starting at the same moment never reads a half-written overlay.
  for (const [role, entries] of Object.entries(patches))
    // DSH refuses a patch file that is empty or only comments; an empty overlay is written as `[]`.
    await atomicWrite(dshPatch(home, role), `# K HARNESS 產生，每次啟動重寫。\n${entries.join('') || '[]\n'}`);
}

export function dshEnvironment(source = process.env, home, {accessMode = 'workspace-write', apiKey} = {}) {
  if (!apiKey) throw Error('尚未設定 DeepSeek API 金鑰：請在設定頁「API 連線」新增 DeepSeek（https://api.deepseek.com）連線。');
  const env = {...source};
  // Only K's own values reach the core: no inherited key, home, permission mode or K paths.
  for (const key of Object.keys(env))
    if (/^(DEEPSEEK_API_KEY|DSH_HOME|DSH_PERMISSION_MODE|ELECTRON_RUN_AS_NODE|K_DSH_EXECUTABLE|K_DSH_HOME)$/iu.test(key))
      delete env[key];
  return {
    ...env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_HOME: home,
    DSH_PERMISSION_MODE: accessMode,
    DEEPSEEK_API_KEY: apiKey,
    NO_COLOR: '1'
  };
}

// DSH's file tools (packages/fs); DSH reports them as kind `other`, so K recognises them by name.
export const DSH_EDIT_TOOLS = ['write', 'edit', 'str_replace_editor'];
// In the Windows sandbox, pwsh can return a successful tool event even
// when its encoding preamble or the command itself failed.
export const DSH_SANDBOX_GUIDANCE = {
  'read-only': '讀文字檔請優先用原生 read。唯讀沙盒可能使 pwsh 的編碼設定失敗。遇到亂碼或非零結束碼時，不能據此認定已讀完或指令成功。',
  'workspace-write': '工作區內的一般檔案操作優先用原生 read、apply_patch，修改後用 read 核對。若 pwsh 回報 windows-acl workspace grant failed，表示指令未執行。需要執行命令的部分如實回報，不自行更改權限、執行權限修復腳本或重送。'
};
// Diagnostics only. A tool's terminal event and the outcome of its command
// are distinct. Never treat output text as permission or resubmit a command.
export function dshSandboxIssue(name, update, mode) {
  if (name !== 'pwsh') return null;
  const text = update.content?.find?.(c => c?.content?.type === 'text')?.content?.text;
  if (typeof text !== 'string') return null;
  if (update.status === 'failed' && text.startsWith('Error: sandbox-local: windows-acl workspace grant failed:')) {
    if (text.includes('SetNamedSecurityInfoW failed (Win32 5): grantWrite('))
      return 'Windows 拒絕設定 DeepSeek 沙盒，這條指令未執行。請核對該目錄的「變更權限」及「取得擁有權」。';
    return 'Windows 拒絕建立 DeepSeek 沙盒的工作區權限，這條指令未執行。';
  }
  if (mode === 'read-only' && update.status === 'completed' && text.includes('\uFFFD') &&
      /(?:^|\n)\[stderr\]\r?\nInvalidOperation: /u.test(text))
    return 'DeepSeek 唯讀沙盒的 PowerShell 輸出有亂碼，請以原生 read 核對檔案內容。';
  return null;
}
// DSH 0.3 reports patch effects in the result, not as ACP diff locations. A stopped
// patch can have a completed prefix. Never infer writes from the requested patch.
export function dshPatchFiles(name, update) {
  if (name !== 'apply_patch' || update.status !== 'completed') return [];
  const files = [];
  for (const block of update.content ?? []) {
    const text = block?.content?.text;
    if (typeof text !== 'string') continue;
    const lines = text.split(/\r?\n/u);
    let i = 1;
    if (/^Patch stopped after \d+ of \d+ operations\.$/u.test(lines[0]) && lines[1] === 'Completed:') i++;
    else if (lines[0] !== 'Success. Updated the following files:') continue;
    for (; i < lines.length && /^[AMD] .+/u.test(lines[i]); i++)
      if (!lines[i].startsWith('D ')) files.push(lines[i].slice(2));
  }
  return files;
}
// DSH names MCP tools `mcp__<server>__<tool>`; K matches its own servers by `<server>__<tool>`.
export const dshToolName = toolCall => String(toolCall.title ?? 'tool').replace(/^mcp__/u, '');
export const DSH_MISSING = '找不到 DeepSeek Harness；請在設定頁按 DeepSeek「更新」下載官方核心，重開 K。';

export const killDshTree = (pid, options = {}) => killAcpTree(pid, {...options, label: 'DeepSeek'});

/** One `dsh --profile acp` process with K's main or worker overlay; see openAcpAgent. */
export const openDshAgent = ({executable, env, role = 'main', ...options} = {}) =>
  openAcpAgent({
    executable,
    env,
    args: executable
      ? ['--expose-internals', dshCli(executable), '--profile', 'acp', '--patch', dshPatch(env?.DSH_HOME ?? '', role)]
      : [],
    label: 'DeepSeek',
    missing: DSH_MISSING,
    killTree: killDshTree,
    ...options
  });

// DSH publishes its catalog as session config options: model values are opaque JSON
// `[provider, model]` strings. K names a model by its model ID and keeps the opaque value.
export function dshModelOptions(configOptions = []) {
  const option = configOptions.find(o => o?.id === 'model');
  return (option?.options ?? [])
    .flatMap(group => (Array.isArray(group?.options) ? group.options : [group]))
    .map(row => {
      let parsed;
      try {
        parsed = JSON.parse(row?.value);
      } catch {
        return null;
      }
      const model = Array.isArray(parsed) ? parsed[1] : null;
      if (typeof model !== 'string' || !/^deepseek-[a-z0-9][\w.-]*$/u.test(model)) return null;
      // The initial ACP handshake describes the default model, not a later
      // selection. V4.1 Flash reads images by path through native read_image.
      const vision = parsed[0] === 'deepseek-official' && model === 'deepseek-flash' && row.name === 'DeepSeek-V4.1-Flash';
      return {
        model, displayName: row.name || model, description: row.description ?? '', nativeValue: row.value,
        inputModalities: vision ? ['text', 'image'] : ['text']
      };
    })
    .filter(Boolean);
}
export function dshEfforts(configOptions = []) {
  const option = configOptions.find(o => o?.id === 'reasoning_effort');
  return {
    levels: (option?.options ?? []).filter(o => typeof o?.value === 'string'),
    current: typeof option?.currentValue === 'string' ? option.currentValue : null
  };
}
