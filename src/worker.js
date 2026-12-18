import { Keeper } from './keeper.js';

/**
 * Workers 运行时适配层。
 * 外层 Worker 提供静态文件和公开 API 路由；唯一名为 primary 的 Durable Object
 * 负责持久化控制器、串行化命令与后台调度。浏览器关闭后仍由 alarm 唤醒。
 * 每分钟 Cron 只做看门狗，防止某次部署或调度异常导致后续闹钟缺失。
 */
const SECURITY = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
export function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { ...SECURITY, 'Content-Type': 'application/json; charset=utf-8', ...headers } });
}
const encoder = new TextEncoder();
async function digest(value) { return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))); }
// 先哈希为等长字节再比较，避免按原字符串长度或首个不同字符提前返回。
async function equal(a, b) {
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let difference = 0;
  for (let i = 0; i < x.length; i++) difference |= x[i] ^ y[i];
  return difference === 0;
}
// 使用面板 Secret 对会话到期时间做 HMAC；Cookie 不直接保存面板访问密钥。
async function signature(secret, value) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value))), v => v.toString(16).padStart(2, '0')).join('');
}
export async function sessionToken(secret, now = Date.now()) {
  // 会话有效期一天；轮换面板 Secret 后，旧 Cookie 的签名立即失效。
  const expires = Math.floor(now / 1000) + 86400;
  return `${expires}.${await signature(secret, `keeper-session:${expires}`)}`;
}
async function authorized(request, secret) {
  const cookie = request.headers.get('Cookie')?.split(';').map(x => x.trim()).find(x => x.startsWith('keeper_session='))?.slice(15) || '';
  const match = /^(\d{10})\.([a-f0-9]{64})$/.exec(cookie);
  if (!match || Number(match[1]) <= Date.now() / 1000 || Number(match[1]) > Date.now() / 1000 + 86460) return false;
  return equal(match[2], await signature(secret, `keeper-session:${match[1]}`));
}
async function bodyJSON(request) {
  // 不信任 Content-Length：对实际读取的流限制 16 KiB，并拒绝数组、空值和无效 UTF-8。
  // 浏览器请求和直接调用接口的请求遵守同一套限制。
  if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json') throw new Error('仅接受 JSON');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('JSON 请求无效');
  const parts = []; let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 16384) { await reader.cancel(); throw new Error('JSON 请求过大'); }
    parts.push(value);
  }
  const bytes = new Uint8Array(size); let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new Error('JSON 请求无效'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('JSON 请求无效');
  return data;
}

export class KeeperObject {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.queue = Promise.resolve();
    this.keeper = new Keeper(ctx.storage, env);
    // 初始化恢复完成前不接受其他事件，确保首次请求看到完整持久化状态。
    ctx.blockConcurrencyWhile(() => this.keeper.init());
  }
  // DO 的存储输入门不能阻止外部 fetch 等待时发生事件交错。
  // 因此用 Promise 队列锁住整项操作，避免网页命令与 alarm 并发推进同一状态机。
  // 单个任务失败只拒绝它自己的结果，后续任务仍能继续执行。
  exclusive(fn) {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => {});
    return result;
  }
  async schedule() {
    // 最早任务决定下一次 alarm；无配置且无监控时不持续空转。
    const at = this.keeper.nextWake();
    if (at === null) await this.ctx.storage.deleteAlarm(); else await this.ctx.storage.setAlarm(at);
  }
  async wake() {
    // 先保存一分钟后的兜底闹钟，再做网络请求：执行期间实例被终止也有后续唤醒机会。
    await this.ctx.storage.setAlarm(Date.now() + 60000);
    try { await this.keeper.run(); }
    catch {
      this.keeper.state.next_tick_at = this.keeper.clock() + 30;
      await this.keeper.event('内部任务异常；保留操作记录，稍后重试', 'error', 'internal');
    } finally { await this.keeper.save(); await this.schedule(); }
  }
  alarm() { return this.exclusive(() => this.wake()); }
  fetch(request) { return this.exclusive(() => this.handle(request)); }
  async handle(request) {
    const path = new URL(request.url).pathname;
    // 该路径仅允许通过 DO 绑定调用，外层公开 Worker 不转发 /internal/*。
    if (path === '/internal/wake') {
      await this.wake();
      return json({ ok: true });
    }
    const secret = this.env.KEEPER_DASHBOARD_TOKEN;
    if (typeof secret !== 'string' || secret.length < 32 || secret.length > 256) return json({ error: '请先设置 32 到 256 字符的 KEEPER_DASHBOARD_TOKEN Secret' }, 503);
    if (!['GET', 'POST'].includes(request.method)) return json({ error: '不支持此方法' }, 405, { Allow: 'GET, POST' });
    if (request.method === 'POST') {
      // 修改请求要求自定义请求头并校验 Origin，配合 SameSite Cookie 防止跨站操作。
      const origin = request.headers.get('Origin');
      if (request.headers.get('X-Keeper-Request') !== '1' || (origin && origin !== new URL(request.url).origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site') return json({ error: '请求来源无效' }, 403);
    }
    if (path === '/api/session' && request.method === 'POST') {
      // 登录失败计数持久化，防止对象休眠或重建清空限制；不记录用户提交的访问密钥。
      const now = Date.now(), s = this.keeper.state;
      if (!s.login_window || now - s.login_window >= 60000) { s.login_window = now; s.login_failures = 0; }
      if (s.login_failures >= 30) return json({ error: '登录尝试过多，请一分钟后重试' }, 429, { 'Retry-After': '60' });
      let data;
      try { data = await bodyJSON(request); } catch (e) { return json({ error: e.message }, 400); }
      if (typeof data.token !== 'string' || data.token.length > 256 || !await equal(data.token, secret)) {
        s.login_failures++; await this.keeper.save();
        return json({ error: '访问密钥不正确' }, 401);
      }
      const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
      return json({ ok: true }, 200, { 'Set-Cookie': `keeper_session=${await sessionToken(secret)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${secure}` });
    }
    if (!await authorized(request, secret)) return json({ error: '请先输入面板访问密钥' }, 401);
    // 状态查询只读缓存；若发现闹钟缺失则修复，但网页轮询不驱动真实机器操作。
    if (await this.ctx.storage.getAlarm() === null) await this.schedule();
    if (path === '/api/status' && request.method === 'GET') return json(this.keeper.status());
    if (request.method !== 'POST' || !['/api/settings', '/api/action'].includes(path)) return json({ error: '不存在此接口' }, 404);
    let data;
    try { data = await bodyJSON(request); } catch (e) { return json({ error: e.message }, 400); }
    // 保存命令前先装好闹钟，避免“意图已保存但尚未调度”时实例崩溃导致任务搁置。
    await this.ctx.storage.setAlarm(Date.now() + 1000);
    try {
      if (path === '/api/settings') { await this.keeper.updateConfig(data); await this.keeper.event('配置已保存'); }
      else await this.keeper.command(data.action, data.value);
    } catch (e) { await this.schedule(); return json({ error: e.message }, 400); }
    await this.schedule();
    return json({ ok: true });
  }
}

// 所有地域、所有浏览器和 Cron 都访问同一个对象，避免多控制器同时管理一台机器。
// primary 名称必须保持稳定；更改它会创建新的控制器和独立快照所有权标记。
function stub(env) { return env.KEEPER.get(env.KEEPER.idFromName('primary')); }
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/healthz') return json({ ok: true });
    if (path.startsWith('/api/')) return stub(env).fetch(request);
    if (!['GET', 'HEAD'].includes(request.method) || !['/', '/index.html', '/app.js', '/styles.css'].includes(path)) return json({ error: '不存在此页面' }, 404);
    // 静态页面可以公开加载，机器状态与配置只允许已登录会话访问。
    const response = await env.ASSETS.fetch(request);
    const headers = new Headers(response.headers);
    for (const [k, v] of Object.entries(SECURITY)) headers.set(k, v);
    return new Response(response.body, { status: response.status, headers });
  },
  async scheduled(_event, env, ctx) {
    // Cron 是分钟级兜底；暂停恢复的一秒级进度检查由持久化 alarm 完成。
    ctx.waitUntil(stub(env).fetch('https://keeper.internal/internal/wake').then(response => {
      if (!response.ok) throw new Error('Keeper watchdog failed');
    }));
  },
};
