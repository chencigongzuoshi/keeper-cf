/** Windows/Linux 入口。用本地文件与定时器实现 Worker 所需的存储和闹钟接口。 */
import { createServer } from 'node:http';
import { open, mkdir, readFile, rename, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import worker, { KeeperObject, json } from './worker.js';

const directory = resolve(process.env.KEEPER_DATA_DIR || 'data');
const port = Number(process.env.KEEPER_PORT || 8790);
const token = process.env.KEEPER_DASHBOARD_TOKEN;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('KEEPER_PORT 必须在 1 到 65535 之间');
if (!token || token.length < 32 || token.length > 256) throw new Error('请在 .env 中设置 32 到 256 字符的 KEEPER_DASHBOARD_TOKEN');

await mkdir(directory, { recursive: true, mode: 0o700 });
// 排他创建防止两个进程使用同一份任务记录。异常退出留下锁时，需要确认旧进程已结束再清除。
const lockPath = join(directory, 'controller.lock');
const lock = await open(lockPath, 'wx', 0o600).catch(error => {
  if (error.code === 'EEXIST') throw new Error('数据目录已锁定，请检查是否已有控制端运行');
  throw error;
});
const statePath = join(directory, 'keeper.json');
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const origin = 'http://127.0.0.1:' + port;
let timer, alarmAt = null, keeper, ready, closing = false;
let writes = Promise.resolve();
const storage = {
  async get() {
    try { return JSON.parse(await readFile(statePath, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  },
  put(_key, state) {
    // 监控和机器轮询可同时保存。先捕获当前内容，再依次写入同一个临时文件。
    const content = JSON.stringify(state);
    const result = writes.then(async () => {
      // 写入同目录临时文件并同步后再替换，进程中断时仍可读取上一份完整记录。
      const temp = statePath + '.tmp';
      const file = await open(temp, 'w', 0o600);
      try { await file.writeFile(content); await file.sync(); }
      finally { await file.close(); }
      await rename(temp, statePath);
    });
    writes = result.catch(() => {});
    return result;
  },
  async getAlarm() { return alarmAt; },
  async deleteAlarm() { clearTimeout(timer); alarmAt = null; },
  async setAlarm(at) {
    await this.deleteAlarm();
    if (closing) return;
    alarmAt = at;
    timer = setTimeout(() => {
      alarmAt = null;
      // 长退避可能超出 Node 定时器范围，分段等待，确保不提前执行平台请求。
      if (Date.now() < at) return void this.setAlarm(at);
      keeper.alarm().catch(() => {
        console.error('后台任务执行失败，将在一分钟后重试');
        if (alarmAt === null) void this.setAlarm(Date.now() + 60000);
      });
    }, Math.min(2147483647, Math.max(1, Math.ceil(at - Date.now()))));
  },
};

const server = createServer(async (req, res) => {
  try {
    // 固定回环地址与 Host，防止外部域名通过本机浏览器访问管理接口。
    if (![new URL(origin).host, new URL('http://localhost:' + port).host].includes(req.headers.host)) {
      res.writeHead(421).end();
      return;
    }
    const base = 'http://' + req.headers.host;
    const url = new URL(req.url, base);
    if (url.origin !== base || !req.url.startsWith('/')) { res.writeHead(400).end(); return; }
    const request = new Request(url, {
      method: req.method, headers: req.headers,
      ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Readable.toWeb(req), duplex: 'half' }),
    });
    const response = await worker.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body && req.method !== 'HEAD') await pipeline(Readable.fromWeb(response.body), res);
    else res.end();
  } catch {
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"控制端处理请求失败"}');
    else res.destroy();
  }
});
const env = {
  ...process.env,
  KEEPER: { idFromName: name => name, get: () => keeper },
  ASSETS: {
    async fetch(request) {
      // 外层路由已限制公开路径，这里再按固定映射读取，避免把请求路径直接用于文件访问。
      const assets = {
        '/': ['index.html', 'text/html'],
        '/index.html': ['index.html', 'text/html'],
        '/app.js': ['app.js', 'text/javascript'],
        '/styles.css': ['styles.css', 'text/css'],
      };
      const asset = assets[new URL(request.url).pathname];
      if (!asset) return json({ error: '不存在此页面' }, 404);
      return new Response(await readFile(join(publicDir, asset[0])), {
        headers: { 'Content-Type': asset[1] + '; charset=utf-8' },
      });
    },
  },
};

async function shutdown() {
  if (closing) return;
  closing = true;
  await storage.deleteAlarm();
  if (server.listening) await new Promise(resolveClose => server.close(resolveClose));
  if (keeper) await keeper.queue;
  await lock.close();
  await unlink(lockPath);
}
try {
  keeper = new KeeperObject({ storage, blockConcurrencyWhile: fn => { ready = fn(); } }, env);
  await ready;
  await new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', accept);
  });
  // 重建定时器。任务记录和幂等键来自磁盘，浏览器不需要先打开面板。
  await keeper.schedule();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { void shutdown().catch(() => { process.exitCode = 1; }); });
  }
  console.log('InstaBox Keeper 面板：' + origin);
} catch (error) {
  await shutdown();
  throw error;
}
