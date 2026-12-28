import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';

const PAGE = `<!doctype html>
<html lang="zh-Hant">
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<title>K 執行中樞</title>
<body style="font:16px/1.8 'Microsoft JhengHei UI',sans-serif;max-width:32em;margin:15vh auto;padding:0 1em">
<h1 style="font-size:1.5em">K 正在準備或收拾瀏覽器</h1>
<p>這一頁會自動關閉。</p>
<script>new EventSource(location.pathname + '/open').onerror = () => close();</script>
`;

/**
 * A page of K's own that holds a Chrome window open while no tab of the AI is in it: until the AI's first tab
 * is there, and while its last ones close. It keeps one connection to K and closes itself when that ends, so
 * it never outlives its use, not even when K is gone.
 */
export async function openKChromePage({unusedMs = 45000} = {}) {
  const address = `/${randomBytes(16).toString('hex')}`;
  let loaded;
  const open = new Promise(resolve => {
    loaded = resolve;
  });
  const server = createServer((req, res) => {
    if (req.url === address)
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'}).end(PAGE);
    else if (req.url === `${address}/open`) {
      res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store'}).flushHeaders();
      loaded();
    } else res.writeHead(404).end();
  });
  // An open page never keeps K itself running.
  server.unref();
  server.on('connection', socket => socket.unref());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const end = () => {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  };
  const timer = setTimeout(end, unusedMs).unref();
  return {
    url: `http://127.0.0.1:${server.address().port}${address}`,
    // Resolves once the page was let go. One still loading would stay behind as an error page, so it is waited for.
    async close({waitForOpen = true} = {}) {
      if (waitForOpen) await Promise.race([open, delay(3000, undefined, {ref: false})]);
      end();
    }
  };
}
