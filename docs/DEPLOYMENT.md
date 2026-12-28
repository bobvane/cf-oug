# CF-OUG 部署教程（从零开始，逐步操作）

本教程面向**不熟悉编程的项目所有者**，按步骤带你把 CF-OUG 搭到 Cloudflare 上并做首次验证。

> **重要前提**：本项目已完成本地开发与 35/35 自动化测试，但**尚未完成独立的 Cloudflare 非生产平台计量门禁验证**（失败 batch 实际写行计量、PBKDF2 CPU、初始预算复核）。因此请**先建独立测试环境验证，不要直接绑定到生产域名或承载真实用户流量**。本文档不宣称项目已具备生产环境额度保护能力。

对应冻结架构：`docs/ARCHITECTURE.md` v1.25（提交 `6f752ba`）。

---

## 第一部分：部署前准备

### 需要准备什么

| 项目 | 说明 | 是否必须 |
|---|---|---|
| GitHub 账号 | 访问本仓库、下载或复制 `dist/worker.js` | 必须 |
| Cloudflare 账号 | 创建 Worker 与 D1 数据库 | 必须 |
| 一个域名及其 DNS 管理权限 | 该域名需已添加到 Cloudflare 且状态为 Active（例如 `bobvane.top`） | 绑定自定义域名时必须 |
| 本地电脑的 Node.js 24 | 用于生成管理员密码哈希；仅本地使用 | 必须（仅初始化管理员时） |
| 一个密码管理器 | 保存生成的随机密钥和管理员密码 | 强烈建议 |

### 费用说明

- **可以全程使用 Cloudflare Free 计划**：Workers Free + D1 Free 足够搭建测试环境并做验证，**不需要购买 Workers Paid**。
- **域名本身需要你已拥有并付费注册**；把域名接入 Cloudflare 不额外收费。
- 若未来流量增长超出免费额度，可升级 Workers Paid（以 Cloudflare 官网当前价格为准）。

### Free 计划限制与未验证事项（务必先了解）

- Workers Free：100,000 请求/天（账户共享，UTC 00:00 重置）、约 10 ms CPU/请求、50 次外部子请求/请求、50 次 Cache API 调用/请求。
- D1 Free：5,000,000 读行/天、100,000 写行/天、单库 500 MB。
- **没有实时账户额度 API**：Worker 无法读取今天还剩多少免费额度；内部预算只是保守估计，不能保证在 Cloudflare 平台额度耗尽前先触发，必须配合 Cloudflare Dashboard 用量监控。
- 本项目初始内部预算：`worker_daily_request_cap = 20000`、`d1_daily_write_budget = 50000`、`daily_byte_cap = 5368709120`（5 GiB）。这些是**初始建议，不是已验证的安全阈值**。
- **未完成门禁**：失败 batch 的 Cloudflare 平台 Rows written 实测、40,000 行缓冲假设、PBKDF2 100,000 次迭代在 Free 10 ms CPU 下的可用性，均需在独立非生产 Worker/D1 环境验证。

---

## 第二部分：创建 D1 数据库

> **⭐ 普通用户请优先使用「Dashboard 五步初始化」**：只靠浏览器、不需要 Node.js/npm/Wrangler/命令行，也避免一次性粘贴完整 SQL 时可能出现的 `No SQL statements detected`。
> 👉 **完整逐步图文说明见：[docs/D1-DASHBOARD-SETUP.md](D1-DASHBOARD-SETUP.md)**（五个独立 SQL 文件，按顺序 1→2→3→4→5 执行，附每步 GitHub Raw 链接、失败处理与最终验证 SQL）。

### 方式 A（推荐）：Dashboard 图形界面五步初始化

1. 登录 Cloudflare Dashboard，在左侧菜单进入 **Workers & Pages** → **D1**（不同界面版本可能显示为「D1 SQL Database」）。
2. 点击 **Create database**（创建数据库）。
3. 填写数据库名称，例如 `cf-oug-test`（**独立测试环境请用带 `-test` 的名字，避免误用生产库**）。
4. 点击创建，进入数据库详情页并打开 **Console**（SQL 控制台）。
5. 按 **[docs/D1-DASHBOARD-SETUP.md](D1-DASHBOARD-SETUP.md)** 中的第 1 步到第 5 步，依次执行 `migrations/dashboard/01_core_tables.sql` ～ `05_initial_settings.sql`，每步确认无报错再进入下一步。
6. 五步完成后按说明书执行最终验证 SQL，应看到 **12 张业务表 + 3 个显式索引**，且 `settings` 表有 1 行初始化记录。

### 方式 B（备选）：原始完整迁移文件

若你使用自动化迁移工具，或确认 Dashboard Console 可以一次执行完整迁移，可执行 `migrations/0001_init.sql`（与 `src/data/schema.sql` 完全一致）。这是**原始迁移基准**，也是 Dashboard 五个 SQL 文件的核对来源；两者最终数据库结构与初始化数据完全相同，由自动化测试 `tests/migrations.test.js` 持续保证一致。普通用户若粘贴该文件时遇到 `No SQL statements detected`，请改用上面的方式 A，不要反复重试。

**快速核对（方式 A / B 通用）**：

```sql
SELECT id, protocol_version, api_version, worker_daily_request_cap, d1_daily_write_budget FROM settings WHERE id=1;
```

应返回 1 行，`protocol_version` 为 `v1`，`worker_daily_request_cap` 为 `20000`。更完整的结果核对见 [docs/D1-DASHBOARD-SETUP.md](D1-DASHBOARD-SETUP.md) 第五部分。

---

## 第三部分：创建 Worker

1. 在 Cloudflare Dashboard 左侧进入 **Workers & Pages** → **Create**（创建）→ **Create Worker**（创建 Worker）。
2. 给 Worker 起一个测试名称，例如 `cf-oug-test`（**不要直接使用生产名称**），点击 Deploy 创建初始模板（默认会生成 "Hello World" 代码）。
3. 进入该 Worker 详情页，点击 **Edit code**（编辑代码）打开在线编辑器。
4. 打开本仓库的构建产物 **`dist/worker.js`**（这是已编译好的单文件，约 107 KB，零外部依赖），全选复制其**完整内容**。
5. 在 Dashboard 在线编辑器中**全选删除原有 Hello World 代码**，粘贴 `dist/worker.js` 的全部内容。
6. 点击 **Save and Deploy**（保存并部署）。
7. **如何确认成功**：部署状态显示成功（Deployed / Active），没有编译错误。

> 注意：Dashboard 的在线预览（Quick Editor 预览）不产生真实 Cache API 缓存效果，缓存行为要在绑定自定义域名后的真实请求中验证。

---

## 第四部分：配置 D1 Binding

源码读取 D1 时使用的绑定变量名固定为 **`DB`**，必须与 Dashboard 中填写的名称完全一致，否则会返回 503（`D1 binding DB missing`）。

1. 进入刚创建的 Worker 详情页 → **Settings**（设置）→ **Variables & Secrets**（变量与密钥）。
2. 找到 **Bindings**（绑定）区域，点击 **Add binding**（添加绑定）→ 选择 **D1 database**。
3. 在 **Variable name**（变量名）中填写：`DB`（大小写完全一致）。
4. 在 **D1 database** 下拉框中选择第二部分创建的数据库（如 `cf-oug-test`）。
5. 点击 **Save and Deploy**（保存并部署）。
6. **如何确认生效**：回到 Variables & Secrets 页面，能看到 `DB` 绑定到目标数据库；随后访问 `https://<你的测试 Worker 域名>/v1/status` 应返回 JSON（而不是 503）。

> 如果暂时还没有绑定 Secrets，某些管理功能会报错；第五部分完成后再验证管理登录。

---

## 第五部分：配置 Secrets（密钥）

> **绝对不要把真实密钥写进公开仓库、文档或聊天记录。** 以下所有值都在 Dashboard 中填写，并保存在自己的密码管理器里。

### 各变量用途

| 变量名 | 是否必须 | 用途 |
|---|---|---|
| `TOKEN_SECRET` | **必须** | 签发与校验客户端短期 HMAC 令牌 |
| `SESSION_SECRET` | **必须** | 签发与校验管理员 Session Cookie |
| `IP_HASH_SECRET` | **必须** | 访问日志中 IP 的哈希密钥（不保存明文 IP） |
| `GITHUB_TOKEN` | 可选 | 管理端「从 GitHub 导入最新 Release」时用于调用 GitHub API；不填也能手动填写更新清单 |

### 如何生成安全随机值

在本地终端（macOS/Linux）执行下面命令，每个变量生成一次不同的 64 位十六进制字符串：

```bash
openssl rand -hex 32
```

如果没有 `openssl`，也可以用 Node.js 24 执行：

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

把每次输出分别复制到密码管理器，命名为 `TOKEN_SECRET`、`SESSION_SECRET`、`IP_HASH_SECRET`（**不要复用同一个值**）。

### 在 Dashboard 中填写

1. 进入 Worker → **Settings** → **Variables & Secrets**。
2. 在 **Secrets** 区域点击 **Add secret**（添加密钥）。
3. 输入变量名 `TOKEN_SECRET`，在 Value 中粘贴对应随机值，点击 **Add secret**。
4. 重复第 3 步，依次添加 `SESSION_SECRET`、`IP_HASH_SECRET`。
5. 如需要导入 Release 功能，再添加 `GITHUB_TOKEN`（填写你自己的 GitHub Personal Access Token，仅具有公开仓库只读权限即可）。
6. 点击 **Save and Deploy**（如界面提示需要重新部署）。
7. **如何确认生效**：Secrets 列表显示 3 个（或 4 个）名称，值被隐藏；访问 `/v1/auth/token` 不再因缺少密钥报错。

### 初始化管理员密码（唯一权威在 D1）

管理员密码**不使用环境变量**，只保存在 D1 的 `admin` 表中。

1. 在本地终端进入本仓库目录，执行（把尖括号替换成你自己的强密码，至少 12 位）：
   ```bash
   node scripts/hash-password.mjs '<你的强密码，至少12位>'
   ```
   脚本会输出一行 `pbkdf2$100000$...$...` 格式的哈希字符串。
2. 复制这整行哈希。
3. 回到 Cloudflare Dashboard → D1 → 你的数据库 → **Console**，执行（把 `<粘贴哈希>` 替换为上一步输出）：
   ```sql
   INSERT INTO admin (id, password_hash, password_epoch, updated_at)
   VALUES (1, '<粘贴哈希>', 1, 0);
   ```
4. **如何确认成功**：执行无报错，再执行 `SELECT id, password_epoch FROM admin WHERE id=1;` 应返回 1 行。

> 安全提示：之后改密请直接在管理面板「修改密码」中操作，改密会使旧 Session 立即失效；不要在公开仓库或聊天中粘贴真实哈希。

---

## 第六部分：配置域名和 WAF

### 域名前置条件

- 你的域名（如 `bobvane.top`）必须已经添加到 Cloudflare，且 DNS 状态为 **Active**。
- 绑定自定义域名时，Cloudflare 会自动提示添加/检查 CNAME 记录；按提示确认即可（不要关闭代理状态）。
- 本项目预定服务域名为 `gh.bobvane.top`。**测试阶段可以先只使用 Cloudflare 自动分配的 `*.workers.dev` 地址验证，不必提前绑定生产域名。**

### 绑定 Custom Domain

1. 进入 Worker → **Settings** → **Domains & Routes** → **Custom domains** → **Add custom domain**。
2. 填写完整域名，例如 `gh.bobvane.top`。
3. 按页面提示完成 DNS 验证，等待状态变为 Active。
4. **如何确认成功**：浏览器访问 `https://gh.bobvane.top/healthz` 显示 `ok`。

### WAF 速率限制规则（硬前置）

Cloudflare Free 的速率限制规则按规则配置的 **Characteristics** 组合分别计数，并自动包含 `cf.colo.id`；主要按 IP 统计，**不是全站共享的全局上限**。因此它只能提高滥用成本，不能当作全站每日硬上限。

在 Cloudflare Dashboard → **Security（安全性）** → **WAF** → **Rate limiting rules**（速率限制规则）中创建规则。按架构 §9 建议配置如下（若你的界面字段名略有差异，以 Cloudflare 当前文档为准；规则数量和可用字段以实际计划为准）：

| 规则名称 | 匹配表达式（Expression） | Characteristics | 窗口 / Requests per period | Mitigation timeout | 动作 |
|---|---|---|---|---|---|
| 全站基线 | `http.host eq "gh.bobvane.top"` | `cf.colo.id, ip.src` | 1 min / 60 | 60 s | Block |
| 健康检查 | `http.request.uri.path eq "/healthz"` | `cf.colo.id, ip.src` | 1 min / 10 | 60 s | Block |
| 公开状态/更新 | `http.request.uri.path eq "/v1/status" or http.request.uri.path eq "/v1/update"` | `cf.colo.id, ip.src` | 1 min / 60 | 60 s | Block |
| 管理入口 | `http.request.uri.path starts_with "/admin/"` | `cf.colo.id, ip.src` | 1 min / 30 | 300 s | Block |
| 管理员登录 | `http.request.method eq "POST" and http.request.uri.path eq "/admin/login"` | `cf.colo.id, ip.src` | 1 min / 10 | 600 s | Block |

- **管理员登录规则必须优先于通用 `/admin/` 规则**，避免被较宽的规则覆盖。
- 创建后确认规则状态为 Enabled（已启用）。
- 除了 WAF，还必须在 Cloudflare Dashboard 定期查看 Workers 与 D1 的用量曲线（见第八部分）。

---

## 第七部分：首次启动与验证

以下验证都针对**你的独立测试环境**，不要对生产域名或生产数据库做测试。

### 1. 确认 Worker 正常响应

浏览器打开：

```
https://<你的测试地址>/healthz
```

应看到纯文本 `ok`。这个接口不访问 D1，也不计入内部请求预算。

再打开：

```
https://<你的测试地址>/v1/status
```

应看到类似 JSON：

```json
{"protocol_version":"v1","api_version":"2026-12-28","downloads_paused":false,"circuit_open":false,"server_time":...}
```

能看到这段 JSON，说明 Worker 与 D1 Binding `DB` 已连通。

### 2. 测试短期令牌申请

在终端执行（把地址换成你的测试地址）：

```bash
curl -s -X POST https://<你的测试地址>/v1/auth/token \
  -H 'content-type: application/json' \
  -d '{"scope":"update"}'
```

应返回 `{"token":"...","expires_in":300,"scope":"update"}`。复制返回的 token 备用（短期有效，过期重新申请即可）。

### 3. 验证管理员登录与面板

1. 浏览器打开 `https://<你的测试地址>/admin/login`，应看到「管理员登录」表单。
2. 输入第五部分设置的管理员密码，点击「登录」。
3. 成功后跳转到 `/admin/dashboard`，能看到「CF-OUG 管理面板」、状态、仓库白名单、下载保护设置、更新清单、维护、AI Agent 指南和访问日志区块。
4. 如果打不开或提示 CSRF 错误，请确认浏览器没有禁用 Cookie，且是通过 HTTPS 访问（登录 Cookie 要求 `Secure`）。

### 4. 验证仓库白名单

1. 在管理面板「仓库白名单」输入一个你有权访问的公开仓库，例如 Owner 填 `octocat`、Repo 填 `Hello-World`，点击「添加仓库」。
2. 页面刷新后，表格里应出现 `octocat/hello-world`，启用状态为 `1`。
3. 点击「切换」可启停该仓库。不需要时可再次点击「切换」禁用。
4. 将你真正要加速的仓库添加进去；**未加入白名单的仓库一律拒绝代理**。

### 5. 测试更新检查与下载（含 Range）

1. 在管理面板「更新清单」填写一条真实存在的 Release 信息：`owner`、`repo`、`channel`（如 `stable`）、`version`、`versionCode`（整数）、`tag`、`asset_name`、`sha256`（下载文件的 SHA-256，64 位十六进制）、`release_notes`，点击「保存清单」。
   - 不知道 sha256 时，可在本地下载该文件后执行 `shasum -a 256 <文件名>`（macOS/Linux）获取。
2. 用第 2 步的 `update` 令牌请求更新检查：
   ```bash
   curl -s -H 'Authorization: Bearer <上一步的token>' \
     'https://<你的测试地址>/v1/update?owner=octocat&repo=Hello-World&channel=stable'
   ```
   应返回你填入的版本信息与 `downloadUrl`（其中 tag 为 base64url 编码）。
3. 用 `downloadUrl` 中的 `owner/repo/tag/asset` 申请对应 `asset:...` 范围的令牌，然后测试完整下载与断点续传：
   ```bash
   # 申请资产下载令牌（scope 与 downloadUrl 的 owner/repo/tag/asset 对应）
   curl -s -X POST https://<你的测试地址>/v1/auth/token \
     -H 'content-type: application/json' \
     -d '{"scope":"asset:octocat/hello-world/v1.0.0/Hello-World.zip"}'

   # 完整下载（HEAD 查看响应头）
   curl -I -H 'Authorization: Bearer <资产token>' 'https://<你的测试地址>/v1/download/...'

   # Range 请求：期望 206 Partial Content，且 Content-Range 与请求区间一致
   curl -i -H 'Authorization: Bearer <资产token>' -H 'Range: bytes=0-99' \
     'https://<你的测试地址>/v1/download/...'
   ```
   - 完整下载应返回 200；`Range: bytes=0-99` 应返回 206 且正好 100 字节。
   - 越界 Range（例如超出文件大小）应返回 416。
   - Codeload ZIP/TAR.GZ 不支持 Range，会返回完整 200（这是上游限制，不是故障）。

### 6. 检查日志与用量

- 管理面板「访问日志」可查看最近的拒绝/错误记录（日志记录哈希后的 IP，不记录令牌、密码或 Cookie）。
- Cloudflare Dashboard → **Workers & Pages** → 你的 Worker → **Metrics/Logs**：查看请求数、错误数、CPU 时间。
- Cloudflare Dashboard → **D1** → 你的数据库 → **Metrics**：查看 Rows read / Rows written。
- 管理面板「状态」区域与 D1 表 `budget_state`、`d1_write_ledger` 反映内部预算记账；**内部记账不等于 Cloudflare 平台实际计量**，两者都要看。

---

## 第八部分：日常维护

### 修改配置与仓库

- 在管理面板「下载保护设置」修改各项阈值并保存。注意：下调 `d1_daily_write_budget` 时会检查当前写入日账本与活跃租约终态余量，余量不足会整批回滚并拒绝，这是保护行为。
- Free 计划下 `d1_daily_write_budget` 最高 60000、`worker_daily_request_cap` 最高 80000，超过会被拒绝。
- 在「仓库白名单」添加/切换/删除仓库；删除或禁用后白名单缓存会在最多约 10 秒内失效。

### 发布更新清单与更新 Worker 代码

- 新版本发布：先在管理面板「更新清单」保存新的 `version`/`tag`/`asset_name`/`sha256`，再让客户端按 `/v1/update` 拉取。
- 更新 Worker 代码：本地执行 `npm run build` 生成新的 `dist/worker.js`，在 Dashboard 编辑器中替换并保存部署。回滚时把上一版 `dist/worker.js` 重新粘贴部署即可（本仓库历史提交中保留源码）。

### 备份与维护 D1

- Cloudflare D1 支持导出/备份（Dashboard 中可用导出功能，或使用 Cloudflare 官方工具按当前文档操作）。建议定期导出 `repos`、`settings`、`release_manifest`、`admin` 的配置备份。
- 管理面板「维护」提供「暂停下载」「恢复下载」「立即清理」三个按钮：
  - 「暂停下载」停止新下载准入，已预占的下载会继续完成；
  - 「立即清理」触发过期配额与僵尸租约清理。

### 查看用量、超额、熔断与故障处理

- **每日查看**：Workers 请求数/CPU、D1 Rows read/Rows written，以及管理面板状态区。
- **触发内部熔断**：设置 `circuit_open=1`（或由保护逻辑触发）后，新请求会被 fail-closed 拒绝；恢复前请先查明原因并查看用量。
- **平台提示超额（Workers 1027 或 D1 日限额错误）**：说明内部预算未能在平台额度前挡住流量，应立即暂停下载、检查 WAF 规则与 Dashboard 用量，并考虑调低内部预算或升级计划。
- **D1 过载（7429）**：写事务不会使用同一 claim 自动重试，安全侧会拒绝本次请求；请稍后重试并观察 D1 负载。

---

## 第九部分：常见问题

| 现象 | 可能原因与处理方法 |
|---|---|
| 访问 `/healthz` 失败或超时 | Worker 未部署成功、域名 DNS 未生效；先在 Dashboard 看部署状态，再用自动分配的 `*.workers.dev` 地址测试 |
| `/v1/status` 返回 503 且提示 `D1 binding DB missing` | 第四部分 D1 Binding 变量名不是 `DB`，或绑定到了错误数据库；回到 Variables & Secrets 修正并重新部署 |
| 数据库初始化报错 / `No SQL statements detected` | 普通用户请改用 [docs/D1-DASHBOARD-SETUP.md](D1-DASHBOARD-SETUP.md) 的五步方式，每次只粘贴一个纯 SQL 文件，不要带 Markdown 代码围栏；失败即停止并反馈错误信息；若表已部分存在，本脚本使用 `CREATE TABLE IF NOT EXISTS` 与 `ON CONFLICT DO NOTHING`，可重复执行 |
| 管理员无法登录 | 密码错误；或 `admin` 表未插入哈希；或浏览器禁用了 Cookie / 未使用 HTTPS（Cookie 需要 `Secure`）；连续失败 5 次会锁定 10 分钟 |
| 登录成功但操作面板报错 | CSRF 校验失败：请刷新页面重新登录，不要跨标签页混用登录状态；确认 `__Host-` Cookie 正常保存 |
| GitHub 上游请求失败（502） | 仓库未加入白名单、上游 GitHub 暂时不可用、重定向目标主机不在精确白名单内，或上游 HEAD 超过 10 秒；检查仓库名和大小写后重试 |
| 下载中断 | 网络波动或触发内部字节/并发预算；客户端可凭 `Range` 续传；若频繁中断，检查管理面板状态与 D1 用量 |
| Range 请求异常（不是 206） | 多段 Range 会退化为完整 200；`If-Range` 不匹配时忽略 Range 返回完整 200；Codeload ZIP/TAR.GZ 不支持 Range；越界区间返回 416；客户端应先检查 `ETag`/`Last-Modified` 是否匹配 |
| Cloudflare 免费额度不足 | 立即暂停下载并检查 WAF 规则；调低内部预算；注意内部预算**不能保证**先于平台额度耗尽，必须依赖 Dashboard 用量监控 |
| 提示「尚未完成平台计量门禁」 | 这是真实状态：需在**独立非生产** Cloudflare Worker/D1 环境完成失败 batch 的 Rows written 实测后，再评估是否可用于生产 |

---

## 附：独立非生产环境验证门禁（尚未完成）

在考虑生产使用前，请在独立非生产 Worker + 独立 D1 上完成以下实测并记录结果：

1. **T-ENTRY 拒绝路径**：连续制造失败请求（如 `circuit_open=1`、配额不足），对比 Dashboard/Analytics 的 `Rows written` 前后差值，确认是否产生平台写行计量。
2. **T-ADMIN-SETTINGS 配置下调失败路径**：连续制造配置下调失败，同样对比 `Rows written` 差值。
3. **40,000 行缓冲假设**：验证连续失败请求的平台写行总增量是否符合架构 §5.5 预留的缓冲假设；若不符合，需重新评估预算与防护，不得宣称平台额度保护已完成。
4. **PBKDF2 CPU**：在 Workers Free 的 10 ms CPU 限制下实测 100,000 次迭代是否可用，必要时按架构 §8.2 调参。
5. **初始预算复核**：根据实际请求、D1 写行与下载字节用量，复核 20,000 请求/天、50,000 写行/天、5 GiB/天是否合适。

在这些门禁通过之前，本项目属于**待验证版本**，不应直接部署到生产域名。
