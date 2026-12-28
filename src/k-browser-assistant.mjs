import {readFile, mkdir, realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {abortable} from './abortable.mjs';
import {createExternalBrowserGateway} from './external-browser-gateway.mjs';
import {createChromeExtensionContext} from './chrome-extension-context.mjs';
import {chromeRunning, startKChrome} from './k-chrome-launcher.mjs';
import {openKChromePage} from './k-chrome-page.mjs';
import {
  openChromeConnectPageViaNative,
  listChromeProfiles,
  readChromeProfileDescriptor
} from './chrome-native-connection.mjs';

// Trusted owner configuration only, never a model-supplied endpoint or profile.
export async function loadKBrowserAssistant({
  vault,
  readProfiles = listChromeProfiles,
  startChrome = startKChrome,
  openContext = createChromeExtensionContext
}) {
  const file = path.join(vault, 'k-browser-assistant.json');
  let config;
  try {
    config = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (
    config?.enabled !== true ||
    !Object.keys(config).every(key => ['enabled', 'extensionId', 'chromeExecutable'].includes(key)) ||
    !/^[a-p]{32}$/.test(config.extensionId ?? '') ||
    !path.isAbsolute(config.chromeExecutable ?? '')
  )
    throw Error('K 瀏覽器助手設定無效；沒有退回其他瀏覽器。');
  if (!(await stat(config.chromeExecutable)).isFile()) throw Error('Chrome executable unavailable.');
  const root = await realpath(vault),
    userDataDir = path.join(root, 'k-chrome-profile');
  await mkdir(userDataDir, {recursive: true});
  if ((await realpath(userDataDir)).toLowerCase() !== userDataDir.toLowerCase())
    throw Error('Chrome profile cannot redirect outside the owner vault.');
  // User input elsewhere on the computer is not a browser stop command.
  const descriptorPath = path.join(root, 'k-browser-native-link.json');
  const listProfiles = () => readProfiles({descriptorPath});
  // A profile can briefly answer while its last K window and Chrome are closing.
  const closing = new Map();
  async function settled(profileId) {
    for (const end = Date.now() + 3000; Date.now() < end;) {
      await delay(100);
      const online = (await listProfiles()).filter(row => row.connected);
      if (online.some(row => row.profileId === profileId)) continue;
      if (online.length || !(await chromeRunning(userDataDir))) return;
    }
  }
  const markClosing = profileId => {
    const done = Promise.race([settled(profileId).catch(() => {}), delay(3000, undefined, {ref: false})]).then(() => {
      if (closing.get(profileId) === done) closing.delete(profileId);
    });
    closing.set(profileId, done);
  };
  const listExternalProfiles = async () => {
    const profiles = (await listProfiles()).map(row =>
      closing.has(row.profileId) ? {...row, closing: true} : row
    );
    // A closing profile can disappear from the status response before its window has settled.
    for (const profileId of closing.keys())
      if (profileId && !profiles.some(row => row.profileId === profileId))
        profiles.push({profileId, connected: false, modes: [], closing: true});
    return profiles;
  };
  const startPages = new Map();
  const startExternalBrowser = async ({signal, profileId}) => {
    await abortable(profileId ? closing.get(profileId) : Promise.all(closing.values()), signal);
    let page;
    const profiles = await startChrome({
      chromeExecutable: config.chromeExecutable,
      userDataDir,
      extensionId: config.extensionId,
      profileId,
      signal,
      listProfiles,
      openStartPage: async () => {
        page = await openKChromePage();
        if (profileId) startPages.set(profileId, page);
        return page.url;
      }
    });
    // With no target profile, the only connected profile is the one Chrome opened.
    const online = profiles.filter(row => row.connected);
    if (page && online.length === 1) startPages.set(online[0].profileId, page);
    return profiles;
  };
  const launchExternalContext = async ({mode, profileId, timeoutMs, leftTabs}) => {
    // A pinned context cannot silently retarget when other profiles connect.
    const descriptor = await readChromeProfileDescriptor({descriptorPath, profileId});
    const context = await openContext({
      mode,
      extensionId: config.extensionId,
      timeoutMs,
      leftTabs,
      onClosed: ({mayCloseWindow} = {}) => { if (mayCloseWindow) markClosing(profileId); },
      openConnectPage: url => openChromeConnectPageViaNative({descriptor}, url)
    });
    void startPages.get(profileId)?.close();
    startPages.delete(profileId);
    return context;
  };
  const factory = options =>
    createExternalBrowserGateway({...options, listExternalProfiles, startExternalBrowser, launchExternalContext});
  return factory;
}
