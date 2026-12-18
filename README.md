# InstaBox Keeper — Node.js / Cloudflare Workers 版

独立部署目录，包含中文网页面板、活动租约续租、接近运行上限时暂停再恢复、手动停止与冷重启、自动快照、保留策略、Kuma 心跳、网站健康检查和事件日志。新增后端代码附有详细中文注释。

本目录支持 Cloudflare Workers 部署，也支持在 Windows 和 Linux 上直接用 Node.js 运行。

## 在 Windows 或 Linux 上运行

使用 Node.js 22.9 或更新版本。在终端进入本目录，生成面板密钥：

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

新建 `.env`，填写生成的密钥。端口和数据目录可按需修改：

```dotenv
KEEPER_DASHBOARD_TOKEN=替换为刚生成的密钥
KEEPER_PORT=8790
KEEPER_DATA_DIR=./data
```

运行 `npm start`，打开 `http://127.0.0.1:8790` 登录。独立模式只使用 Node.js 内置模块，可直接启动。填写机器 ID 和 API Key 后，关掉网页仍会运行后台任务。电脑需要保持开机且不休眠，按 Ctrl+C 可停止控制端。

配置、日志和未完成任务保存在 `data/keeper.json`，重启时自动接续。意外退出后若提示目录已锁定，先确认旧进程已退出，再删除数据目录里的 `controller.lock` 后启动。默认仅在本机回环地址提供面板。

## 部署

准备 Node.js 22 或以上版本、npm 和自己的 Cloudflare 账户。在本目录执行：

```sh
cd nodejs
npm install
npx wrangler login
```

生成一个随机面板访问密钥，保存到自己的密码管理器：

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

将该值作为 Cloudflare Secret 输入，不要把真实密钥提交到仓库：

```sh
npx wrangler secret put KEEPER_DASHBOARD_TOKEN
```

若 Worker 尚不存在，Wrangler 会询问是否创建，按提示创建即可。然后部署：

```sh
npm run deploy
```

打开终端输出的 `https://instabox-keeper.<你的子域>.workers.dev` 地址，用刚才的面板密钥登录。在“设置”中填写机器 ID 和 InstaBox API Key，保存后查看事件日志，再开启保活、快照或心跳。API Key 基本权限为 `machines:read`、`machines:write`，快照另需 `images:read`、`images:write`、`images:delete`。

如果希望 API Key 仅通过 Cloudflare Secret 管理，可以另外执行：

```sh
npx wrangler secret put INSTABOX_API_KEY
```

此 Secret 优先于面板保存的 API Key，设置后面板会禁用 API Key 输入框。不要在正在进行暂停恢复、停止重启或快照时轮换平台密钥。面板访问密钥支持 32–256 字符，轮换后旧登录会话立即失效。

`wrangler.jsonc` 已包含静态资源、SQLite Durable Object 和每分钟 Cron 配置，不需要手工创建 KV、D1 或填写存储 ID。若要更改 Worker 名称，请在首次部署前修改 `name`，再设置对应 Worker 的 Secret。后续部署保持 Worker 名称、`KeeperObject` 类名和 `primary` 对象名称稳定，才能继续使用原配置、任务记录和快照所有权。

## 本地开发

```sh
cp .dev.vars.example .dev.vars
```

Windows PowerShell 也可以用：

```powershell
Copy-Item .dev.vars.example .dev.vars
```

修改 `.dev.vars` 的面板访问密钥，然后执行：

```sh
npm run dev
```

打开 Wrangler 输出的本地地址登录。本地状态保存在 `.wrangler/`，与线上独立；本地开发会运行同一套真实 API 客户端，填写真实机器和 API Key 后，按钮与定时任务会操作真实机器。纯模拟验证请使用 `npm test`，无需 API Key，也不访问真实平台。

## 验证

```sh
npm run check
npm test
npm run build
```

`build` 是 `wrangler deploy --dry-run`，只验证打包并输出到 `dist/`，不会发布。`package-lock.json` 锁定已验证的依赖，后续可用 `npm ci` 复现安装。

测试覆盖配置校验、租约复用与释放、动态运行上限、异步暂停恢复、实例重建续接、响应丢失、幂等、手动停止与重启、平台退避、快照归属与最后一份备份保护、状态脱敏、登录 Cookie、跨域防护、命令串行化和后台唤醒。未进行真实机器生命周期操作、真实快照创建或删除、真实 Kuma 推送及线上部署验证。

## 后台如何运行

- 外层 Worker 提供 `public/` 中文面板；`/api/*` 转发到唯一的 Durable Object。
- Durable Object 的 SQLite 存储保存配置、控制器 ID、最近 200 条事件以及未完成任务。状态接口展示最近 100 条，不依赖 Worker 内存常驻或本地文件。
- `alarm()` 按下一个任务的到期时间重新唤醒。普通状态轮询默认 15 秒，暂停恢复及冷重启进度默认每秒检查，快照任务每 3 秒检查，心跳默认每 60 秒。
- 每分钟 Cron 是独立看门狗，检查并补上后续唤醒；网页无需保持打开。新配置默认关闭保活和快照，首次配置后才开始连接机器。
- 暂停、恢复、关机、启动和快照创建前先持久化意图与幂等键；实例重建后继续推进。HTTP 请求等待期间也保持命令串行，防止前端操作与后台任务同时修改机器。
- 遇到 `429`、`Retry-After`、`cooldownUntil` 或平台错误会退避。刷新、保存设置或切换保活都不能清除平台要求的等待时间。
- 快照只删除来源机器和专属控制器标记均匹配的旧备份，保护最后一份 ready 自动备份和全部手工备份；额度未知时跳过。原 Python 实例的备份不属于本控制器，不会自动清理。

Durable Objects alarm 是 Cloudflare 的后台唤醒机制，实际触发可能延迟，不能保证秒级准点或固定中断时长。SQLite Durable Objects 支持 Workers Free 和 Paid，轮询、闹钟和状态写入会使用账户额度；具体额度与费用以 Cloudflare 当前控制台为准。参见 [Alarms 文档](https://developers.cloudflare.com/durable-objects/api/alarms/)、[Durable Objects 概览](https://developers.cloudflare.com/durable-objects/) 和 [定价](https://developers.cloudflare.com/durable-objects/platform/pricing/)。

## 登录与数据

面板使用 HMAC 签名的一天期 HttpOnly / SameSite Cookie，HTTPS 下带 Secure。修改配置与执行动作需要同源请求头。密钥不会通过状态接口回传，事件会脱敏，登录失败次数有持久化限制。静态 HTML/CSS/JS 可以公开加载，机器状态和设置需要登录。请使用 HTTPS 的 Workers 地址或自己的 HTTPS 域名。

从面板保存的 API Key、监控 URL 和配置存于该 Worker 的 Durable Object 存储中；`INSTABOX_API_KEY` Secret 可以覆盖面板值。`/healthz` 仅表示 Worker 请求处理正常，不表示机器或网站健康，服务检测请使用面板的独立健康检查。

从 Python 迁移时，请先在旧控制端关闭保活、等待活动租约释放以及正在执行的恢复或快照结束，然后停止旧控制端，再在新面板启用。不会自动导入旧配置、日志或任务，不要让两个控制端同时管理同一机器。

## 文件说明

| 文件 | 用途 |
| --- | --- |
| `src/keeper.js` | API 客户端、配置校验、控制状态机、快照与监控 |
| `src/worker.js` | Worker 路由、登录鉴权、Durable Object、闹钟与 Cron |
| `public/` | 与原功能对应的中文面板，已修改 Worker 相关提示 |
| `wrangler.jsonc` | Worker、静态资源、存储迁移与定时触发配置 |
| `.dev.vars.example` | 本地 Secret 示例，不含真实密钥 |
| `test/keeper.test.js` | 使用假 API 和假存储的 Node.js 测试 |

InstaBox 接口沿用根目录 `reference/openapi.yaml` 中的协议。活动租约不延长平台免费运行上限；暂停恢复能否继续运行、是否保留进程以及冷启动耗时，以平台实际行为为准。
