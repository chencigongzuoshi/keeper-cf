/**
 * InstaBox 保活控制器。
 *
 * 本文件只使用 fetch、URL、Web Crypto 等标准 Web API：部署时运行在 Worker，
 * 测试时运行在 Node.js。它不依赖本地文件系统、常驻线程或 setInterval。
 *
 * 持久化结构为 { config, state }，统一存放在 DO storage 的 keeper 键下。
 * state 中的 rotation / recovery / machine_control / snapshot_job 是可续接任务。
 * 所有具有外部副作用的步骤，必须先保存任务意图和幂等键，再调用平台接口。
 */
export const API_ROOT = 'https://api.instabox.sh';
export const DEFAULTS = Object.freeze({
  machine_id: '', enabled: false, auto_reset: true, resume_manual: false, auto_start: false,
  poll_seconds: 15, lease_seconds: 900, renew_seconds: 300, reset_margin_seconds: 900,
  snapshots_enabled: false, snapshot_hours: [1, 13], timezone_offset_minutes: 480, snapshot_keep: 5,
  heartbeat_enabled: false, heartbeat_seconds: 60, api_key: '', kuma_url: '', health_url: '',
});
// 监控 URL 可能包含令牌，因此与 API Key 一样按密钥处理，不能进入公开状态。
const SECRETS = ['api_key', 'kuma_url', 'health_url'];
const JOBS = ['rotation', 'recovery', 'machine_control', 'snapshot_job'];
const uid = () => crypto.randomUUID().replaceAll('-', '');
export const iso = value => new Date(value * 1000).toISOString();
/** 将带时区的 API 时间转为 Unix 秒；拒绝无时区字符串，避免部署地区改变时间含义。 */
export function stamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value !== 'string' || !/(Z|[+-]\d{2}:\d{2})$/i.test(value)) return 0;
  return Date.parse(value) / 1000 || 0;
}
export function validateConfig(patch) {
  // 对合并后的整份配置做白名单和类型校验，避免布尔值、字符串数字被隐式转换。
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(k => !Object.hasOwn(DEFAULTS, k))) throw new Error('存在未知配置项或配置格式无效');
  const c = { ...DEFAULTS, ...patch };
  for (const [k, v] of Object.entries(DEFAULTS)) if (typeof v === 'boolean' && typeof c[k] !== 'boolean') throw new Error(`${k} 必须是开关值`);
  for (const [k, low, high] of [
    ['poll_seconds', 5, 120], ['lease_seconds', 60, 3600], ['renew_seconds', 15, 1200],
    ['reset_margin_seconds', 120, 3600], ['heartbeat_seconds', 30, 3600], ['snapshot_keep', 1, 50], ['timezone_offset_minutes', -720, 840],
  ]) if (!Number.isInteger(c[k]) || c[k] < low || c[k] > high) throw new Error(`${k} 需要在 ${low} 到 ${high} 之间`);
  // 至少留出一半租约时长处理网络失败，续租间隔不能贴近租约到期点。
  if (c.renew_seconds * 2 > c.lease_seconds) throw new Error('续租间隔不能超过租约时长的一半');
  if (typeof c.machine_id !== 'string' || (c.machine_id && !/^m_[A-Za-z0-9_-]{1,100}$/.test(c.machine_id))) throw new Error('请输入 m_ 开头的机器 ID');
  for (const k of SECRETS) if (typeof c[k] !== 'string' || c[k].length > 4096 || /[\r\n]/.test(c[k])) throw new Error(`${k} 无效`);
  for (const k of ['kuma_url', 'health_url']) if (c[k]) {
    let u;
    try { u = new URL(c[k]); } catch { throw new Error(`${k} 必须是 HTTP(S) 地址`); }
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname || u.username || u.password) throw new Error(`${k} 必须是 HTTP(S) 地址，不能带用户名或密码`);
    if (k === 'kuma_url' && !u.pathname.startsWith('/api/push/')) throw new Error('Kuma 地址需要使用 /api/push/… 推送接口');
  }
  if (!Array.isArray(c.snapshot_hours) || !c.snapshot_hours.length || c.snapshot_hours.length > 24 || c.snapshot_hours.some(h => !Number.isInteger(h) || h < 0 || h > 23)) throw new Error('快照时间填写 0 到 23 的整点，例如 1,13');
  c.snapshot_hours = [...new Set(c.snapshot_hours)].sort((a, b) => a - b);
  return c;
}

/** 只保留平台错误码、HTTP 状态及退避时间，不传递可能含密钥的原始响应或 URL。 */
export class APIError extends Error {
  constructor(code, status = 0, retryAfter = 0) {
    code = /^[a-zA-Z0-9_]{1,80}$/.test(String(code)) ? code : 'api_error';
    super(`${code} (HTTP ${status})`);
    Object.assign(this, { code, status, retryAfter: Math.max(0, Number(retryAfter) || 0) });
  }
  static fromBody(body, status, headers = new Headers(), now = Date.now() / 1000) {
    // Retry-After 支持秒数和 HTTP 日期；响应体也可能给出 retryAfterSeconds，取更晚值。
    const e = body?.error ?? body ?? {};
    const raw = headers.get('Retry-After') || '0';
    const delay = Number.isFinite(Number(raw)) ? Number(raw) : (Date.parse(raw) / 1000 - now || 0);
    return new APIError(e.code ?? 'api_error', status, Math.max(delay, Number(e.retryAfterSeconds) || 0));
  }
}

/** 官方 API 的薄封装；请求根地址固定，API Key 不会发送给用户填写的监控地址。 */
export class InstaBoxAPI {
  constructor(key, fetcher = fetch) { this.key = key; this.fetcher = fetcher; }
  async request(method, path, body, idem, confirm) {
    const headers = { Accept: 'application/json', 'X-API-Key': this.key, 'User-Agent': 'InstaBox-Keeper-Worker/1.0' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idem) headers['Idempotency-Key'] = idem;
    if (confirm) headers['X-Confirm-Delete'] = confirm;
    try {
      // 手动处理重定向：即使平台返回 3xx，也不能把带 API Key 的请求转发到其他域名。
      // 超时只说明客户端没有拿到结果，不代表平台没有执行；重试由持久化任务负责。
      const response = await this.fetcher(API_ROOT + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(20000) });
      const raw = await response.text();
      let data;
      try { data = raw ? JSON.parse(raw) : {}; } catch { if (response.ok) throw new APIError('invalid_response', response.status, 15); data = {}; }
      if (!response.ok) throw APIError.fromBody(data, response.status, response.headers);
      return data;
    } catch (e) { if (e instanceof APIError) throw e; throw new APIError('network_error', 0, 15); }
  }
  machine(id) { return this.request('GET', `/v1/machines/${encodeURIComponent(id)}`); }
  operation(id) { return this.request('GET', `/v1/operations/${encodeURIComponent(id)}`); }
  mutate(id, action, idem) {
    if (!['suspend', 'resume', 'start', 'stop'].includes(action)) throw new Error('未知机器操作');
    return this.request('POST', `/v1/machines/${encodeURIComponent(id)}/${action}`, {}, idem);
  }
  lease(id, lease, seconds) { return this.request('PUT', `/v1/machines/${id}/activity-leases/${lease}`, { ttlSeconds: seconds }); }
  release(id, lease) { return this.request('DELETE', `/v1/machines/${id}/activity-leases/${lease}`); }
  async snapshots() { return (await this.request('GET', '/v1/snapshots')).snapshots; }
  usage(org) { return this.request('GET', `/v1/usage?org=${encodeURIComponent(org)}`); }
  snapshot(id) { return this.request('GET', `/v1/snapshots/${encodeURIComponent(id)}`); }
  createSnapshot(id, name, description, idem) { return this.request('POST', `/v1/machines/${id}/snapshots`, { name, description }, idem); }
  // 平台删除接口同时需要幂等键与 X-Confirm-Delete，避免误删目标。
  deleteSnapshot(id, idem) { return this.request('DELETE', `/v1/snapshots/${encodeURIComponent(id)}`, undefined, idem, id); }
}

/**
 * 单机器控制状态机。
 * 调用方负责串行执行 command / updateConfig / run；Workers 适配层用队列保证这一点。
 * clock、API 和 fetch 均可注入，让测试能模拟时间推进、异步操作与响应丢失。
 */
export class Keeper {
  constructor(storage, env = {}, { clock = () => Date.now() / 1000, api, fetcher = fetch } = {}) {
    Object.assign(this, { storage, env, clock, apiOverride: api, fetcher });
  }
  async init() {
    // 实例休眠、重新部署或进程重启后，继续使用原 controller_id 和未完成任务。
    // 不吞掉损坏配置的异常，避免把尚需恢复的机器当成全新状态。
    const saved = await this.storage.get('keeper');
    this.config = validateConfig(saved?.config ?? {});
    this.state = saved?.state ?? { controller_id: uid().slice(0, 16), events: [] };
    this.state.view ??= { phase: 'unconfigured', last_poll_at: null, last_error: null, heartbeat: 'off' };
    this.state.notices ??= {};
    if (!saved) await this.save();
  }
  // Cloudflare Secret 优先于面板保存值；面板通过 api_key_from_env 提示此时不能编辑密钥。
  cfg() { return { ...this.config, api_key: this.env.INSTABOX_API_KEY?.trim() || this.config.api_key }; }
  get machine() { return this.state.machine; }
  get view() { return this.state.view; }
  busy() { return JOBS.some(k => this.state[k]); }
  async save() { await this.storage.put('keeper', { config: this.config, state: this.state }); }
  async event(message, level = 'info', once) {
    // 同类告警五分钟内只写一次，防止平台冷却或持续故障刷满最近 200 条日志。
    const now = this.clock();
    if (once && now - (this.state.notices[once] ?? -1e9) < 300) return;
    if (once) this.state.notices[once] = now;
    for (const key of SECRETS) if (this.cfg()[key]) message = message.replaceAll(this.cfg()[key], '[已隐藏]');
    this.state.events.push({ at: iso(now), level, message });
    this.state.events = this.state.events.slice(-200);
    await this.save();
  }
  async updateConfig(patch) {
    // 先校验整份新配置，再修改内存和持久化状态，失败不会留下半份配置。
    const next = validateConfig({ ...this.config, ...patch });
    if (patch.enabled === true && this.state.machine_control?.action === 'stop') throw new Error('正在手动停止机器，请完成后再开启保活');
    const changed = next.machine_id !== this.config.machine_id;
    if (changed && this.config.machine_id && (this.config.enabled || this.state.lease_expires_at)) throw new Error('请先关闭保活并等待租约释放，再更换机器');
    if (this.busy() && (changed || next.api_key !== this.config.api_key)) throw new Error('正在处理机器操作或快照，请完成后再更换机器或密钥');
    this.config = next;
    if (changed) for (const k of ['machine', 'last_reset_cycle', 'lease_expires_at', 'last_lease_at', 'last_snapshot_slot', 'manual_snapshot']) delete this.state[k];
    // 保存配置可以解除鉴权阻塞，但不能清除平台冷却或 Retry-After。
    delete this.state.auth_blocked;
    this.state.next_tick_at = 0;
    await this.save();
  }
  status() {
    // 仅公开前端渲染所需的机器字段；不回传 org 信息、监控 URL 或 API Key。
    const c = this.cfg(), now = this.clock(), m = this.machine;
    const config = { ...c, api_key_from_env: !!this.env.INSTABOX_API_KEY?.trim() };
    for (const key of SECRETS) { config[`has_${key}`] = !!config[key]; delete config[key]; }
    const fields = ['id', 'name', 'state', 'free', 'operationId', 'runtime', 'runStartedAt', 'maxRunMinutes', 'cooldownUntil', 'suspendable'];
    const machine = m ? Object.fromEntries(fields.filter(k => Object.hasOwn(m, k)).map(k => [k, m[k]])) : null;
    const elapsed = m && ['running', 'suspending'].includes(m.state) && stamp(m.runStartedAt) ? Math.max(0, now - stamp(m.runStartedAt)) : null;
    // 每轮都用平台实际 maxRunMinutes 计算。短周期提前量最多占本轮 1/4，
    // 避免上限很短时，刚启动就再次切换；-1（无限运行）不安排自动切换。
    const reset = typeof m?.maxRunMinutes === 'number' && m.maxRunMinutes > 0 && elapsed !== null ? Math.max(0, m.maxRunMinutes * 60 - Math.min(c.reset_margin_seconds, m.maxRunMinutes * 15) - elapsed) : null;
    const out = { ...this.view, server_time: now, demo: false, config, machine, elapsed_seconds: elapsed, reset_in_seconds: reset,
      cooldown_seconds: Math.max(0, Math.max(stamp(m?.cooldownUntil), this.state.next_api_at || 0) - now),
      lease_expires_at: this.state.lease_expires_at ?? null, last_reset_seconds: this.state.last_reset_seconds ?? null,
      last_snapshot: this.state.last_snapshot ?? null, events: this.state.events.slice(-100).reverse(), queued_actions: 0 };
    // 任务只公开进度，持久化的幂等键、内部名称和所有权标记不需要传给浏览器。
    for (const k of JOBS) out[k] = this.state[k] ? { action: this.state[k].action, stage: this.state[k].stage, started_at: this.state[k].started_at } : null;
    return structuredClone(out);
  }
  async command(action, value) {
    // 刷新仅让下一次轮询尽快开始，tick 内仍会检查平台要求的退避时间。
    if (action === 'refresh') { this.state.next_tick_at = 0; return this.save(); }
    if (action === 'enabled') {
      if (typeof value !== 'boolean') throw new Error('开关值无效');
      await this.updateConfig({ enabled: value });
      return this.event(value ? '保活已开启' : '保活已关闭；已发出的暂停会先完成恢复');
    }
    const m = this.machine;
    if (!m) throw new Error('请先连接并读取机器状态');
    if (this.busy() || m.operationId) throw new Error('当前有操作进行中，请等待完成');
    if (this.state.auth_blocked) throw new Error('请检查 API Key 权限并重新保存设置');
    if (stamp(m.cooldownUntil) > this.clock() || (this.state.next_api_at || 0) > this.clock()) throw new Error('平台要求等待，倒计时结束后再操作');
    if (action === 'reset') {
      if (m.state !== 'running' || !m.runtime?.ready || m.suspendable === false) throw new Error('机器尚未就绪或不支持暂停');
      await this.beginRotation('手动切换');
    } else if (action === 'resume') {
      if (!['suspended', 'paused', 'stopped'].includes(m.state)) throw new Error('当前状态无需恢复');
      await this.beginRecovery(m.state === 'stopped' ? 'start' : 'resume');
    } else if (action === 'snapshot') {
      if (m.state !== 'running') throw new Error('机器尚未运行');
      this.state.manual_snapshot = true;
    } else if (['stop', 'restart'].includes(action)) {
      // 暂停状态不能直接关机时，先恢复；已停止机器的重启则直接进入 start。
      // stop 显式关闭保活，避免 auto_start 在关机后立即把机器拉起。
      if (!['running', 'suspended', 'paused', 'stopped'].includes(m.state) || (action === 'stop' && m.state === 'stopped')) throw new Error('当前状态无法停止或重启');
      if (action === 'stop') await this.updateConfig({ enabled: false });
      this.state.machine_control = { action, stage: ['suspended', 'paused'].includes(m.state) ? 'resume' : m.state === 'stopped' ? 'start' : 'stop', machine_id: m.id, idem: uid(), started_at: this.clock() };
      await this.event(action === 'stop' ? '手动停止：保活已关闭，准备关机并保留磁盘文件' : '手动重启：准备关机后冷启动，运行中的进程会结束');
    } else throw new Error('未知操作');
    this.state.next_tick_at = 0;
    await this.save();
  }
  async beginRotation(reason) {
    this.state.rotation = { stage: 'pause', cycle: this.machine.runStartedAt, machine_id: this.machine.id, started_at: this.clock(), pause_key: uid(), resume_key: uid() };
    await this.save(); // 必须先持久化，再发送 suspend；否则崩溃后可能遗失恢复责任。
    await this.event(`${reason}：准备暂停并恢复，期间服务会短暂不可用`);
  }
  async beginRecovery(action) {
    this.state.recovery = { action, machine_id: this.machine.id, idem: uid() };
    await this.save();
  }
  async pending(api, job) {
    // 平台返回操作 ID 只代表接受请求；必须等异步操作成功，才能进入下一阶段。
    // 结果未知时复用旧幂等键；只有确认 failed 后才为下一次尝试分配新键。
    if (!job.operation) return false;
    const op = await api.operation(job.operation);
    if (op.state === 'failed') {
      job.operation = null;
      if (job.pause_key) job[job.stage === 'await_pause' ? 'pause_key' : 'resume_key'] = uid(); else job.idem = uid();
      await this.save();
      throw APIError.fromBody(op.error, 409);
    }
    if (op.state !== 'succeeded') return true;
    job.operation = null;
    await this.save();
    return false;
  }
  async rotateStep(api) {
    // pause → await_pause → resume → await_running → 完成。
    // 即使保活中途关闭，也继续处理这个任务，避免把本工具暂停的机器遗留在暂停态。
    const j = this.state.rotation, m = this.machine;
    if (j.machine_id !== m.id) throw new APIError('machine_mismatch');
    this.view.phase = 'rotating';
    if (await this.pending(api, j)) return;
    // runStartedAt 已变化说明恢复已发生，可识别“平台成功但控制端未保存结果”的情况。
    // 仅看到 running 不够，还必须确认 runtime.ready。
    if (m.state === 'running' && m.runtime?.ready && ((m.runStartedAt && m.runStartedAt !== j.cycle) || j.stage === 'await_running')) {
      this.state.last_reset_seconds = Math.round(Math.max(0, this.clock() - j.started_at) * 10) / 10;
      this.state.last_reset_cycle = j.cycle;
      this.state.rotation = null;
      this.state.last_lease_at = 0;
      this.view.phase = 'running';
      return this.event(`暂停恢复完成：状态切换用时 ${this.state.last_reset_seconds} 秒${m.runtime.processesPreserved === false ? '；进程未保留，机器已重新启动' : ''}`);
    }
    if (m.operationId) return;
    if (['suspended', 'paused'].includes(m.state)) {
      j.stage = 'resume'; await this.save();
      const op = await api.mutate(m.id, 'resume', j.resume_key);
      Object.assign(j, { stage: 'await_running', operation: op.id });
      await this.event('恢复请求已接受，等待机器和运行环境就绪');
    } else if (m.state === 'running' && ['pause', 'await_pause'].includes(j.stage)) {
      const op = await api.mutate(m.id, 'suspend', j.pause_key);
      Object.assign(j, { stage: 'await_pause', operation: op.id });
      await this.event('暂停请求已接受，等待实际暂停后再恢复');
    } else if (['stopped', 'error', 'deleted'].includes(m.state)) await this.event('切换中机器意外停止或异常；保留恢复记录，请检查后手动处理', 'error', 'rotation_stopped');
  }
  async recoverStep(api) {
    // 手动恢复、允许的自动恢复和冷启动共用流程；不会把手动暂停默认当成故障。
    const j = this.state.recovery, m = this.machine;
    if (j.machine_id !== m.id) throw new APIError('machine_mismatch');
    if (await this.pending(api, j)) return;
    if (m.state === 'running' && m.runtime?.ready) {
      this.state.recovery = null; this.state.last_lease_at = 0;
      await this.event('机器已恢复并就绪');
    } else if (!m.operationId && ['suspended', 'paused', 'stopped'].includes(m.state)) {
      j.operation = (await api.mutate(m.id, j.action, j.idem)).id;
      await this.save();
    }
  }
  async controlStep(api) {
    // 冷重启独立于暂停恢复：必要时 resume → stop → start，每个阶段拥有自己的幂等键。
    // 进入 start 后不再执行 stop，因此启动完成后的实例重建不会重复关机。
    const j = this.state.machine_control, m = this.machine;
    if (j.machine_id !== m.id) throw new APIError('machine_mismatch');
    this.view.phase = j.action === 'stop' ? 'stopping' : 'restarting';
    if (this.state.lease_expires_at) await this.release(api);
    if (await this.pending(api, j) || m.operationId) return;
    if (j.stage === 'resume' && m.state === 'running' && m.runtime?.ready) { j.stage = 'stop'; j.idem = uid(); await this.save(); }
    if (j.stage === 'stop' && m.state === 'stopped') {
      if (j.action === 'stop') {
        this.state.machine_control = null; this.view.phase = 'stopped';
        return this.event('机器已停止；保活保持关闭，可点击“恢复机器”重新启动');
      }
      j.stage = 'start'; j.idem = uid(); await this.save();
    }
    if (j.stage === 'start' && m.state === 'running' && m.runtime?.ready) {
      this.state.machine_control = null; this.state.last_lease_at = 0; this.view.phase = 'running';
      return this.event(`机器重启完成，运行环境已就绪，用时 ${Math.round(this.clock() - j.started_at)} 秒`);
    }
    const expected = { resume: ['suspended', 'paused'], stop: ['running'], start: ['stopped'] };
    if (expected[j.stage].includes(m.state)) {
      j.operation = (await api.mutate(m.id, j.stage, j.idem)).id;
      await this.event({ resume: '先恢复暂停的机器，等待就绪后关机', stop: '关机请求已接受，等待机器实际停止', start: '启动请求已接受，等待运行环境就绪' }[j.stage]);
    }
  }
  // 必须同时匹配来源机器和本控制端专属标记；相似名称不能证明快照归属。
  owned(s) { return s.sourceMachineId === this.machine.id && s.description === `instabox-keeper:${this.state.controller_id}:${this.machine.id}`; }
  snapshotSlot(c) {
    // 按用户选择的固定 UTC 偏移计算整点时段。仅在该小时内执行，不补做过期时段。
    const d = new Date((this.clock() + c.timezone_offset_minutes * 60) * 1000);
    return c.snapshot_hours.includes(d.getUTCHours()) ? `${d.toISOString().slice(0, 13)}@${c.timezone_offset_minutes}` : null;
  }
  async snapshotStep(api, c) {
    const j = this.state.snapshot_job, m = this.machine;
    if (j) {
      if (j.machine_id !== m.id) throw new APIError('machine_mismatch');
      if (!j.id) {
        // 创建成功但响应丢失时，先查找同归属、同名称的快照，再用原幂等键重试。
        const found = (await api.snapshots()).find(s => this.owned(s) && s.name === j.name);
        j.id = (found || await api.createSnapshot(m.id, j.name, j.description, j.idem)).id;
        await this.save();
      }
      const item = await api.snapshot(j.id);
      if (item.status === 'pending') { this.view.phase = 'snapshotting'; return; }
      if (!['ready', 'failed'].includes(item.status)) throw new APIError('unknown_snapshot_state');
      this.state.snapshot_job = null;
      if (item.status === 'failed') return this.event('在线快照失败，未删除其他可用备份', 'error');
      this.state.last_snapshot = { name: item.name, id: item.id, at: item.createdAt };
      await this.event(`自动快照已就绪：${item.name}`);
      return;
    }
    const slot = c.snapshots_enabled ? this.snapshotSlot(c) : null;
    if (!this.state.manual_snapshot && (!slot || slot === this.state.last_snapshot_slot)) return;
    if (m.state !== 'running' || m.operationId) return;
    // 接近运行上限时，暂停恢复优先于发起新快照；已在保存中的快照仍会继续续租。
    const reset = this.status().reset_in_seconds;
    if (c.enabled && c.auto_reset && reset !== null && reset < 180) return;
    const limits = (await api.usage(m.orgId)).limits;
    const skip = async (msg, tag) => {
      this.state.manual_snapshot = false;
      if (slot) this.state.last_snapshot_slot = slot;
      await this.event(msg, 'warning', tag);
      await this.save();
    };
    if (!limits?.liveSnapshots) return skip('此账户未开放在线快照，跳过；不会为快照停止机器', 'live_snapshots');
    // 快照额度按 org 统计，手工快照同样占额度。额度未知时不能猜测并自动删除。
    const cap = limits.maxSnapshots, unlimited = limits.unlimited?.includes('maxSnapshots');
    if (!unlimited && (!Number.isInteger(cap) || cap <= 0)) return skip('无法确认快照额度，跳过自动清理和创建', 'snapshot_cap');
    const items = (await api.snapshots()).filter(s => s.orgId === m.orgId);
    const own = items.filter(s => this.owned(s)).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id));
    const needed = Math.max(0, own.length - c.snapshot_keep + 1, unlimited ? 0 : items.length - cap + 1);
    // 删除候选按旧到新挑选，pending 不删；无论保留数量是多少，都保护最后一份 ready。
    let ready = own.filter(s => s.status === 'ready').length;
    const removable = own.filter(s => {
      if (!['ready', 'failed'].includes(s.status)) return false;
      if (s.status === 'ready') { if (ready <= 1) return false; ready--; }
      return true;
    });
    if (removable.length < needed) return skip('快照名额不足；保留最后一份自动备份和所有手工快照，本次跳过', 'snapshot_full');
    // 每轮最多删除一份，限制单次 Worker 子请求数量；下一轮重新读取额度再决定是否继续。
    if (needed) {
      const item = removable[0];
      await api.deleteSnapshot(item.id, `delete-${item.id}`);
      return this.event(`清理本工具的旧快照：${item.name}`);
    }
    this.state.snapshot_job = { machine_id: m.id, name: `keeper-${this.state.controller_id.slice(0, 8)}-${Math.floor(this.clock())}-${uid().slice(0, 4)}`, description: `instabox-keeper:${this.state.controller_id}:${m.id}`, idem: uid(), id: null, started_at: this.clock() };
    if (slot) this.state.last_snapshot_slot = slot;
    this.state.manual_snapshot = false;
    await this.save();
    await this.event('开始创建在线快照，等待平台确认就绪');
    await this.snapshotStep(api, c);
  }
  async release(api) {
    // 删除已不存在的租约视为成功，支持“平台已释放，但控制端尚未保存”的重放。
    try { await api.release(this.machine.id, `keeper_${this.state.controller_id}`); } catch (e) { if (!(e instanceof APIError) || e.status !== 404) throw e; }
    this.state.lease_expires_at = null; this.state.last_lease_at = 0;
    await this.event('活动租约已释放');
  }
  async renew(api, c) {
    // 全生命周期复用 keeper_<controller_id>，续租更新同一租约，不会不断堆积新租约。
    if (this.clock() - (this.state.last_lease_at || 0) < c.renew_seconds) return;
    const lease = await api.lease(this.machine.id, `keeper_${this.state.controller_id}`, c.lease_seconds);
    this.state.last_lease_at = this.clock(); this.state.lease_expires_at = lease.expiresAt;
    await this.event(`续租成功：租约到 ${lease.expiresAt}（${c.lease_seconds} 秒）`);
  }
  async tick() {
    // 单轮工作不等待完整生命周期，只推进一个可确认的步骤，再交给闹钟继续。
    // 优先级：平台退避 → 自己的恢复任务 → 停止/重启 → 正在保存的快照 → 常规保活。
    const c = this.cfg(), now = this.clock();
    if (!c.api_key || !c.machine_id) { this.view.phase = 'unconfigured'; return; }
    if (this.state.auth_blocked) { this.view.phase = 'auth_error'; return; }
    if ((this.state.next_api_at || 0) > now) { this.view.phase = 'backoff'; return; }
    const api = this.apiOverride || new InstaBoxAPI(c.api_key, this.fetcher);
    try {
      const m = await api.machine(c.machine_id);
      if (m.id !== c.machine_id) throw new APIError('machine_mismatch');
      this.state.machine = m;
      Object.assign(this.view, { last_poll_at: iso(now), last_error: null, phase: m.state });
      if (stamp(m.cooldownUntil) > now) {
        this.state.next_api_at = stamp(m.cooldownUntil); this.view.phase = 'cooldown';
        return await this.event(`平台冷却中，等待至 ${m.cooldownUntil}`, 'warning', 'cooldown');
      }
      if (this.state.rotation) return await this.rotateStep(api);
      if (this.state.recovery) return await this.recoverStep(api);
      if (this.state.machine_control) return await this.controlStep(api);
      if (!c.enabled && this.state.lease_expires_at) await this.release(api);
      if (this.state.snapshot_job) {
        if (c.enabled && m.state === 'running' && m.runtime?.ready) await this.renew(api, c);
        return await this.snapshotStep(api, c);
      }
      // 平台正执行其他操作时不并发修改，等待下轮读取最终机器状态。
      if (m.operationId || !['running', 'suspended', 'paused', 'stopped'].includes(m.state)) return;
      if (c.enabled && ['suspended', 'paused'].includes(m.state)) {
        if (m.autoSuspendedAt || c.resume_manual) { await this.beginRecovery('resume'); await this.recoverStep(api); }
        else await this.event('检测到手动暂停，保持暂停；可点击“恢复机器”', 'info', 'manual_pause');
        return;
      }
      if (c.enabled && m.state === 'stopped') {
        if (c.auto_start) { await this.beginRecovery('start'); await this.recoverStep(api); }
        return;
      }
      if (m.state !== 'running' || !m.runtime?.ready) return;
      if (c.enabled) {
        if (c.auto_reset && m.suspendable !== false && this.status().reset_in_seconds === 0 && m.runStartedAt !== this.state.last_reset_cycle) {
          await this.beginRotation('接近本轮运行上限'); return await this.rotateStep(api);
        }
        await this.renew(api, c);
      }
      await this.snapshotStep(api, c);
    } catch (e) {
      // 只处理经过脱敏的协议错误；未知内部异常由适配层记录通用告警并重新调度。
      if (!(e instanceof APIError)) throw e;
      if ([401, 403].includes(e.status) || ['invalid_key', 'missing_scope'].includes(e.code)) this.state.auth_blocked = true;
      const delay = Math.max(e.retryAfter, e.code === 'operation_conflict' ? 5 : 30);
      this.state.next_api_at = this.clock() + delay;
      Object.assign(this.view, { last_error: e.message, phase: 'backoff' });
      await this.event(`平台请求未完成：${e.message}；至少等待 ${Math.ceil(delay)} 秒`, 'warning', `api_${e.code}`);
    }
  }
  async heartbeatTick() {
    // 心跳表达 Worker 控制端仍在运行，不能用来声称被管理的网站一定可访问。
    // 此请求不携带 InstaBox API Key，也不会跟随重定向。
    const c = this.cfg(), now = this.clock();
    if (!c.heartbeat_enabled || !c.kuma_url) { this.view.heartbeat = 'off'; return; }
    if (now - (this.state.heartbeat_at || 0) < c.heartbeat_seconds) return;
    this.state.heartbeat_at = now;
    const url = new URL(c.kuma_url);
    url.searchParams.set('status', 'up'); url.searchParams.set('msg', 'InstaBox Keeper Worker controller alive');
    try {
      const response = await this.fetcher(url.href, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
      if (!response.ok || !(await response.json()).ok) throw new Error();
      this.view.heartbeat = 'ok'; this.view.heartbeat_at = iso(now);
    } catch { this.view.heartbeat = 'error'; await this.event('Kuma 心跳发送失败', 'warning', 'heartbeat_error'); }
  }
  async probeTick() {
    // 网站探测与 Kuma 心跳独立，保存状态码是否成功以及延迟，不保存响应内容。
    const c = this.cfg(), now = this.clock();
    if (!c.health_url) { delete this.view.health; return; }
    if (now - (this.state.probe_at || 0) < 15) return;
    this.state.probe_at = now;
    const started = Date.now(); let ok = false;
    try {
      const response = await this.fetcher(c.health_url, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
      ok = response.status >= 200 && response.status < 400;
      await response.body?.cancel();
    } catch { /* 只记录失败状态，异常文本可能包含 URL 中的令牌，不能写入日志。 */ }
    this.view.health = { ok, checked_at: iso(now), ms: Date.now() - started };
  }
  async run() {
    const now = this.clock();
    // 三项工作并行开始，机器 API 慢或退避不会阻止本轮监控请求发出。
    // 等待所有任务收尾后才释放适配层锁，防止异常分支留下仍在修改状态的异步任务。
    const results = await Promise.allSettled([this.heartbeatTick(), this.probeTick(), (async () => {
      if ((this.state.next_tick_at || 0) > now) return;
      await this.tick();
      const fast = this.state.rotation || this.state.recovery || this.state.machine_control;
      this.state.next_tick_at = this.clock() + (fast ? 1 : this.state.snapshot_job || this.state.manual_snapshot ? 3 : this.config.poll_seconds);
    })()]);
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    await this.save();
  }
  nextWake() {
    // 一个 DO 只有一个闹钟：从机器轮询、Kuma 心跳和健康检查中选择最早的到期时间。
    // 有机器任务时不能早于平台 next_api_at；独立监控仍可按自己的间隔继续。
    // 最少延后一秒，避免过去时间触发紧密循环；没有任务就撤销闹钟。
    const now = this.clock(), c = this.cfg(), times = [];
    if (c.machine_id && c.api_key && !this.state.auth_blocked) times.push(Math.max(this.state.next_tick_at || now, this.state.next_api_at || 0));
    if (c.heartbeat_enabled && c.kuma_url) times.push((this.state.heartbeat_at || 0) + c.heartbeat_seconds);
    if (c.health_url) times.push((this.state.probe_at || 0) + 15);
    return times.length ? Math.max(now + 1, Math.min(...times)) * 1000 : null;
  }
}
