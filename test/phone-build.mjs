import {spawnSync} from 'node:child_process';
import {mkdtempSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {scratchBase} from './scratch.mjs';

// Build from the current source into this test run's disposable directory. A clean checkout does
// not contain Android's generated phone assets and tests must not depend on an earlier APK build.
export function buildPhoneForTest() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const out = mkdtempSync(path.join(scratchBase, 'phone-assets-'));
  const result = spawnSync(process.execPath, [
    path.join(root, 'node_modules/vite/bin/vite.js'), 'build', '--config',
    path.join(root, 'vite.phone.config.mjs'), '--outDir', out
  ], {cwd: root, encoding: 'utf8', windowsHide: true});
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`手機頁建置失敗 (${result.status})：${result.stderr || result.stdout}`);
  return out;
}
