import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {closeSync, fstatSync, lstatSync, openSync, writeSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {stat, readFile} from 'node:fs/promises';

export const DESKTOP_CONTROL_GUIDANCE =
  'k_desktop 控制前景與鍵鼠，限本人這次明確要求操作桌面或程式。網頁優先 k_browser。本人按停止或傳訊息即停手，不重做中斷的動作。目標不在前景才用 App switch，核對視窗、欄位焦點與警告。同窗已知的低風險導覽優先用 Navigate，末項只核對不點，未確認先重看。密碼與登入驗證由本人輸入。中文、標點或換行不用 Type，優先 InsertText，結果不明不重打。沒此工具或確定不支援的普通文字框才用 Clipboard set 後 ctrl+v（覆蓋剪貼簿，不先讀，可能有密碼），貼完確認。終端機不貼含換行的文字（含結尾），可能直接執行。';

// Native steer need not cancel an in-flight MCP call. Only Navigate opens this
// private, delete-on-close signal, and only for the lifetime of one call.
export function desktopStopSignal(root) {
  const file = path.join(root, '.runtime', 'navigate-' + randomUUID());
  return {
    file,
    interrupt() {
      try {
        const signal = lstatSync(file, {throwIfNoEntry: false, bigint: true});
        if (!signal?.isFile() || signal.size || signal.nlink !== 1n) return;
        const fd = openSync(file, 'r+');
        try {
          const info = fstatSync(fd, {bigint: true});
          if (!info.size && info.nlink === 1n && info.dev === signal.dev && info.ino === signal.ino)
            writeSync(fd, '!');
        } finally {
          closeSync(fd);
        }
      } catch (e) {
        if (e.code !== 'ENOENT') console.warn('未確認桌面導覽中斷訊號。', e.code);
      }
    }
  };
}

// Pinned stdio (a ~/.windows-mcp config cannot switch it to HTTP) and no takeover
// monitor: --no-control keeps idle rooms from holding global keyboard/mouse hooks.
// Shell, files, registry and processes stay with the native cores; web stays with k_browser.
const ARGS = [
  'serve',
  '--transport',
  'stdio',
  '--no-control',
  '--exclude-tools',
  'PowerShell,FileSystem,Registry,Process,Scrape'
];

// The owner binds the existing installation once in private state. An editable
// project cannot register a new executable merely by creating matching files.
export async function desktopControlMcp({root, fullAccess, desktopStop} = {}) {
  if (!root || !fullAccess) return null;
  let binding;
  try {
    binding = JSON.parse(await readFile(path.join(root, '.runtime/desktop-control.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!path.isAbsolute(binding?.executable ?? '')) throw Error('桌面控制本機接線位置無效。');
  try {
    if (!(await stat(binding.executable)).isFile()) return null;
    // Extend the bound Windows-MCP environment only. Never resolve Python from PATH or the working directory.
    if (path.basename(binding.executable).toLowerCase() === 'windows-mcp.exe' &&
        path.basename(path.dirname(binding.executable)).toLowerCase() === 'scripts') {
      const python = path.join(path.dirname(binding.executable), 'python.exe');
      if ((await stat(python, {throwIfNoEntry: false}))?.isFile()) {
        const script = fileURLToPath(new URL('../scripts/desktop-input.py', import.meta.url));
        const env = {ANONYMIZED_TELEMETRY: 'false'};
        if (desktopStop) env.K_DESKTOP_INTERRUPT = desktopStop.file;
        return {command: python, args: ['-I', '-B', '-X', 'utf8', script, ...ARGS], env};
      }
    }
    return {command: binding.executable, args: [...ARGS], env: {ANONYMIZED_TELEMETRY: 'false'}};
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}
