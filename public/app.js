'use strict';
/**
 * Worker 版中文面板。此文件只调用同源 /api/*，不会直接调用 InstaBox。
 * 配置中的密钥仅在提交设置时发往控制端，状态轮询只读取 has_* 标记。
 * 定时刷新用于显示后台缓存，真实机器操作由 Durable Object 的持久化闹钟推进。
 */
const $ = id => document.getElementById(id);
let latest = null, receivedAt = 0, polling = false;
let toastTimer;
function toast(text, error = false) { const node = $('toast'); node.textContent = text; node.classList.toggle('error', error); node.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => node.hidden = true, 4500); }
/** GET 读取、POST 修改；自定义请求头与后端 Origin 检查共同防止跨站提交。 */
async function request(path, body) {
  const response = await fetch(path, {method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', headers: body === undefined ? {} : {'Content-Type': 'application/json', 'X-Keeper-Request': '1'}, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000)});
  const data = await response.json();
  if (!response.ok) { if (response.status === 401 && !$('login-dialog').open) $('login-dialog').showModal(); throw new Error(data.error || '请求未完成'); }
  return data;
}
function dateText(value) { return value ? new Date(value).toLocaleString('zh-CN', {hour12: false}) : '—'; }
// API 事件保留标准 UTC 时间；仅在展示时转换为查看者本机时区。
function eventMessage(message) {
  return message.replace(/(租约到\s+)(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/g, (match, prefix, value) =>
    Number.isNaN(new Date(value).getTime()) ? match : `${prefix}${dateText(value)}`);
}
function duration(seconds) { if (seconds === null || seconds === undefined) return '—'; return seconds < 60 ? `${Math.max(0, Math.floor(seconds))} 秒` : `${Math.floor(seconds / 60)} 分钟`; }
function setToggle(id, enabled, onLabel = '已开启') { const b = $(id); b.textContent = enabled ? onLabel : '未开启'; b.classList.toggle('off', !enabled); b.setAttribute('aria-pressed', String(enabled)); }
// 在两次服务端轮询之间本地递增/递减计时，避免每秒请求平台或 Worker。
// 这里只负责展示，达到倒计时零点不会从浏览器发出暂停或恢复命令。
function renderClock() {
  if (!latest) return;
  const delta = (Date.now() - receivedAt) / 1000, c = latest.config, m = latest.machine;
  $('elapsed').textContent = duration(latest.elapsed_seconds === null ? null : latest.elapsed_seconds + delta);
  const cooldown = Math.max(0, latest.cooldown_seconds - delta);
  $('next-reset').textContent = latest.rotation ? '正在切换' : cooldown > 0 ? `${duration(cooldown)}后` : !c.enabled || !c.auto_reset ? '未开启' : latest.reset_in_seconds === null ? '无需切换' : `${duration(Math.max(0, latest.reset_in_seconds - delta))}后`;
  $('reset-note').textContent = cooldown > 0 ? '等待平台允许恢复' : latest.rotation ? '期间服务短暂不可用' : '提前暂停，再恢复同一台机器';
  if (latest.lease_expires_at && c.enabled) $('lease-description').textContent = `每 ${duration(c.renew_seconds)}续租 · 当前租约到 ${new Date(latest.lease_expires_at).toLocaleTimeString('zh-CN', {hour12: false})}（本机时间）`;
  else $('lease-description').textContent = '按间隔续租，接近本轮上限前主动切换';
  if (m && latest.phase === 'cooldown') $('state-note').textContent = `平台冷却，剩余 ${duration(cooldown)}`;
}
/** 更新后台快照，使用 textContent 渲染平台名称和日志，避免把外部文本解释为 HTML。 */
function render(data) {
  latest = data; receivedAt = Date.now(); const c = data.config, m = data.machine;
  $('demo-banner').hidden = !data.demo;
  $('subtitle').textContent = m ? `机器 ${m.name} · InstaBox 续租与运行计时管理` : '连接机器 · 自动续租与运行计时管理';
  const phaseNames = {unconfigured: '未配置', auth_error: '密钥待检查', backoff: '等待重试', cooldown: 'cooldown', rotating: '切换中', snapshotting: '快照保存中', stopping: '停止中', restarting: '重启中'};
  $('machine-state').textContent = phaseNames[data.phase] || (m && m.state) || '未连接';
  const running = m && m.state === 'running' && m.runtime && m.runtime.ready && !data.last_error;
  $('status-dot').className = `dot ${running ? 'running' : data.last_error ? 'error' : 'warning'}`;
  $('state-note').textContent = data.last_error || (m ? (m.runtime && m.runtime.ready ? '运行环境已就绪' : '等待平台就绪') : '在设置中填写 API Key 与机器 ID');
  $('run-start').textContent = m && m.runStartedAt ? `起点 ${new Date(m.runStartedAt).toLocaleTimeString('zh-CN', {hour12:false})}` : '以平台实际运行起点为准';
  $('max-run').textContent = !m ? '—' : m.maxRunMinutes === -1 ? '无限制' : Number.isFinite(m.maxRunMinutes) ? `${m.maxRunMinutes} 分钟` : '待确认';
  setToggle('keeper-toggle', c.enabled, data.rotation ? '切换中' : '运行中');
  setToggle('snapshot-toggle', c.snapshots_enabled);
  setToggle('heartbeat-toggle', c.heartbeat_enabled, data.heartbeat === 'error' ? '上报失败' : '已开启');
  const offset = c.timezone_offset_minutes / 60;
  $('snapshot-description').textContent = `每天 ${c.snapshot_hours.join('、')} 点各一次（UTC${offset >= 0 ? '+' : ''}${offset}），最多保留最新 ${c.snapshot_keep} 份自动快照`;
  $('snapshot-last').textContent = data.last_snapshot ? `最近成功：${dateText(data.last_snapshot.at)} · 手工快照始终保留` : '手工快照始终保留；额度不足时安全跳过';
  $('last-reset').textContent = data.last_reset_seconds == null ? '尚无记录' : `${data.last_reset_seconds} 秒`;
  $('heartbeat-description').textContent = data.heartbeat === 'ok' ? `控制端存活 · 最近上报 ${dateText(data.heartbeat_at)}` : data.heartbeat === 'error' ? '上报失败，请检查 Kuma Push URL 与网络连接' : `每 ${duration(c.heartbeat_seconds)}向 Kuma 上报控制端存活状态`;
  $('health-state').textContent = !c.has_health_url ? '未配置' : !data.health ? '等待检测' : data.health.ok ? `可访问 · ${data.health.ms} ms` : '暂时不可访问';
  $('health-state').className = data.health ? data.health.ok ? 'good-text' : 'bad-text' : '';
  $('health-note').textContent = data.health ? `检测时间 ${dateText(data.health.checked_at)}` : '可在设置中添加网站健康检查地址';
  $('updated-at').textContent = data.last_poll_at ? `读取于 ${new Date(data.last_poll_at).toLocaleTimeString('zh-CN', {hour12:false})}` : '等待首次读取';
  const notice = $('notice'); notice.hidden = !!m && !data.last_error && data.phase !== 'auth_error';
  notice.textContent = !m ? '首次使用请先打开设置，填写 InstaBox API Key 和机器 ID。Cloudflare Workers 会在关闭网页后继续执行保活。' : `请求暂未完成：${data.last_error || '请检查 API Key 权限并重新保存设置'}。结果与等待时间会记录在日志中。`;
  const logs = $('logs');
  const signature = JSON.stringify(data.events);
  if (logs.dataset.signature !== signature) {
    logs.dataset.signature = signature; logs.replaceChildren();
    if (!data.events.length) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = '暂无事件，等待下一次续租。'; logs.append(p); }
    for (const e of data.events) { const row = document.createElement('div'); row.className = `log-line ${e.level}`; const t = document.createElement('time'); t.textContent = dateText(e.at); const msg = document.createElement('span'); msg.className = 'log-message'; msg.textContent = eventMessage(e.message); row.append(t, msg); logs.append(row); }
  }
  // 前端禁用冲突按钮改善交互；后端仍独立检查任务与平台状态，不能只依赖按钮禁用。
  const busy = !m || !!data.rotation || !!data.snapshot_job || !!data.recovery || !!data.machine_control || !!m.operationId || data.cooldown_seconds > 0 || !!data.last_error || data.phase === 'auth_error';
  const state = m && m.state;
  $('reset-button').disabled = busy || state !== 'running' || !m.runtime?.ready || m.suspendable === false;
  $('snapshot-button').disabled = busy || state !== 'running';
  $('resume-button').disabled = busy || !['suspended','paused','stopped'].includes(state);
  $('stop-button').disabled = busy || !['running','suspended','paused'].includes(state);
  $('restart-button').disabled = busy || !['running','suspended','paused','stopped'].includes(state);
  $('keeper-toggle').disabled = data.machine_control?.action === 'stop';
  renderClock();
}
// 避免上一轮状态读取未完成时再次请求；会话过期由 request 自动弹出登录框。
async function refresh(showError = false) {
  if (polling) return; polling = true;
  try { render(await request('/api/status')); if ($('login-dialog').open) $('login-dialog').close(); }
  catch (e) { if (showError) toast(e.message, true); }
  finally { polling = false; }
}
// 密钥输入始终清空，“留空保留”通过不提交该字段实现；环境 Secret 不允许在网页覆盖。
function openSettings() {
  if (!latest) return;
  const f = $('settings-form'), c = latest.config;
  f.reset();
  for (const [key, value] of Object.entries(c)) {
    const field = f.elements.namedItem(key); if (!field || key.startsWith('has_')) continue;
    if (field.type === 'checkbox') field.checked = value; else field.value = Array.isArray(value) ? value.join(',') : value;
  }
  f.elements.reset_margin_minutes.value = c.reset_margin_seconds / 60;
  for (const key of ['api_key','kuma_url','health_url']) { f.elements[key].value = ''; f.elements[key].placeholder = c['has_' + key] ? '已设置；留空保留，输入新值可替换' : key === 'api_key' ? '请填写 InstaBox API Key' : '可选，尚未设置'; }
  f.elements.api_key.disabled = c.api_key_from_env;
  $('api-key-note').textContent = c.api_key_from_env ? 'API Key 来自环境变量，在运行环境中修改。' : '使用 InstaBox 后台 API Keys 创建的密钥，不能填写宝塔入口的 _token。';
  $('settings-error').textContent = ''; $('settings-dialog').showModal();
}
async function action(name, extra = {}) { try { await request('/api/action', {action:name,...extra}); toast('操作已提交，请查看事件日志'); setTimeout(() => refresh(), 900); } catch (e) { toast(e.message, true); } }
$('settings-button').addEventListener('click', openSettings);
for (const id of ['close-settings','cancel-settings']) $(id).addEventListener('click', () => $('settings-dialog').close());
$('refresh-button').addEventListener('click', async () => { await action('refresh'); await refresh(true); });
$('reset-button').addEventListener('click', () => { if (confirm('立即暂停并恢复这台机器？网站、数据库和宝塔会短暂不可用，恢复时间无法保证为 10 秒。')) action('reset'); });
$('resume-button').addEventListener('click', () => action('resume'));
$('stop-button').addEventListener('click', () => { if (confirm('停止这台机器并关闭保活？运行中的进程会结束，尚未写入磁盘的数据可能丢失，磁盘文件保留。暂停中的机器会先恢复再关机。之后可点击“恢复机器”重新启动。')) action('stop'); });
$('restart-button').addEventListener('click', () => { if (confirm('重启这台机器？机器会关机后冷启动，运行中的进程会结束，尚未写入磁盘的数据可能丢失，磁盘文件保留。服务需等待开机及应用启动，保活开关保持当前设置。')) action('restart'); });
$('snapshot-button').addEventListener('click', () => { if (confirm('创建在线快照？如果额度已满，会按保留规则清理本工具的旧快照，并保留至少一份可用备份；不会删除手工快照。')) action('snapshot'); });
$('keeper-toggle').addEventListener('click', () => { if (!latest) return; if (!latest.demo && (!latest.config.has_api_key || !latest.config.machine_id)) return openSettings(); action('enabled', {value:!latest.config.enabled}); });
$('snapshot-toggle').addEventListener('click', async () => { if (!latest) return; try { await request('/api/settings', {snapshots_enabled:!latest.config.snapshots_enabled}); toast('自动快照设置已提交'); } catch(e) {toast(e.message,true);} });
$('heartbeat-toggle').addEventListener('click', async () => { if (!latest) return; if (!latest.config.has_kuma_url) return openSettings(); try { await request('/api/settings',{heartbeat_enabled:!latest.config.heartbeat_enabled}); toast('心跳设置已提交'); } catch(e) {toast(e.message,true);} });
// 表单数值显式转换；后端会再次做范围与类型校验。成功响应表示配置已持久化。
$('settings-form').addEventListener('submit', async event => {
  event.preventDefault(); const f = event.currentTarget, cfg = {};
  for (const key of ['poll_seconds','lease_seconds','renew_seconds','snapshot_keep','timezone_offset_minutes','heartbeat_seconds']) cfg[key] = Number(f.elements[key].value);
  cfg.reset_margin_seconds = Number(f.elements.reset_margin_minutes.value) * 60;
  cfg.machine_id = f.elements.machine_id.value.trim();
  cfg.snapshot_hours = f.elements.snapshot_hours.value.split(',').map(x => Number(x.trim()));
  for (const key of ['auto_reset','resume_manual','auto_start']) cfg[key] = f.elements[key].checked;
  for (const key of ['api_key','kuma_url','health_url']) if (f.elements[key].value.trim()) cfg[key] = f.elements[key].value.trim();
  try { await request('/api/settings', cfg); $('settings-dialog').close(); toast('配置已提交；保存结果会显示在事件日志'); setTimeout(() => refresh(), 600); } catch(e) { $('settings-error').textContent = e.message; }
});
$('login-form').addEventListener('submit', async event => { event.preventDefault(); try { await request('/api/session', {token:$('dashboard-token').value.trim()}); $('dashboard-token').value = ''; $('login-dialog').close(); await refresh(true); } catch(e) { $('login-error').textContent = e.message; } });
// 可选 #token 片段不会发送给服务器；换取 Cookie 后立即从地址栏移除。
// 推荐直接输入部署 Secret 登录。HttpOnly Cookie 由浏览器保管，JS 无法读取。
async function init() {
  const fragment = new URLSearchParams(location.hash.slice(1)), token = fragment.get('token');
  if (token) { history.replaceState(null,'',location.pathname); try {await request('/api/session', {token});} catch(e) {toast(e.message,true);} }
  await refresh(); setInterval(() => refresh(), 2500); setInterval(renderClock, 1000);
}
init();
