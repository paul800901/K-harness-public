// Run locally in an interactive terminal. Never send a pairing secret to a log or a pipe.
import path from 'node:path';
import {stat} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {parseArgs} from 'node:util';
import {assertStopped} from './install-runtime.mjs';
import {atomicWrite} from '../src/atomic-write.mjs';
import {readExternalConfig, validateExternalConfig, externalTokenHash} from '../src/external-assistants.mjs';

const {values} = parseArgs({
  options: {
    root: {type: 'string'},
    name: {type: 'string'},
    port: {type: 'string'},
    rotate: {type: 'boolean'},
    'allow-relay': {type: 'boolean'}
  }
});
if (!process.stdout.isTTY) throw Error('請本人在電腦的互動式終端機配對。');
if (!values.root || !path.isAbsolute(values.root) || !(await stat(values.root)).isDirectory())
  throw Error('請用 --root 指定本次安裝的私有狀態資料夾絕對路徑。');
if (!values.name) throw Error('請用 --name 指定助理名稱，例如 Muse。');
await assertStopped();
const file = path.join(values.root, '.local', 'external-assistants.json');
const config = (await readExternalConfig(file)) ?? {port: 47833, assistants: []};
if (values.port !== undefined) config.port = Number(values.port);
const existing = config.assistants.find(a => a.name.toLowerCase() === values.name.toLowerCase());
if (existing && !values.rotate) throw Error('同名連結已存在。需要換發時請加 --rotate。');
if (!existing && values.rotate) throw Error('找不到原連結，請核對名稱。');
const secret = randomBytes(32).toString('base64url');
const grant = {tokenHash: externalTokenHash(secret), allowRelay: values['allow-relay'] === true};
if (existing) Object.assign(existing, grant);
else config.assistants.push({name: values.name, createdAt: new Date().toISOString(), ...grant});
validateExternalConfig(config);
await atomicWrite(file, JSON.stringify(config, null, 2) + '\n');
console.log(grant.allowRelay ? '已開放讀取、轉達及開房。助理能啟動有完整存取權的工作，並可能產生費用。' : '已開放唯讀。');
console.log('重新開啟 K 後使用 http://127.0.0.1:' + config.port + '/mcp');
console.log('請將下一行填入助理的 Bearer 權杖欄。只顯示一次，請勿貼到聊天或寫入專案。');
console.log(secret);
