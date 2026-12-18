import test from 'node:test';
import assert from 'node:assert/strict';
import { APIError, InstaBoxAPI, Keeper, iso, stamp, validateConfig } from '../src/keeper.js';
import worker, { KeeperObject, sessionToken } from '../src/worker.js';

// 模拟 DO 存储：每次读写都复制对象，避免测试意外依赖内存引用而掩盖持久化遗漏。
class Storage {
  data = new Map(); alarm = null;
  async get(k) { return structuredClone(this.data.get(k)); }
  async put(k, v) { this.data.set(k, structuredClone(v)); }
  async getAlarm() { return this.alarm; }
  async setAlarm(at) { this.alarm = at; }
  async deleteAlarm() { this.alarm = null; }
}
// 假平台模拟异步操作和幂等键，不访问真实 InstaBox 或 Kuma。
class FakeAPI {
  constructor(clock) {
    this.clock = clock; this.calls = []; this.items = []; this.ops = new Map(); this.deleted = [];
    this.vm = { id: 'm_test', orgId: 'org_test', name: 'test', state: 'running', runStartedAt: iso(clock() - 1500), maxRunMinutes: 120, suspendable: true, runtime: { ready: true } };
    this.limits = { maxSnapshots: 5, liveSnapshots: true, unlimited: [] };
  }
  async machine() {
    this.calls.push(['get']);
    if (this.failure) { const e = this.failure; this.failure = null; throw e; }
    if (this.transition && this.clock() >= this.transition.at) {
      const p = this.transition;
      this.vm.state = p.target; this.vm.runtime.ready = p.target === 'running'; this.vm.operationId = null;
      if (p.target === 'running') this.vm.runStartedAt = iso(this.clock());
      this.ops.get(p.key).state = 'succeeded'; this.transition = null;
    }
    return structuredClone(this.vm);
  }
  async mutate(id, action, key) {
    this.calls.push([action, key]);
    if (this.ops.has(key)) return structuredClone(this.ops.get(key));
    const op = { id: key, state: 'running' }; this.ops.set(key, op);
    this.vm.state = { suspend: 'suspending', resume: 'resuming', stop: 'stopping', start: 'starting' }[action];
    this.vm.runtime.ready = false; this.vm.operationId = key;
    this.transition = { at: this.clock() + 3, target: { suspend: 'suspended', stop: 'stopped' }[action] || 'running', key };
    if (this.loseAction === action) { this.loseAction = null; throw new APIError('network_error'); }
    return structuredClone(op);
  }
  async operation(id) { return structuredClone(this.ops.get(id)); }
  async lease(id, key, seconds) { this.calls.push(['lease', key]); return { expiresAt: iso(this.clock() + seconds) }; }
  async release() { this.calls.push(['release']); }
  async usage() { return { limits: this.limits }; }
  async snapshots() { return structuredClone(this.items); }
  async snapshot(id) { return structuredClone(this.items.find(s => s.id === id)); }
  async createSnapshot(id, name, description, key) {
    this.calls.push(['snapshot', key]);
    const item = { id: `sn_${key}`, name, description, sourceMachineId: id, orgId: 'org_test', status: 'ready', createdAt: iso(this.clock()) };
    this.items.push(item);
    if (this.loseSnapshot) { this.loseSnapshot = false; throw new APIError('network_error'); }
    return structuredClone(item);
  }
  async deleteSnapshot(id) { this.deleted.push(id); this.items = this.items.filter(s => s.id !== id); }
}
async function fixture(patch = {}, env = {}) {
  let now = Date.parse('2026-12-01T05:00:00Z') / 1000;
  const clock = () => now, storage = new Storage(), api = new FakeAPI(clock);
  const k = new Keeper(storage, env, { clock, api }); await k.init();
  await k.updateConfig({ machine_id: 'm_test', api_key: 'test-secret', enabled: true, ...patch });
  return { k, api, clock, storage, advance: seconds => now += seconds, tick: async (seconds = 0) => { now += seconds; await k.tick(); await k.save(); } };
}
const calls = (f, name) => f.api.calls.filter(x => x[0] === name);

test('配置校验拒绝错误类型、未知字段与无效租约间隔', () => {
  for (const patch of [{ enabled: 1 }, { snapshot_hours: [] }, { poll_seconds: 1 }, { machine_id: 'name' }, { api_key: 'x\ny' }, { lease_seconds: 60, renew_seconds: 40 }, { kuma_url: 'https://test/other' }, { health_url: 'https://user:pass@test' }, { unknown: true }]) assert.throws(() => validateConfig(patch));
  assert.deepEqual(validateConfig({ snapshot_hours: [13, 1, 13] }).snapshot_hours, [1, 13]);
  assert.equal(stamp('2026-12-01T05:00:00'), 0);
});
test('租约固定 ID 且仅按设置间隔续租，关闭时释放', async () => {
  const f = await fixture(); await f.tick(); await f.tick(100); await f.tick(200);
  assert.equal(calls(f, 'lease').length, 2); assert.equal(calls(f, 'lease')[0][1], calls(f, 'lease')[1][1]);
  await f.k.command('enabled', false); await f.tick(); assert.equal(calls(f, 'release').length, 1);
});
test('暂停恢复等待真实异步状态与 runtime.ready，关闭保活后仍完成恢复', async () => {
  const f = await fixture(); f.api.vm.runStartedAt = iso(f.clock() - 106 * 60);
  await f.tick(); assert.equal(f.api.vm.state, 'suspending');
  await f.k.command('enabled', false); await f.tick(1); assert.equal(calls(f, 'resume').length, 0);
  await f.tick(2); assert.equal(calls(f, 'resume').length, 1); assert.ok(f.k.state.rotation);
  await f.tick(3); assert.equal(f.k.state.rotation, null); assert.equal(f.k.state.last_reset_seconds, 6);
});
test('动态上限、无限运行以及短周期的提前量', async () => {
  const f = await fixture(); f.api.vm.runStartedAt = iso(f.clock() - 106 * 60); f.api.vm.maxRunMinutes = 240;
  await f.tick(); assert.equal(calls(f, 'suspend').length, 0);
  f.api.vm.maxRunMinutes = -1; await f.tick(); assert.equal(f.k.status().reset_in_seconds, null);
  f.api.vm.maxRunMinutes = 8; f.api.vm.runStartedAt = iso(f.clock()); await f.tick(); assert.equal(f.k.status().reset_in_seconds, 360);
});
test('隔离实例重建后继续恢复，响应丢失不重复暂停', async () => {
  const f = await fixture(); f.api.vm.runStartedAt = iso(f.clock() - 106 * 60); f.api.loseAction = 'suspend';
  await f.tick(); assert.ok(f.k.state.rotation.pause_key);
  f.advance(31);
  let k = new Keeper(f.storage, {}, { clock: f.clock, api: f.api }); await k.init(); await k.tick(); await k.save();
  f.advance(3); await f.api.machine();
  k = new Keeper(f.storage, {}, { clock: f.clock, api: f.api }); await k.init(); await k.tick();
  assert.equal(k.state.rotation, null); assert.equal(calls(f, 'suspend').length, 1);
});
test('平台确认异步操作失败后换新幂等键，不重放原失败结果', async () => {
  const f = await fixture(); f.api.vm.runStartedAt = iso(f.clock() - 106 * 60); await f.tick();
  const old = f.k.state.rotation.pause_key;
  // 模拟平台暂停失败：机器仍运行，异步操作明确进入 failed，区别于“响应丢失”。
  f.api.transition = null; f.api.vm.state = 'running'; f.api.vm.runtime.ready = true; f.api.vm.operationId = null;
  f.api.ops.set(old, { id: old, state: 'failed', error: { code: 'temporary_error' } });
  await f.tick(); assert.notEqual(f.k.state.rotation.pause_key, old);
  await f.tick(31); assert.equal(calls(f, 'suspend').length, 2); assert.notEqual(calls(f, 'suspend')[1][1], old);
});
test('手动暂停和停止默认不会被自动拉起', async () => {
  const f = await fixture(); f.api.vm.state = 'suspended'; await f.tick(); assert.equal(calls(f, 'resume').length, 0);
  f.api.vm.state = 'stopped'; await f.tick(); assert.equal(calls(f, 'start').length, 0);
  f.api.vm.state = 'suspended'; f.api.vm.autoSuspendedAt = iso(f.clock()); await f.tick(); assert.equal(calls(f, 'resume').length, 1);
});
test('限流退避不能被刷新、保存设置或开关保活清除', async () => {
  const f = await fixture(); f.api.failure = new APIError('rate_limited', 429, 120); await f.tick();
  const count = f.api.calls.length;
  await f.k.command('refresh'); await f.k.updateConfig({ snapshot_keep: 4 }); await f.k.command('enabled', false);
  await f.tick(119); assert.equal(f.api.calls.length, count); await f.tick(1); assert.ok(f.api.calls.length > count);
});
test('平台 cooldown 与无权限错误阻止后续操作', async () => {
  const f = await fixture(); f.api.vm.cooldownUntil = iso(f.clock() + 60); await f.tick();
  await assert.rejects(f.k.command('restart'), /等待/);
  await f.tick(60); f.api.vm.cooldownUntil = null; f.api.failure = new APIError('missing_scope', 403); await f.tick();
  const count = f.api.calls.length; await f.tick(120); assert.equal(f.api.calls.length, count); assert.equal(f.k.view.phase, 'auth_error');
  await f.k.updateConfig({ api_key: 'new-key' }); await f.tick(); assert.ok(f.api.calls.length > count);
});
test('手动停止关闭保活、释放租约，auto_start 不会拉起', async () => {
  const f = await fixture({ auto_start: true }); await f.tick(); await f.k.command('stop');
  await assert.rejects(f.k.command('enabled', true), /停止/);
  await f.tick(); await f.tick(3); await f.tick(30);
  assert.equal(f.k.config.enabled, false); assert.equal(f.k.state.machine_control, null); assert.equal(f.api.vm.state, 'stopped'); assert.equal(calls(f, 'start').length, 0); assert.equal(calls(f, 'release').length, 1);
});
test('暂停机器冷重启：恢复、关机、启动；中途重建不重复关机', async () => {
  const f = await fixture(); f.api.vm.state = 'suspended'; await f.tick(); await f.k.command('restart');
  await f.tick(); await f.tick(3); await f.tick(3);
  assert.equal(f.k.state.machine_control.stage, 'start');
  f.advance(3); await f.api.machine();
  const k = new Keeper(f.storage, {}, { clock: f.clock, api: f.api }); await k.init(); await k.tick();
  assert.equal(k.state.machine_control, null); assert.equal(k.config.enabled, true); assert.equal(calls(f, 'stop').length, 1); assert.equal(calls(f, 'start').length, 1);
});
function snapshot(f, id, owned = true, status = 'ready') {
  return { id, name: id, orgId: 'org_test', sourceMachineId: 'm_test', description: owned ? `instabox-keeper:${f.k.state.controller_id}:m_test` : 'manual', status, createdAt: '2026-11-01T00:00:00Z' };
}
test('快照仅删除自己拥有的旧备份，保留所有手工快照', async () => {
  const f = await fixture({ snapshots_enabled: true });
  f.api.items = [snapshot(f, 'a'), snapshot(f, 'b'), snapshot(f, 'c'), snapshot(f, 'd', false), snapshot(f, 'e', false)];
  await f.tick(); assert.deepEqual(f.api.deleted, ['a']); await f.tick();
  assert.ok(f.k.state.last_snapshot); assert.equal(f.api.items.length, 5);
  await f.tick(); assert.equal(calls(f, 'snapshot').length, 1);
});
test('额度满且只有最后一份 ready 自动备份时跳过，不删除手工备份', async () => {
  const f = await fixture({ snapshots_enabled: true });
  f.api.items = [snapshot(f, 'a'), ...['b', 'c', 'd', 'e'].map(id => snapshot(f, id, false))];
  await f.tick(); assert.equal(f.api.deleted.length, 0); assert.equal(calls(f, 'snapshot').length, 0);
});
test('不支持在线快照、未知额度都跳过创建和清理', async () => {
  const f = await fixture({ snapshots_enabled: true }); f.api.limits.liveSnapshots = false; await f.tick(); assert.equal(calls(f, 'snapshot').length, 0);
  f.api.limits.liveSnapshots = true; delete f.api.limits.maxSnapshots; delete f.k.state.last_snapshot_slot;
  await f.tick(); assert.equal(calls(f, 'snapshot').length, 0); assert.equal(f.api.deleted.length, 0);
});
test('未知快照状态保留任务并退避，明确 failed 不会报告成功', async () => {
  const f = await fixture({ snapshots_enabled: true });
  const original = f.api.createSnapshot.bind(f.api);
  f.api.createSnapshot = async (...args) => { const item = await original(...args); f.api.items[0].status = 'unexpected'; return item; };
  await f.tick(); assert.ok(f.k.state.snapshot_job); assert.equal(f.k.state.last_snapshot, undefined); assert.equal(f.k.view.phase, 'backoff');
  f.api.items[0].status = 'failed'; await f.tick(31);
  assert.equal(f.k.state.snapshot_job, null); assert.equal(f.k.state.last_snapshot, undefined); assert.equal(f.api.deleted.length, 0);
});
test('快照创建响应丢失后按名称和归属找回，不重复创建；记录跨实例保留', async () => {
  const f = await fixture({ snapshots_enabled: true }); f.api.loseSnapshot = true; await f.tick();
  assert.ok(f.k.state.snapshot_job); f.advance(31);
  const k = new Keeper(f.storage, {}, { clock: f.clock, api: f.api }); await k.init(); await k.tick();
  assert.ok(k.state.last_snapshot); assert.equal(calls(f, 'snapshot').length, 1);
});
test('快照等待中仍续租，错过整个计划小时不补做', async () => {
  const f = await fixture({ snapshots_enabled: true });
  const original = f.api.createSnapshot.bind(f.api);
  f.api.createSnapshot = async (...args) => { const item = await original(...args); f.api.items[0].status = 'pending'; return item; };
  await f.tick(); await f.tick(301); assert.equal(calls(f, 'lease').length, 2); assert.equal(f.k.view.phase, 'snapshotting');
  const other = await fixture({ snapshots_enabled: true }); other.advance(3600); await other.tick(); assert.equal(calls(other, 'snapshot').length, 0);
});
test('状态接口隐藏密钥、敏感 URL、幂等键，事件会脱敏', async () => {
  const f = await fixture({ health_url: 'https://example.com/secret-health', kuma_url: 'https://example.com/api/push/secret-push' }); await f.tick();
  await f.k.event('test-secret https://example.com/secret-health https://example.com/api/push/secret-push');
  const out = JSON.stringify(f.k.status());
  for (const secret of ['test-secret', 'secret-health', 'secret-push', 'org_test']) assert.equal(out.includes(secret), false);
  assert.equal(f.k.status().config.has_api_key, true);
  await f.k.command('reset'); assert.equal(JSON.stringify(f.k.status()).includes(f.k.state.rotation.pause_key), false);
});
test('更换机器需要先释放租约，正在处理任务时不能换机器或密钥', async () => {
  const f = await fixture(); await f.tick(); await assert.rejects(f.k.updateConfig({ machine_id: 'm_other' }), /关闭保活/);
  await f.k.command('enabled', false); await f.tick(); await f.k.command('reset');
  await assert.rejects(f.k.updateConfig({ api_key: 'new' }), /操作或快照/);
});
test('API 协议使用官方地址、鉴权、幂等、删除确认，禁止自动重定向', async () => {
  const requests = [];
  const api = new InstaBoxAPI('api-secret', async (url, init) => { requests.push({ url, init }); return Response.json({}); });
  await api.mutate('m_test', 'stop', 'idem'); await api.deleteSnapshot('sn_test', 'delete-key');
  assert.equal(requests[0].url, 'https://api.instabox.sh/v1/machines/m_test/stop');
  assert.equal(requests[0].init.headers['X-API-Key'], 'api-secret'); assert.equal(requests[0].init.headers['Idempotency-Key'], 'idem'); assert.equal(requests[0].init.redirect, 'manual');
  assert.equal(requests[1].init.headers['X-Confirm-Delete'], 'sn_test');
  const redirect = new InstaBoxAPI('secret', async () => new Response('', { status: 302, headers: { Location: 'https://other/' } }));
  await assert.rejects(redirect.machine('m_test'), e => e instanceof APIError && e.status === 302);
  assert.equal(APIError.fromBody({ error: { code: 'rate_limited', retryAfterSeconds: 90 } }, 429, new Headers({ 'Retry-After': '120' })).retryAfter, 120);
});
test('监控请求不包含平台密钥，机器 API 阻塞时监控仍开始执行', async () => {
  const f = await fixture({ health_url: 'https://health.test/', kuma_url: 'https://kuma.test/api/push/id', heartbeat_enabled: true });
  const sent = []; let unblock;
  f.api.machine = () => new Promise(resolve => { unblock = () => resolve(structuredClone(f.api.vm)); });
  f.k.fetcher = async (url, init) => { sent.push({ url, init }); return Response.json({ ok: true }); };
  const running = f.k.run(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 2); assert.equal(JSON.stringify(sent).includes('test-secret'), false);
  unblock(); await running; assert.equal(f.k.view.heartbeat, 'ok'); assert.ok(f.k.nextWake() > f.clock() * 1000);
});

const SECRET = 'a-test-dashboard-token-with-32-characters';
async function objectFixture(env = { KEEPER_DASHBOARD_TOKEN: SECRET }) {
  const storage = new Storage(); let ready;
  const ctx = { storage, blockConcurrencyWhile: fn => { ready = fn(); } };
  const obj = new KeeperObject(ctx, env); await ready;
  const req = (path, data, cookie, extra = {}) => new Request(`https://keeper.test${path}`, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'X-Keeper-Request': '1', Origin: 'https://keeper.test' }), ...(cookie ? { Cookie: cookie } : {}), ...extra },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return { obj, storage, req };
}
test('登录、签名 HttpOnly Cookie、状态鉴权、跨域与请求大小限制', async () => {
  const f = await objectFixture();
  assert.equal((await f.obj.fetch(f.req('/api/status'))).status, 401);
  assert.equal((await f.obj.fetch(f.req('/api/session', { token: 'wrong' }))).status, 401);
  const login = await f.obj.fetch(f.req('/api/session', { token: SECRET }));
  assert.equal(login.status, 200);
  const header = login.headers.get('Set-Cookie'), cookie = header.split(';')[0];
  assert.match(header, /HttpOnly/); assert.match(header, /Secure/); assert.equal(header.includes(SECRET), false);
  assert.equal((await f.obj.fetch(f.req('/api/status', undefined, cookie))).status, 200);
  assert.equal((await f.obj.fetch(f.req('/api/settings', { enabled: true }, cookie, { Origin: 'https://evil.test' }))).status, 403);
  assert.equal((await f.obj.fetch(f.req('/api/settings', { api_key: 'x'.repeat(17000) }, cookie))).status, 400);
  assert.equal((await f.obj.fetch(f.req('/api/action', { action: 'unknown' }, cookie))).status, 400);
});
test('未设置面板 Secret 时拒绝服务，过期及其他密钥签名的会话失效', async () => {
  const f = await objectFixture({}); assert.equal((await f.obj.fetch(f.req('/api/status'))).status, 503);
  const g = await objectFixture();
  for (const token of [await sessionToken(SECRET, Date.now() - 86401000), await sessionToken('other-token')]) assert.equal((await g.obj.fetch(g.req('/api/status', undefined, `keeper_session=${token}`))).status, 401);
});
test('DO 序列化网络等待期间的操作，异常后队列仍可继续', async () => {
  const f = await objectFixture(); const seen = []; let release;
  const a = f.obj.exclusive(async () => { seen.push('first'); await new Promise(resolve => { release = resolve; }); seen.push('done'); });
  const b = f.obj.exclusive(async () => seen.push('second'));
  await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(seen, ['first']); release(); await Promise.all([a, b]); assert.deepEqual(seen, ['first', 'done', 'second']);
  await assert.rejects(f.obj.exclusive(() => { throw new Error(); })); await f.obj.exclusive(() => seen.push('third')); assert.equal(seen.at(-1), 'third');
});
test('闹钟在任务异常后继续调度，Cron 独立唤醒且内部入口不公开', async () => {
  const f = await objectFixture();
  await f.obj.keeper.updateConfig({ machine_id: 'm_test', api_key: 'fake' });
  f.obj.keeper.run = async () => { throw new Error('sensitive-url'); };
  await f.obj.alarm(); assert.ok(f.storage.alarm > Date.now()); assert.equal(JSON.stringify(f.obj.keeper.status()).includes('sensitive-url'), false);
  const wakeRequests = [], waits = [];
  await worker.scheduled({}, { KEEPER: { idFromName: name => name, get: () => ({ fetch: async url => { wakeRequests.push(url); return Response.json({ ok: true }); } }) } }, { waitUntil: promise => waits.push(promise) });
  await Promise.all(waits); assert.equal(wakeRequests.length, 1);
  assert.equal((await worker.fetch(new Request('https://keeper.test/internal/wake'), {})).status, 404);
});
