# CF-OUG 整体架构设计（ARCHITECTURE.md）

> 版本 v1.5（2026-12-28）。基于 v1.4 审查意见修订，闭合 B2 写行账本、僵尸尾量上界、心跳熔断、T-TOPUP SQL 硬上限、T-UPGRADE 断言与缓存 416 统一口径。
> 依据 `docs/PLAN.md` v1.1 与所有者对 8 项审查结论的批准编写；遵循 `cloudflare-workers-d1` 技能规则。
> 本轮只交付架构设计，不含实现代码、不部署生产。
> 设计优先级：**下载正确性 > 安全边界 > 资源保护 > 缓存优化**。

## 0. 架构决策总览

| 维度 | 决策 |
|---|---|
| 运行形态 | 单一 Cloudflare Worker（ES module，零 npm 依赖，单文件粘贴产物）+ 单一 D1 数据库 |
| 部署方式 | Cloudflare Dashboard 在线编辑器粘贴 `dist/worker.js`；D1 Binding、Secrets、Custom Domain、WAF 速率规则由所有者在 Dashboard 手工配置 |
| 生产域名 | `gh.bobvane.top`（Custom Domain；要求 `bobvane.top` 已有 Cloudflare active zone） |
| 存储 | D1 仅存白名单、配置、更新清单、安全计数、聚合统计与限量日志；不逐请求写明细 |
| 客户端协议 | 版本化公开协议 `v1`，无账号、无永久客户端密钥、无设备注册 |
| 安全模型 | 仓库白名单 + HMAC 短期范围令牌 + 分层限流 + 约束断言事务状态机 + 保守熔断；**目标是提高滥用成本，不是官方客户端身份认证** |
| 预算日归属 | **统一按预占日（下载开始 UTC 日）归属**：`5 GiB/天` = 按 UTC 日新增预占的字节预算，跨日下载全部计入开始日；不与实际出站日混用（§5.4） |
| B2 账本模型 | **单一单调累计预扣 `d1_rows_estimated` + 常量终态预留池 `4×max_concurrent_downloads`**（§5.5），无按租约保证金字段、无重复扣减 |
| 字节结算模型 | 正常/断连精确结算；Worker 崩溃时 T-ZOMBIE 按 `heartbeat_window_byte_cap` 最坏计提进 `bytes_out`，保证真实出站 ≤ 内部预算（保守上界，§5.2/§5.9） |
| 缓存 | `caches.default` 手动缓存，仅缓存完整 200，命中后由平台原生 Range 切片返回 206；缓存是优化项，Release/APK 附件缓存默认关闭 |
| 故障策略 | 安全检查失败（D1 不可用/过载）→ 拒绝所有新下载与代理请求（fail-closed）；统计失败 → 不影响已获准的流式下载 |

### 0.1 三个核心风险的架构结论

1. **动态授权的实际防滥用能力**：公开授权接口必然可被任何人调用，HMAC 只证明令牌由服务端签发，不证明申请者是官方 App。采用「公开授权 + 授权接口限流 + 短 TTL + 资源范围绑定 + 下游 IP/令牌/全局多重配额」的分层成本模型；最终防线是全局预算熔断，不依赖客户端身份。
2. **D1 原子计数瓶颈**：Tier A（实时原子安全计数与字节预占/结算）/ Tier B（isolate 内短窗口快速拒绝）/ Tier C（延迟聚合统计）。每个预算转换是**单个** `db.batch()` SQLite 事务，末尾 `tx_guard` 断言哨兵把任一业务语句 0 行转为 CHECK 约束错误使整批回滚。
3. **缓存完整 200 再切片 206**：**不在 Worker 内读取整包到 `arrayBuffer()` 再手工切片**。Cloudflare Cache API 的 `cache.match()` 对带 `Range` 的请求会从缓存的完整 200 响应（需带 `Content-Length`）原生返回 206/416；`If-Range` 由应用层校验后决定是否向 `cache.match()` 传 `Range`。

### 0.2 五轮审查落实索引

| 版本 | 落实章节 |
|---|---|
| v1.0 审查 12 项 | §3.3、§5.6、§6、§7.1、§8.2 |
| v1.1 审查 9 项 | §5.1–5.4、§7.1、§7.4、§7.5 |
| v1.2 审查 10 项 | §2.1 `tx_guard`、§5.0 三类结果、§5.2 断言回滚、§5.1 逐 chunk 闸门、§5.5 账本 |
| v1.3 审查 20 项 | §5.4 预占日归属、§5.3 配额 `last_claim_id` 与过期重置、§5.2 严格字节守恒与 T-TOPUP、§5.5 日初始化与登录写行、§7.5/7.6 Range 与 Git 独立流程、§3.4 接口契约、§5.9 不变量 |
| v1.4 审查 20+ 项 | §5.5 单累计 B2 账本与常量终态预留、§5.2 僵尸尾量最坏计提、§5.2 心跳熔断、§5.2 T-TOPUP SQL 硬上限与 T-UPGRADE 完整断言、§5.3 缓存 416 统一口径、§5.9 不变量证明、§5.8 清理精确系数、§8.2 PBKDF2 参数契约 |

---

## 1. 模块划分与依赖（单文件构建视角）

源码采用模块化 TS/JS，构建时打包为单一零依赖 ES module；模块依赖单向、无环：

```
src/
  index.ts                 入口：fetch(request, env, ctx)，路由分发、T-INIT + B1 预算闸（非下载请求）、顶层异常兜底
  config.ts                默认配置、环境变量解析、配置 TTL 缓存
  types.ts                 Env / 协议 / DB 行类型定义
  lib/
    http.ts                响应构造、统一错误码、头净化、JSON 解析
    crypto.ts              WebCrypto：HMAC 令牌、PBKDF2、Session、CSRF、IP 哈希
    ip.ts                  可信 IP 提取（CF-Connecting-IP）
    path.ts                路径解析、base64url ref/tag、单段解码重编码、上游 URL 重建
    range.ts               Range 全形式归一化（start/end/后缀/多段）
    stream.ts              逐 chunk 租约闸门、心跳驱动流、硬上限截断、中断回调
    time.ts                UTC 日窗口、时间戳
  data/
    schema.sql             D1 建表与索引（初始化与升级脚本）
    db.ts                  参数化查询封装、batch 事务、tx_guard 断言、7429 退避、meta 累计
    budget.ts              §5 核心：断言事务状态机、心跳/追加预占、结算、清理
    settings.ts            配置/白名单读取与 isolate 短 TTL 缓存
    logs.ts                限量环形访问日志
  auth/
    admin.ts               管理员登录、Session Cookie、CSRF、密码校验与改密
    client.ts              客户端动态令牌签发与范围校验
  proxy/
    whitelist.ts           统一仓库授权入口（所有代理请求必经）
    upstream.ts            有限重定向逐跳校验、精确主机白名单、头净化、HEAD 预检
    git.ts                 Git Smart HTTP（未知长度独立流程）
    release.ts             Release 信息与附件/APK 下载（主场景）
    codeload.ts            ZIP/TAR.GZ 源码归档
    raw.ts                 Raw 文件
  cache/
    cache.ts               完整 200 缓存读/写、实际字节上限、条件请求、HIT/MISS 统计
  protocol/
    status.ts              服务状态、协议版本、健康检查
    update.ts              统一更新检查接口（D1 release_manifest）
    agent-guide.ts         AI Agent 接入指南文本（服务端统一维护，前端只做复制）
  admin-ui/
    panel.ts               内嵌 HTML/CSS/JS 管理面板（无需外部静态资源）
scripts/
  build.mjs                生成 dist/worker.js（单文件、零依赖、内含管理面板）
  hash-password.mjs        本地生成 PBKDF2 哈希供 Dashboard D1 Console 初始化
  migrate.sql              D1 初始化 / 升级 SQL（与 data/schema.sql 一致）
```

依赖方向：`index → {auth, proxy, protocol, admin-ui, cache}`；`proxy → {whitelist, upstream, budget, cache}`；`auth → {lib, data}`；`data → {lib}`。禁止 `lib` 反向依赖 `data` 或 `proxy`。

---

## 2. 数据库结构（D1 / SQLite）—— Schema / SQL / 账本唯一契约

约束：参数化查询；无交互式事务；热预算行不建索引；单行 ≤2 MB；查询结果 ≤50 MB；SQL ≤100 KB；绑定参数 ≤100。D1 `db.batch()` 在单个 SQLite 事务中按顺序执行，抛错整体回滚；**UPDATE 匹配 0 行不抛错，故必须靠 §5.0 的 `tx_guard` 断言显式回滚**。

### 2.1 表定义

```sql
-- 管理员（唯一权威：D1 行；不使用环境变量密码）
CREATE TABLE IF NOT EXISTS admin (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,          -- pbkdf2$<iter>$<salt_b64>$<hash_b64>
  password_epoch INTEGER NOT NULL DEFAULT 1,
  login_failed_count INTEGER NOT NULL DEFAULT 0,
  login_locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 仓库白名单（唯一安全边界）
CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_public INTEGER NOT NULL DEFAULT 1,
  public_checked_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(owner, repo)
);

-- 全局配置与限额（单行；所有业务条件的唯一权威来源，预算 SQL 以标量子查询读取）
-- 迁移脚本 0001_init.sql 必须包含本行初始化 INSERT
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  protocol_version TEXT NOT NULL,
  api_version TEXT NOT NULL,
  downloads_paused INTEGER NOT NULL DEFAULT 0,
  circuit_open INTEGER NOT NULL DEFAULT 0,
  circuit_reason TEXT,
  worker_daily_request_cap INTEGER NOT NULL DEFAULT 20000,
  daily_download_cap INTEGER NOT NULL DEFAULT 5000,
  daily_byte_cap INTEGER NOT NULL DEFAULT 5368709120,      -- 5 GiB（按预占日）
  d1_daily_write_budget INTEGER NOT NULL DEFAULT 50000,   -- 单调累计写行上限
  heartbeat_window_byte_cap INTEGER NOT NULL DEFAULT 262144, -- 256 KiB
  unknown_size_reserve INTEGER NOT NULL DEFAULT 33554432, -- 32 MiB 初始/追加步长
  unknown_size_hard_cap INTEGER NOT NULL DEFAULT 536870912, -- 512 MiB 未知长度硬上限
  git_post_body_max_bytes INTEGER NOT NULL DEFAULT 1048576, -- 1 MiB Git POST 请求体上限
  warn_ratio REAL NOT NULL DEFAULT 0.7,
  per_ip_hour_cap INTEGER NOT NULL DEFAULT 120,
  per_ip_day_cap INTEGER NOT NULL DEFAULT 600,
  head_ip_hour_cap INTEGER NOT NULL DEFAULT 60,
  per_token_day_cap INTEGER NOT NULL DEFAULT 40,
  max_concurrent_downloads INTEGER NOT NULL DEFAULT 3,
  auth_ip_hour_cap INTEGER NOT NULL DEFAULT 20,
  auth_ip_day_cap INTEGER NOT NULL DEFAULT 100,
  whitelist_cache_ttl_ms INTEGER NOT NULL DEFAULT 10000,
  settings_cache_ttl_ms INTEGER NOT NULL DEFAULT 10000,
  heartbeat_interval_ms INTEGER NOT NULL DEFAULT 15000,
  lease_heartbeat_ttl_ms INTEGER NOT NULL DEFAULT 60000,
  cache_release_attachments INTEGER NOT NULL DEFAULT 0,
  cache_max_bytes INTEGER NOT NULL DEFAULT 33554432,
  updated_at INTEGER NOT NULL
);

-- 当前 UTC 日的全局预算单行（热行无索引；不含 downloads_paused / circuit_open）
CREATE TABLE IF NOT EXISTS budget_state (
  day TEXT PRIMARY KEY,                 -- YYYY-MM-DD (UTC)，首次请求由 T-INIT 幂等创建
  requests INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0,
  downloads_active INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  bytes_reserved INTEGER NOT NULL DEFAULT 0,
  d1_rows_estimated INTEGER NOT NULL DEFAULT 0, -- 单调累计最坏写行预扣（含已发生的终态结算写行）
  cache_hits INTEGER NOT NULL DEFAULT 0,
  cache_misses INTEGER NOT NULL DEFAULT 0,
  denied INTEGER NOT NULL DEFAULT 0,
  circuit_triggered INTEGER NOT NULL DEFAULT 0,
  last_claim_id TEXT
);

-- 事务断言哨兵：正常无任何行；INSERT v=1 触发 CHECK 约束错误，使整个 batch 回滚
CREATE TABLE IF NOT EXISTS tx_guard (
  v INTEGER NOT NULL CHECK (v = 0)
);

-- 按 IP / 令牌的短周期计数（last_claim_id 用于事务内断言，过期窗口重置 count）
CREATE TABLE IF NOT EXISTS ip_quota (
  key TEXT PRIMARY KEY,                 -- "<day>|<ip>"、 "<hour>|<ip>"、 "<hour>|head|<ip>"
  count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  last_claim_id TEXT
);
CREATE TABLE IF NOT EXISTS token_quota (
  jti TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  last_claim_id TEXT
);

-- 下载租约（无固定总时长，靠心跳续期）
CREATE TABLE IF NOT EXISTS download_leases (
  lease_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,                    -- 预占日（UTC），整个下载生命周期不变
  ip TEXT NOT NULL,
  scope TEXT NOT NULL,
  reserved_bytes INTEGER NOT NULL,      -- 当前剩余预占字节
  accounted_bytes INTEGER NOT NULL DEFAULT 0,
  total_accounted_bytes INTEGER NOT NULL DEFAULT 0,
  content_length INTEGER,               -- 已知完整长度；未知为 NULL
  state TEXT NOT NULL DEFAULT 'active', -- active | settled | expired
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  last_claim_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_leases_heartbeat ON download_leases(heartbeat_at);
CREATE INDEX IF NOT EXISTS idx_leases_state ON download_leases(state);

-- 更新元数据清单（更新检查唯一权威来源）
CREATE TABLE IF NOT EXISTS release_manifest (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'stable',
  version TEXT NOT NULL,
  version_code INTEGER NOT NULL,
  tag TEXT NOT NULL,                    -- 原始 tag（可含 /）
  asset_name TEXT NOT NULL,
  sha256 TEXT NOT NULL,                 -- 64 hex，管理员确认的可信值；必填
  mandatory INTEGER NOT NULL DEFAULT 0,
  release_notes TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner, repo, channel)
);

-- 按仓库的日聚合统计（非安全关键，延迟批量写）
CREATE TABLE IF NOT EXISTS repo_daily_stats (
  day TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, owner, repo)
);

-- 限量环形访问日志（不记录令牌/密码/Cookie/签名 URL）
CREATE TABLE IF NOT EXISTS access_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  owner TEXT,
  repo TEXT,
  status INTEGER NOT NULL,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_access_logs_ts ON access_logs(ts DESC);
```

### 2.2 四类预算与统一口径

| 名称 | 约束对象 | 性质 | 执行 | 失败策略 |
|---|---|---|---|---|
| **B0 平台请求额度** | 账户级 Workers Free 100,000 请求/天（共享） | 平台硬上限，Worker 无法实时读取 | Dashboard 用量监控 + WAF 前置拦截 | 1027 不可由 Worker 阻止 |
| **B1 内部 Worker 总请求预算** `worker_daily_request_cap` | 所有非 `/healthz` 入口 | 硬限制（全局原子） | 非下载请求：T-INIT + 独立条件 UPDATE；**下载请求：T-ACQUIRE 同时 `requests+1`，不重复计数** | D1 不可用 → 503 fail-closed |
| **B2 内部 D1 写行预算** `d1_daily_write_budget` | 本 Worker 全部 D1 写行 | 全局单调累计最坏写行预扣 | 每步 `d1_rows_estimated += W`；非终态上限 `budget - 4×max_concurrent_downloads`，终态可用完整 `budget`（§5.5） | 非终态写失败 → 拒绝新写/停流；终态写由常量预留池保障 |
| **B3 业务下载额度** | 并发、下载次数、字节、IP/令牌配额 | 硬限制（全局原子预占） | §5.1–5.4 断言事务状态机；未知长度支持 T-TOPUP 追加预占；僵尸尾量最坏计提 | 拒绝新下载，已获准下载继续 |

**统一初始预算（全文一致，非已验证安全阈值）**：`worker_daily_request_cap = 20,000`/天、`d1_daily_write_budget = 50,000` 写行/天（D1 Free 硬上限 100,000，留 50% 余量）、`daily_byte_cap = 5 GiB`/天（按预占日）、`daily_download_cap = 5,000`/天。上线后按实测复核调整。

---

## 3. 客户端统一接入协议（v1）

### 3.1 端点一览

| 方法 | 路径 | 用途 | 鉴权 | B1 | B3 |
|---|---|---|---|---|---|
| GET | `/healthz` | Worker 存活检查（0 D1 查询） | 无（WAF 严格限速） | 否（WAF） | 否 |
| GET | `/v1/status` | 服务状态、协议/API 版本、是否暂停 | **公开，令牌可选** | 是 | 否 |
| POST | `/v1/auth/token` | 申请短期范围令牌 | 无（严格限流） | 是 | 否（独立授权配额） |
| GET | `/v1/update` | 统一更新检查 | Bearer 令牌（scope=`update`） | 是 | 否 |
| GET/HEAD | `/v1/download/{owner}/{repo}/releases/download/{encodedTag}/{asset}` | Release 附件 / APK 下载 | Bearer（scope=`asset:`） | 是 | GET 计入；**HEAD 不计入 B3** |
| **GET** | `/gh/{owner}/{repo}.git/info/refs` | Git 引用发现（仅 `service=git-upload-pack`） | Bearer（scope=`repo:`） | 是 | 未知长度会话预占 |
| **POST** | `/gh/{owner}/{repo}.git/git-upload-pack` | Git 只读数据传输（**允许 POST**） | 同上 | 是 | 未知长度会话预占 |
| GET/HEAD | `/gh/{owner}/{repo}/archive/refs/{heads\|tags}/{encodedRef}.{zip\|tar.gz}` | Codeload ZIP / TAR.GZ | Bearer（scope=`repo:`） | 是 | GET 计入；HEAD 不计 B3 |
| GET/HEAD | `/gh/{owner}/{repo}/raw/{encodedRef}/{path...}` | Raw 文件 | Bearer（scope=`repo:`） | 是 | GET 计入；HEAD 不计 B3 |
| GET/POST | `/admin/*` | 管理面板与 API | 管理员 Session + CSRF | 是 | 否 |

> `encodedTag` / `encodedRef` 为 UTF-8 的 base64url（无填充、无 `/`、无 `%`），由服务端生成 `downloadUrl` 时统一编码，客户端直接使用。
> **Git POST 边界**：`git-upload-pack` 只读放行；`git-receive-pack`、含 `receive-pack` 的路径或 `service`、`Upgrade`/101 一律 403。
> **HEAD 口径**：计入 B1、IP/令牌请求频率与 `head_ip_hour_cap`，**不计入 `daily_download_cap`、`downloads_active`、`bytes_reserved`、`bytes_out`、并发租约**；不读响应体、不创建租约。

### 3.2 统一错误码

JSON `{ "error": { "code": "...", "message": "...", "retry_after": 60 } }`：`AUTH_REQUIRED`/`AUTH_INVALID`/`AUTH_EXPIRED`/`AUTH_INVALID_SCOPE` (401/403)、`AUTH_RATE_LIMITED` (429)、`REPO_NOT_ALLOWED` (403)、`REPO_WRITE_FORBIDDEN` (403)、`RATE_LIMITED` (429，含 HEAD 超频)、`QUOTA_EXHAUSTED` (429/503)、`DOWNLOADS_PAUSED` (503)、`UPSTREAM_ERROR` (502)、`PROTECTION_UNAVAILABLE` (503)、`RANGE_NOT_SATISFIABLE` (416)。

### 3.3 更新检查数据来源

**唯一权威：D1 `release_manifest`**；公开热路径绝不调用 `api.github.com`，也不抓 GitHub 网页。

| 字段 | 来源 | 规则 |
|---|---|---|
| `version` | 管理员录入或导入后确认 | 管理员确认 |
| `versionCode` | 管理员录入 | 必填整数，不得猜测 |
| `downloadUrl` | 服务端按 `owner/repo/base64url(tag)/asset_name` 重建 | 不存任意外链，保证与白名单一致 |
| `sha256` | 管理员从本地构建产物 `sha256sum` 或签名校验文件录入 | **必填 64 hex**；客户端安装前必须校验 |
| `mandatory` / `releaseNotes` | 管理员标记 / 录入或导入确认 | notes ≤16 KB，输出转义 |

管理端「从 GitHub Release 导入」使用可选 Secret `GITHUB_TOKEN` 调 `api.github.com/repos/{owner}/{repo}/releases/latest`（处理 403/429），返回候选供管理员补齐 `versionCode`/`sha256` 后保存；**导入不等于自动发布**；`api.github.com` 仅管理端白名单。

### 3.4 精确接口契约（一次性实现依据）

**客户端协议**：
- `GET /v1/status` → `200 { protocol_version, api_version, downloads_paused, circuit_open, server_time }`（公开）
- `POST /v1/auth/token`，JSON body `{ "scope": "update" | "repo:<owner>/<repo>" | "asset:<owner>/<repo>/<tag>/<asset>" }` → `200 { token, expires_in, scope }`；scope 必须是白名单内的规范资源，否则 403 `AUTH_INVALID_SCOPE`；TTL 由服务端按 scope 决定，不接受客户端指定
- `GET /v1/update?owner=<o>&repo=<r>&channel=<stable>&current=<ver>`，Bearer `update` 令牌 → `200 { protocol_version, version, versionCode, downloadUrl, sha256, mandatory, releaseNotes }`；**`update` scope 允许访问所有已启用白名单仓库的更新清单**（服务端按 `owner/repo` 校验白名单，此范围在文档中明确）；无有效 manifest → 404；`current` 仅用于服务端诊断日志
- `GET/HEAD /v1/download/{o}/{r}/releases/download/{b64u(tag)}/{asset}`，Bearer `asset:` 令牌 → 200/206/416/502/503；下载响应头净化后透传 `Content-Type`、`Content-Disposition`、`Content-Length`、`Content-Range`、`Accept-Ranges`、`ETag`、`Last-Modified`
- `GET /gh/{o}/{r}.git/info/refs?service=git-upload-pack` → 200 `application/x-git-upload-pack-advertisement`（`Cache-Control: no-store`）
- `POST /gh/{o}/{r}.git/git-upload-pack`，`Content-Type: application/x-git-upload-pack-request`，**请求体上限 `git_post_body_max_bytes = 1 MiB`**（不依赖 `Content-Length`，流式逐 chunk 累计，超限 413 并停止读取，分块传输同样受控），透传 `Git-Protocol`/`Accept`/`Content-Type`
- `GET /gh/{o}/{r}/archive/refs/{heads|tags}/{b64u(ref)}.{zip|tar.gz}`、`GET /gh/{o}/{r}/raw/{b64u(ref)}/{path...}`

**管理 API（均需 `__Host-` Session Cookie + CSRF token）**：
- `GET /admin/login`、`POST /admin/login`、`POST /admin/logout`、`POST /admin/password`
- `GET /admin/dashboard`、`GET /admin/logs?limit=&offset=`
- `GET/POST /admin/repos`、`POST /admin/repos/toggle`、`DELETE /admin/repos`
- `GET/POST /admin/settings`（限额全可调）
- `GET/POST /admin/releases`、`POST /admin/releases/import`
- `POST /admin/maintenance/pause-downloads`、`POST /admin/maintenance/resume-downloads`、`POST /admin/maintenance/cleanup`
- `GET /admin/agent-guide`（返回服务端单一来源指南文本）

---

## 4. 动态授权设计

### 4.1 安全边界声明

- 公开开源客户端无法隐藏永久密钥；**任何能访问 `gh.bobvane.top` 的调用方都可调用 `/v1/auth/token` 取得合法短期令牌**。
- HMAC-SHA256 只证明令牌由服务端签发、未篡改、未过期、未越权，**不证明调用方是官方 App**。
- 目标是提高滥用成本、限制 IP/令牌/全局消耗、让白名单与暂停开关生效；不是身份认证、防盗版或设备授权体系；不采用永久客户端密钥、设备注册或复杂指纹。

### 4.2 令牌与分层防滥用

`token = base64url(JSON({v:1, iat, exp, scope, jti})) + "." + base64url(HMAC-SHA256(secret, payload))`
- `scope`：`update`（`/v1/update` 全部白名单仓库）、`repo:<owner>/<repo>`、`asset:<owner>/<repo>/<tag>/<asset>`；TTL 默认 5/15 分钟（上限 60 分钟）；`jti` 随机 16 字节。
- L1 授权接口 IP/全局限流（§5.3 同模式，无租约）；L2 资源范围 + 短 TTL；L3 下载 IP/令牌/并发/字节/全局预算多重配额；L4 管理员熔断 + WAF；L5 Dashboard 监控（分钟级延迟与采样，无法保证先于 1027/D1 日限额触发）。
- **可信 IP**：仅 `CF-Connecting-IP`，绝不读 `X-Forwarded-For`/`X-Real-IP`。

---

## 5. 约束断言事务状态机（§5.0–5.9）

### 5.0 三类结果契约与业务不变量

| 结果 | 定义 | 必须成立的性质 |
|---|---|---|
| **R1 全成功** | 全部业务语句生效且 `tx_guard` 断言成立 | 事务提交，所有 §5.9 不变量成立 |
| **R2 某语句 0 行** | 任一业务条件不满足导致 UPDATE/INSERT 影响 0 行 | `tx_guard` 断言失败 → CHECK 约束错误 → **整批回滚，零部分写入** |
| **R3 SQL/进程异常** | 语句抛错、7429、进程崩溃 | SQLite 事务回滚，零部分写入 |

**`tx_guard` 机制**：`tx_guard` 表带 `CHECK (v = 0)` 且正常为空。每个多语句事务生成唯一随机 `txn_claim_id`，第 1 条业务语句成功时写入 `budget_state.last_claim_id`；事务末尾追加：
```sql
INSERT INTO tx_guard (v) SELECT 1 WHERE NOT ( <success_predicate> );
```
`<success_predicate>` 断言「`budget_state.last_claim_id = ?txn_claim_id` 且目标租约/配额行达到预期状态」。任一语句 0 行 → 触发 `SQLITE_CONSTRAINT_CHECK` → 整批回滚；断言为真 → 插入 0 行、计 0 写行。**不用绝对字节值做断言**（并发下其他下载会改动 `bytes_out`），用唯一 claim 标记与本租约/配额行自身列。

**关键界定**：`tx_guard` 保证**事务完整性**，不自动保证**业务状态正确性**；因此每个事务的 R1 必须与 §5.9 具体不变量一起验证。所有预算算术使用严格 `>=` 守卫，**禁止 `MAX(0,...)` 掩盖预算不足或重复释放**。所有业务条件统一从 `settings` 标量子查询读取。

### 5.1 活跃租约、逐 chunk 闸门与心跳续期

- **无固定总时长**，租约靠心跳续期：每 `heartbeat_interval_ms = 15s` 或每累计 `heartbeat_window_byte_cap = 256 KiB` 触发一次心跳事务；`heartbeat_at < now - lease_heartbeat_ttl_ms (60s)` 才算僵尸租约。
- **逐 chunk 硬闸门**：出站流每写一个 chunk 前必须同时满足：
  1. 内存 `lease_active == true`（心跳 0 行/异常立即置 false 并 `cancel()` 上游与客户端流）；
  2. `bytes_since_heartbeat + chunk.length <= heartbeat_window_byte_cap`；超过则暂停从上游 pull 等下一次心跳成功，单 chunk 超过 256 KiB 时只写出前 256 KiB 再等待心跳；
  3. 因此两次确认心跳之间最多写出 256 KiB，心跳失败后不再写任何 chunk。

### 5.2 预算状态转换（全部带 `tx_guard`）

> 下文 `R_nonfinal = (SELECT d1_daily_write_budget FROM settings WHERE id=1) - 4 * (SELECT max_concurrent_downloads FROM settings WHERE id=1)` 为**非终态事务的 B2 上限**；终态事务可用完整 `d1_daily_write_budget`。理由见 §5.5。

**T-INIT + B1 独立闸（非下载请求，每个非 `/healthz` 请求入口）**：
```
-- 1) 当天预算行幂等初始化（首次请求 +1 写行，之后 0 写行）
INSERT INTO budget_state (day) VALUES (?today) ON CONFLICT(day) DO NOTHING
-- 2) B1 条件 UPDATE（含 B2 最坏成本预扣，W 按 §5.5 统一定义）
UPDATE budget_state
SET requests = requests + 1,
    d1_rows_estimated = d1_rows_estimated + ?W,
    last_claim_id = ?txn_claim_id
WHERE day = ?today
  AND requests < (SELECT worker_daily_request_cap FROM settings WHERE id=1)
  AND d1_rows_estimated + ?W <= ?R_nonfinal
  AND (SELECT circuit_open FROM settings WHERE id=1) = 0
-- 3) 断言
INSERT INTO tx_guard (v) SELECT 1 WHERE NOT EXISTS (
  SELECT 1 FROM budget_state WHERE day=?today AND last_claim_id=?txn_claim_id
)
```
`W` 统一按 §5.5 账本取本路径最坏预扣值：**公开读 2、HEAD 3、授权 4、登录 3、管理写 4**（均含 T-INIT 首次初始化 1 行余量；非首次请求也用同一保守 W，账本只高估不低估）。

**T-ACQUIRE（GET 下载 / Git 会话，含 B1 合并计数）**：
```
claim_id = randomHex(16)
-- 1) T-INIT + 唯一权威条件（含全部全局/维度条件；开关与 cap 全部来自 settings 子查询）
INSERT INTO budget_state (day) VALUES (?today) ON CONFLICT(day) DO NOTHING
UPDATE budget_state
SET requests = requests + 1,
    downloads = downloads + 1,
    downloads_active = downloads_active + 1,
    bytes_reserved = bytes_reserved + ?reserve_bytes,
    d1_rows_estimated = d1_rows_estimated + 12,   -- 实际 7~8 + 本租约终态 4（含首次日余量）
    last_claim_id = ?claim_id
WHERE day = ?today
  AND requests < (SELECT worker_daily_request_cap FROM settings WHERE id=1)
  AND downloads < (SELECT daily_download_cap FROM settings WHERE id=1)
  AND downloads_active < (SELECT max_concurrent_downloads FROM settings WHERE id=1)
  AND bytes_reserved + bytes_out + ?reserve_bytes <= (SELECT daily_byte_cap FROM settings WHERE id=1)
  AND d1_rows_estimated + 12 <= ?R_nonfinal
  AND (SELECT downloads_paused FROM settings WHERE id=1) = 0
  AND (SELECT circuit_open FROM settings WHERE id=1) = 0
  AND COALESCE((SELECT count FROM ip_quota WHERE key=?ip_day AND expires_at>?now),0) < (SELECT per_ip_day_cap FROM settings WHERE id=1)
  AND COALESCE((SELECT count FROM ip_quota WHERE key=?ip_hour AND expires_at>?now),0) < (SELECT per_ip_hour_cap FROM settings WHERE id=1)
  AND COALESCE((SELECT count FROM token_quota WHERE jti=?jti AND expires_at>?now),0) < (SELECT per_token_day_cap FROM settings WHERE id=1)

-- 2) 租约创建（claim_id 守卫）
INSERT INTO download_leases (lease_id, day, ip, scope, reserved_bytes, content_length, state,
                             started_at, heartbeat_at, last_claim_id)
SELECT ?, ?today, ?, ?, ?reserve_bytes, ?, 'active', ?, ?, ?claim_id
WHERE (SELECT last_claim_id FROM budget_state WHERE day=?today) = ?claim_id

-- 3) IP 日计数（过期窗口重置 count=1；claim_id 守卫）
INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?ip_day,1,?exp_day,?claim_id)
  ON CONFLICT(key) DO UPDATE SET
    count = CASE WHEN expires_at <= ?now THEN 1 ELSE count + 1 END,
    expires_at = CASE WHEN expires_at <= ?now THEN ?exp_day ELSE expires_at END,
    last_claim_id = ?claim_id
  WHERE (SELECT last_claim_id FROM budget_state WHERE day=?today) = ?claim_id

-- 4) IP 小时计数（独立 key，同样过期重置；claim_id 守卫）
INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?ip_hour,1,?exp_hour,?claim_id)
  ON CONFLICT(key) DO UPDATE SET
    count = CASE WHEN expires_at <= ?now THEN 1 ELSE count + 1 END,
    expires_at = CASE WHEN expires_at <= ?now THEN ?exp_hour ELSE expires_at END,
    last_claim_id = ?claim_id
  WHERE (SELECT last_claim_id FROM budget_state WHERE day=?today) = ?claim_id

-- 5) 令牌计数（过期重置；claim_id 守卫）
INSERT INTO token_quota (jti,count,scope,expires_at,last_claim_id) VALUES (?jti,1,?scope,?exp_tok,?claim_id)
  ON CONFLICT(jti) DO UPDATE SET
    count = CASE WHEN expires_at <= ?now THEN 1 ELSE count + 1 END,
    expires_at = CASE WHEN expires_at <= ?now THEN ?exp_tok ELSE expires_at END,
    last_claim_id = ?claim_id
  WHERE (SELECT last_claim_id FROM budget_state WHERE day=?today) = ?claim_id

-- 6) 断言：本次事务自己的三条配额行都带 ?claim_id，且租约存在
INSERT INTO tx_guard (v) SELECT 1 WHERE NOT (
  EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND last_claim_id=?claim_id AND state='active')
  AND COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?ip_day),'') = ?claim_id
  AND COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?ip_hour),'') = ?claim_id
  AND COALESCE((SELECT last_claim_id FROM token_quota WHERE jti=?jti),'') = ?claim_id
)
```
- 过期窗口判断 `expires_at > ?now` 与 UPSERT `expires_at <= ?now THEN 1` 口径一致；断言只看本次事务唯一 `claim_id`，并发安全；
- 授权申请同模式（无租约，IP 小时/日两条 + 断言，条件含 `auth_ip_hour_cap`/`auth_ip_day_cap`）；HEAD 同模式（B1 + `head_ip_hour_cap` 条件 UPSERT + 断言）。

**T-HEARTBEAT（同日心跳 + 增量结算，含 T-TOPUP 追加预占与熔断检查）**：
```
topup = 0
if ?content_length IS NULL AND lease.reserved_bytes - ?delta < 4 * heartbeat_window_byte_cap:
    topup = min(unknown_size_reserve, daily_byte_cap - budget_state.bytes_out - budget_state.bytes_reserved,
                unknown_size_hard_cap - lease.total_accounted_bytes - lease.reserved_bytes + ?delta)
    require topup >= 4 * heartbeat_window_byte_cap, else 停流（QUOTA_EXHAUSTED）

-- 1) 预算转移（严格 >=；含 circuit_open 熔断；成功写唯一 txn_claim_id）
UPDATE budget_state
SET bytes_reserved = bytes_reserved - ?delta + ?topup,
    bytes_out = bytes_out + ?delta,
    d1_rows_estimated = d1_rows_estimated + 3,
    last_claim_id = ?txn_claim_id
WHERE day = ?day
  AND bytes_reserved >= ?delta
  AND bytes_reserved - ?delta + ?topup + bytes_out <= (SELECT daily_byte_cap FROM settings WHERE id=1)
  AND d1_rows_estimated + 3 <= ?R_nonfinal
  AND (SELECT circuit_open FROM settings WHERE id=1) = 0   -- 熔断停流；不含 downloads_paused（暂停允许已预占完成）
  AND EXISTS (
    SELECT 1 FROM download_leases WHERE lease_id=? AND state='active'
      AND reserved_bytes >= ?delta AND heartbeat_at >= ?zombie_cutoff
      AND (?topup = 0 OR (content_length IS NULL AND ?topup <= (SELECT unknown_size_reserve FROM settings WHERE id=1)))
      AND total_accounted_bytes + ?delta + (reserved_bytes - ?delta + ?topup)
          <= (SELECT unknown_size_hard_cap FROM settings WHERE id=1)
  )

-- 2) 租约推进（条件与 1) 的租约侧完全一致，硬上限在 SQL 内闭合）
UPDATE download_leases
SET heartbeat_at = ?now, accounted_bytes = accounted_bytes + ?delta,
    reserved_bytes = reserved_bytes - ?delta + ?topup,
    total_accounted_bytes = total_accounted_bytes + ?delta
WHERE lease_id=? AND state='active' AND reserved_bytes >= ?delta
  AND heartbeat_at >= ?zombie_cutoff
  AND (?topup = 0 OR (content_length IS NULL AND ?topup <= (SELECT unknown_size_reserve FROM settings WHERE id=1)))
  AND total_accounted_bytes + ?delta + (reserved_bytes - ?delta + ?topup)
      <= (SELECT unknown_size_hard_cap FROM settings WHERE id=1)

-- 3) 断言
INSERT INTO tx_guard (v) SELECT 1 WHERE NOT (
  EXISTS (SELECT 1 FROM budget_state WHERE day=?day AND last_claim_id=?txn_claim_id)
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active' AND heartbeat_at=?now)
)
```
- 512 MiB 单租约硬上限、32 MiB 单次追加步长、未知长度前置条件均在 **SQL 内守卫**，不依赖事务外计算；
- `circuit_open` 在心跳内检查（熔断停流），`downloads_paused` 不检查（暂停允许已预占下载继续），与 §5.7 故障矩阵完全一致；
- 熔断或 B2 不足导致 R2 → 逐 chunk 闸门立即停流 → T-FINAL 原子结算。

**T-FINAL（正常结束 / 客户端断连 / 心跳失败停流 / GET 416 释放）**：
三条出站路径中，Worker 均存活并能读取内存累加器取得**精确** `final_delta`：
1. 正常完成：流读完；
2. 客户端主动断开：`request.signal` abort 或流 `cancel` 触发；
3. 心跳失败/熔断/上游异常：逐 chunk 闸门立即停流，此后不再写出任何字节，累加器值已知。

```
-- 0) 严格参数校验（代码层，失败则不发事务并告警）：
--    ?reserved_remaining = (SELECT reserved_bytes FROM active lease)
--    ?final_delta <= ?reserved_remaining
-- 1) 预算结算（严格 >=；不使用 MAX(0,...)；d1_rows_estimated += 4 对应实际最坏写行）
UPDATE budget_state
SET bytes_reserved = bytes_reserved - ?reserved_remaining,
    bytes_out = bytes_out + ?final_delta,
    downloads_active = downloads_active - 1,
    d1_rows_estimated = d1_rows_estimated + 4,
    last_claim_id = ?txn_claim_id
WHERE day = ?day
  AND bytes_reserved >= ?reserved_remaining
  AND downloads_active >= 1
  AND bytes_out + ?final_delta <= (SELECT daily_byte_cap FROM settings WHERE id=1)
  AND d1_rows_estimated + 4 <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active' AND reserved_bytes = ?reserved_remaining)

-- 2) 租约终结（同时更新 state 与 heartbeat_at 两个索引列 → 实际写行 4）
UPDATE download_leases SET state='settled', heartbeat_at=?now
WHERE lease_id=? AND state='active' AND reserved_bytes = ?reserved_remaining

-- 3) 断言
INSERT INTO tx_guard (v) SELECT 1 WHERE NOT (
  EXISTS (SELECT 1 FROM budget_state WHERE day=?day AND last_claim_id=?txn_claim_id)
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='settled' AND heartbeat_at=?now)
)
```
- **幂等响应契约**：重复调用时两条业务语句均 0 行 → `tx_guard` 抛 `SQLITE_CONSTRAINT_CHECK`、零写入；调用方捕获该特定错误后读租约 `state`：`settled` → 视为**幂等成功**（不报错、不二次结算）；`active` → 真失败 503，可用同一 `txn_claim_id` 重试一次或由僵尸清理兜底；`expired` → 409 已由僵尸清理终结。调用方能明确区分「已结算」与「结算失败」。

**T-ZOMBIE（Worker 崩溃后的僵尸释放，尾量按最坏窗口计提）**：
Worker 崩溃时无法取得最后心跳之后的 `final_delta`，但逐 chunk 闸门保证这段未结算出站 ≤ `heartbeat_window_byte_cap`（256 KiB）。因此 T-ZOMBIE **不将全部 `reserved_bytes` 当作未使用额度释放**，而是把 `billed = min(reserved_bytes, heartbeat_window_byte_cap)` 按最坏值计提进 `bytes_out`，只释放 `release = reserved_bytes - billed`：
```
-- 代码层计算：billed = min(lease.reserved_bytes, settings.heartbeat_window_byte_cap)
--             release = lease.reserved_bytes - billed
-- 1) 预算结算（僵尸条件；SQL 内校验 billed + release = reserved_bytes 且 billed <= window）
UPDATE budget_state
SET bytes_reserved = bytes_reserved - ?release,
    bytes_out = bytes_out + ?billed,
    downloads_active = downloads_active - 1,
    d1_rows_estimated = d1_rows_estimated + 3,   -- state only：3 写行（见 §5.5）
    last_claim_id = ?txn_claim_id
WHERE day = ?day
  AND bytes_reserved >= ?reserved_bytes
  AND downloads_active >= 1
  AND bytes_out + ?billed <= (SELECT daily_byte_cap FROM settings WHERE id=1)
  AND d1_rows_estimated + 3 <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)
  AND ?billed + ?release = ?reserved_bytes
  AND ?billed <= (SELECT heartbeat_window_byte_cap FROM settings WHERE id=1)
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active'
              AND heartbeat_at < ?zombie_cutoff AND reserved_bytes = ?reserved_bytes)

-- 2) 标记 expired（完全相同的僵尸条件，且不修改 heartbeat_at → 实际 3 写行）
UPDATE download_leases SET state='expired'
WHERE lease_id=? AND state='active' AND heartbeat_at < ?zombie_cutoff AND reserved_bytes = ?reserved_bytes

-- 3) 断言
INSERT INTO tx_guard (v) SELECT 1 WHERE NOT (
  EXISTS (SELECT 1 FROM budget_state WHERE day=?day AND last_claim_id=?txn_claim_id)
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='expired')
)
```
心跳刷新后两条均 0 行、断言回滚，不释放任何预算；最坏计提保证「真实累计出站 ≤ `bytes_out`」在崩溃后仍成立，预算只会保守高估（≤256 KiB × 僵尸租约数），绝不低估。

**T-UPGRADE（Range 预期 206 但上游忽略 Range 返回 200，在任何响应体字节写出之前执行，完整 SQL）**：
```
-- grow = ?full_length - ?reserve_range > 0；?full_length 来自 HEAD 完整长度
-- 1) 预算扩容
UPDATE budget_state
SET bytes_reserved = bytes_reserved + ?grow,
    d1_rows_estimated = d1_rows_estimated + 3,
    last_claim_id = ?txn_claim_id
WHERE day = ?day
  AND bytes_reserved + bytes_out + ?grow <= (SELECT daily_byte_cap FROM settings WHERE id=1)
  AND d1_rows_estimated + 3 <= ?R_nonfinal
  AND (SELECT circuit_open FROM settings WHERE id=1) = 0
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active'
              AND heartbeat_at >= ?zombie_cutoff AND reserved_bytes = ?reserve_range
              AND content_length = ?full_length)

-- 2) 租约扩容（与 1) 的租约侧同谓词 + claim 守卫）
UPDATE download_leases
SET reserved_bytes = reserved_bytes + ?grow, content_length = ?full_length, heartbeat_at = ?now
WHERE lease_id=? AND state='active' AND heartbeat_at >= ?zombie_cutoff
  AND reserved_bytes = ?reserve_range AND content_length = ?full_length
  AND (SELECT last_claim_id FROM budget_state WHERE day=?day) = ?txn_claim_id

-- 3) 断言：预算扩容与租约扩容必须同时生效
INSERT INTO tx_guard (v) SELECT 1 WHERE NOT (
  EXISTS (SELECT 1 FROM budget_state WHERE day=?day AND last_claim_id=?txn_claim_id)
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active'
              AND reserved_bytes = ?reserve_range + ?grow AND content_length = ?full_length
              AND heartbeat_at = ?now)
)
```
R2（任一语句 0 行）→ 整批回滚 → 取消上游流并返回 429/503，**不输出任何响应体字节**。

### 5.3 缓存命中、HEAD 预检与 416 统一口径

**统一规则：任何合法但必然越界的 Range（归一化阶段判定）都在 T-ACQUIRE 之前直接返回 416，不计 `daily_download_cap`、不增加 `downloads_active`、不预占字节；缓存命中与上游路径口径完全一致。**

1. **安全前置（不可被缓存绕过）**：`CF-Connecting-IP` + Tier B + HMAC 验签 + §7.1 路径规范化 + 白名单（TTL ≤10s，D1 故障不沿用缓存）+ scope；
2. **获取 `full_length`**：缓存允许类型先查 `caches.default` 完整 200（命中则读其 `Content-Length`，跳过 GitHub HEAD）；未命中或不可缓存类型走 §7.5 受限 HEAD 预检；
3. **统一 `normalizeRange(range, full_length)`**：必然 416 → 直接返回 416 空体（不进 T-ACQUIRE）；否则算出精确 `reserve_bytes`；
4. **T-ACQUIRE**：实时校验暂停/熔断/全部配额，创建租约；
5. **响应**：缓存命中由 `cache.match()` 原生切片返回 206/200（§6.4 条件请求）；否则 GET 流式（§5.2 T-UPGRADE / T-TOPUP / T-FINAL）；
6. **T-ACQUIRE 之后的意外 416**（预检与缓存之间资源变化）：执行 T-FINAL（`final_delta=0`）原子释放并计一次下载请求，返回 416 空体。

### 5.4 UTC 日归属与权衡说明

**统一口径：按预占日（下载开始 UTC 日）归属。** `daily_byte_cap = 5 GiB/天` 表示「每个 UTC 日新增预占的字节预算」，一次下载从预占到 T-FINAL/T-ZOMBIE 全程只操作 `budget_state[预占日]` 一行；跨日下载（23:55→00:10）全部字节计入 23:55 所属日，新日请求由 T-INIT 独立创建预算行。

**权衡与诚实声明**：此口径与「严格自然日实际出站字节」不同，按 v1.1 审查第 4 项「明确归属日、两者不能混用」统一；仪表盘与 `docs/CONFIGURATION.md` 标注「按预占日统计」。代价是跨日长下载不计入次日预算；收益是**不存在跨日多事务工作流**，从架构上消除崩溃恢复窗口。若未来必须改为实际出站日归属，属独立架构变更。

**清理协调**：`budget_state` 保留 90 天，只删除 `day < today - 90 AND downloads_active = 0 AND NOT EXISTS (SELECT 1 FROM download_leases WHERE day = budget_state.day AND state='active')` 的行。

### 5.5 B2 写行成本账本（Schema / SQL / 账本三者一致，无重复扣减）

**数学模型（单一标量、无按租约保证金字段）**：
- `d1_rows_estimated` = 自当日开始所有已提交事务的**最坏写行预扣之和**，**单调递增**；
- `W_final_max = 4`：T-FINAL 同时更新 `state` 与 `heartbeat_at` 两个索引列 → budget 1 + lease 行 1 + 2 索引 = 4；
- `SETTLE_RESERVE = 4 × max_concurrent_downloads`（默认 12 行，只读自 `settings`）作为**常量预留池**，包含在 `d1_daily_write_budget` 内；
- **非终态事务守卫**：`d1_rows_estimated + W <= d1_daily_write_budget - SETTLE_RESERVE`；
- **终态事务守卫**：`d1_rows_estimated + W_final <= d1_daily_write_budget`（可用完整预算，含预留池）；
- 活跃租约数 ≤ `max_concurrent_downloads`，每个租约因 `state='active'` 条件最多执行一次终态，故终态总写行 ≤ `4 × max_concurrent_downloads = SETTLE_RESERVE`，**必然有预算余量**；不存在「保证金既计入累计预扣又二次扣除」的问题，也不存在按租约保证金残留。

写行系数：每张表行 1；`download_leases` 有 2 个二级索引，INSERT/DELETE 计 +2，UPDATE 每变更一个索引列计 +1；`access_logs` 有 1 个索引，INSERT/DELETE 计 +1；`tx_guard` 断言成功插入 0 行；`budget_state`、`settings`、`ip_quota`、`token_quota`、`admin`、`repo_daily_stats` 无二级索引。

| 事务 | 逐项实际写行 | 最坏实际 | 账本预扣 W | 守卫 |
|---|---|---|---|---|
| T-INIT + B1 公开读 | 初始化 0/1 + budget 1 | 2 | **2** | `R_nonfinal` |
| HEAD 预检 | 初始化 0/1 + budget 1 + head_ip_quota 1 | 3 | **3** | `R_nonfinal` |
| 授权申请 | 初始化 0/1 + budget 1 + ip_day 1 + ip_hour 1 | 4 | **4** | `R_nonfinal` |
| 管理员登录 | 初始化 0/1 + budget 1 + admin 1 | 3 | **3** | `R_nonfinal` |
| 管理员写操作 | 初始化 0/1 + budget 1 + ≤3 业务行 | 5 | **5** | `R_nonfinal` |
| T-ACQUIRE（含 B1） | 初始化 0/1 + budget 1 + lease 行 1 + 2 索引 2 + ip_day 1 + ip_hour 1 + token 1 | 8 | **12**（8 + 本租约终态 4） | `R_nonfinal` |
| T-HEARTBEAT（含 T-TOPUP） | budget 1 + lease 行 1 + heartbeat_at 索引 1 | 3 | **3** | `R_nonfinal` |
| T-UPGRADE | budget 1 + lease 行 1 + heartbeat_at 索引 1 | 3 | **3** | `R_nonfinal` |
| T-FINAL | budget 1 + lease 行 1 + heartbeat_at 索引 1 + state 索引 1 | 4 | **4**（单调累加） | 完整 `budget` |
| T-ZOMBIE | budget 1 + lease 行 1 + state 索引 1（不写 heartbeat_at） | 3 | **3**（单调累加） | 完整 `budget` |
| Tier C 聚合刷新（≤30s） | repo_daily_stats 1 + access_logs 行 1 + 索引 1 | 3 | **6 / 批**（保守） | `R_nonfinal` |
| 清理任务（每 100 请求，≤200 删除行） | `download_leases` 3×行数、`access_logs` 2×行数、其余表 1×行数 | ≤600 | `min(600, 3×L + 2×A + O)` | `R_nonfinal` |

`d1_daily_write_budget = 50,000` 为全局保守上限（D1 Free 100,000 留 50% 余量）；`meta.rows_written` 与 Dashboard Row Metrics 仅作监控复核。

### 5.6 Tier A / B / C、公开入口、7429 与撤销延迟

| 级别 | 用途 | 存储 | 一致性 | 失败策略 |
|---|---|---|---|---|
| Tier A 实时原子 | §5.0–5.5 全部预算转换、IP/令牌配额、授权配额 | D1 断言事务 | 全局原子 | Fail-closed |
| Tier B 短窗口快速拒绝 | **入口**：`/v1/auth/token`、`/v1/update`、`/v1/download/*`、`/gh/*`（不含 `/healthz`、`/admin/*`）；**key**：`CF-Connecting-IP` 与令牌 `jti`；**维度**：10s/60s 突发请求数 | isolate 内存固定容量 LRU（TTL 60s） | 本地近似，不替代 Tier A | 超阈值直接 429；内存满降级为仅 Tier A |
| Tier C 延迟聚合 | 按仓库统计、缓存 HIT/MISS、访问日志 | isolate 累加器 → `ctx.waitUntil` ≤30s 批量落库 | 最终近似 | 丢弃统计，不影响已获准下载 |

- `/healthz` 0 D1、返回 200 degraded，**必须**由 Dashboard WAF 严格限速（10 请求/分钟/IP）；另配 `/v1/status`、`/v1/update` 60/分钟与全站 600/分钟粗筛；
- `settings` 与 `repos` 各缓存 10 秒（**最大撤销延迟 10 秒**）；**D1 故障时绝不使用缓存白名单放行新下载/代理**；
- **7429 overloaded 策略**：只读/幂等查询退避重试 ≤2 次；预算事务因 `tx_guard` 回滚是幂等安全的，**仅允许以同一 `txn_claim_id` 重试一次**（若首次已提交但响应丢失，重试因 `state='active'` 失效而回滚，随后读租约 `state` 判定结果）；禁止用新 `claim_id` 盲目重试写事务。

### 5.7 故障矩阵

| 故障 | `/healthz` | `/v1/status` | `/v1/update` | 授权申请 | 新下载 / Git POST | 已开始流式下载 |
|---|---|---|---|---|---|---|
| D1 超时/过载 | 200 (degraded) | 503 或缓存状态标 degraded | 503 | 503 fail-closed | 503 fail-closed | 逐 chunk 闸门停流，尽力 T-FINAL |
| GitHub 上游异常/非法重定向 | 200 | 200 | 200（缓存清单） | 正常 | 502 安全失败 | 断开并 T-FINAL 原子结算 |
| 内部预算熔断 `circuit_open` | 200 (circuit_open) | 200 | 200（清单可读） | 429/503 | 拒绝新下载 | **T-HEARTBEAT 检查 circuit_open → R2 → 停流并 T-FINAL**（§5.2） |
| 管理员暂停下载 `downloads_paused` | 200 | 正常 | 正常 | 正常 | 503 `DOWNLOADS_PAUSED` | 已预占下载继续完成（心跳不检查此开关） |

### 5.8 数据生命周期与清理

机会式触发（每 100 请求或管理面板手动，单次 ≤3 条 DELETE、≤200 删除行，`ctx.waitUntil`，执行前按 §5.5 按表精确预扣 B2）。**清理任务最大扫描量 200 行/次**；单 isolate 内互斥信号量，多 isolate 并发由 `WHERE` 条件幂等（重复 DELETE 删 0 行）；积压行数在仪表盘展示。

| 表 | 保留期限 | 清理方式 |
|---|---|---|
| `ip_quota` | day 25h、hour 2h | `DELETE ... WHERE expires_at < ? LIMIT 100` |
| `token_quota` | 令牌 exp + 5 分钟 | `DELETE ... WHERE expires_at < ? LIMIT 100` |
| `download_leases` | settled/expired 立即；active 靠心跳 TTL 60s | 先逐条 T-ZOMBIE 原子释放，再 `DELETE ... WHERE state != 'active' LIMIT 100` |
| `budget_state` | 90 天且无活跃租约 | 按 §5.4 条件删除 `LIMIT 10` |
| `repo_daily_stats` | 90 天 | `DELETE ... WHERE day < ? LIMIT 50` |
| `access_logs` | 容量硬上限 2,000 行且 ≤30 天 | 超限时按 id 升序分批 `LIMIT 100` 删除 |

`DELETE ... LIMIT` 在 SQLite/D1（`workerd`）的支持情况列入 §10 真实 Runtime 验证清单；若不支持则用 `WHERE id IN (SELECT id FROM ... LIMIT ?)` 等价写法。

### 5.9 业务不变量与守恒证明（R1 通过 ≠ 业务正确）

- **I1 字节守恒（保守上界）**：`bytes_out + bytes_reserved <= daily_byte_cap`；`bytes_out` 只增不减。逐 chunk 闸门保证真实出站 ≤ 上次心跳已结算字节 + 当前剩余预占；正常/断连/心跳失败由 T-FINAL 精确结算；Worker 崩溃由 T-ZOMBIE 按 `heartbeat_window_byte_cap` 最坏计提进 `bytes_out`，因此**真实累计出站字节 ≤ `bytes_out` 恒成立**，内部预算不会被低估（只对僵尸尾量高估 ≤256 KiB × 僵尸数，由 50% 余量吸收）。不宣称崩溃场景精确统计字节（与 PLAN v1.1 第 7 项一致）。
- **I2 租约预占一致**：`budget_state[day].bytes_reserved = SUM(download_leases.reserved_bytes WHERE state='active' AND day=该日)`；T-ACQUIRE/T-HEARTBEAT/T-UPGRADE/T-FINAL/T-ZOMBIE 同事务同步更新并断言。
- **I3 并发名额一致**：`budget_state[day].downloads_active = COUNT(download_leases WHERE state='active' AND day=该日)`。
- **I4 B2 账本守恒（可由测试环境事务写行计数验证）**：`d1_rows_estimated` 单调累计各事务最坏写行；非终态事务上限 `d1_daily_write_budget − 4×max_concurrent_downloads`；活跃租约 ≤ `max_concurrent_downloads` 且每个最多执行一次终态（`state='active'` 幂等），终态最多消耗 `4×max_concurrent_downloads`，必在完整预算余量内。该等式由测试环境按事务计数 `meta.rows_written` 验证，而非生产库逐租约明细字段查询。
- **I5 写行不低估**：§5.5 每事务 `W ≥ 最坏实际写行`（含两个租约索引与 DELETE 索引）。
- **I6 配额窗口有效**：`ip_quota`/`token_quota` 过期时 `count=1`，断言以本事务 `last_claim_id` 为准。

---

## 6. 缓存与 Range 设计

### 6.1 核心原则

**正确下载是硬要求，缓存是优化项。** 绝不把整包读入 `arrayBuffer()` / `text()` 后在内存切片（128 MB isolate 限制）。

### 6.2 平台原生 Range 切片机制（已核实）

- `cache.put()` 仅接受 GET 且非 206，返回 `undefined` 无论是否存成功，单对象上限 512 MB；
- `cache.match(request)` 尊重请求 `Range`：缓存中存在带 `Content-Length` 的完整 200 时原生返回 206，Worker 侧零整包缓冲；越界 416；不跨机房、Dashboard 预览无效果；
- Cloudflare Cache API 文档列出 `Range`、`If-Modified-Since`、`If-None-Match`，**未列出 `If-Range` 原生处理**；因此 `If-Range` 由应用层验证后再决定是否向 `cache.match()` 传递 `Range`；
- 来源：https://developers.cloudflare.com/workers/runtime-apis/cache/

### 6.3 缓存策略与异常状态矩阵

| 资源 | 默认行为 | 缓存键（无 Range/令牌/签名 query） | TTL |
|---|---|---|---|
| Git Smart HTTP | 不缓存（`no-store`） | — | — |
| 动态授权 / 更新检查 / 管理接口 | 不缓存（`no-store`） | — | — |
| Raw 分支 / Commit SHA | 短 / 较长缓存 | 规范化 `owner/repo/raw/ref/path` | 300 s / 86400 s |
| Codeload 分支 / Tag·SHA | 短 / 较长缓存；**不承诺 Range** | 规范化 `owner/repo/archive/ref` | 300 s / 86400 s |
| Release 附件 / APK | **默认关闭**；开启后仅不可变版本化且 ≤`cache_max_bytes` | 规范化 `owner/repo/release/tag/asset` | 86400 s |

写入仅当上游 200、有 `Content-Length <= cache_max_bytes`、无 `Set-Cookie`/`Location`/签名 query；缓存分支用实际字节计数流，超 `cache_max_bytes` 立即仅 `cancel()` 缓存分支；`tee()` + `ctx.waitUntil(cache.put(...))` 捕获所有异常。

**缓存分支异常状态矩阵**（任一异常均只影响缓存分支，客户端分支始终独立、继续完成下载）：

| 异常 | 缓存分支处理 | 客户端分支 |
|---|---|---|
| 实际字节超 `cache_max_bytes` | `cancel()` 缓存读流，放弃 `cache.put` | 正常完成 |
| `cache.put` 抛错 / 413 / resolve undefined | 吞掉异常，记诊断日志 | 正常完成 |
| 缓存流提前结束 / 超时 | 结束缓存分支，不写入不完整对象 | 正常完成 |
| 客户端取消 / `request.signal` abort | 结束缓存分支，按 T-FINAL 结算租约 | 停止传输 |

### 6.4 Range 与条件请求（含 `If-Range` 不匹配时剥离 Range）

- 仅单段 `Range`；多段 → 忽略 Range 返回完整 200；
- `If-Range` 应用层处理：先以**不带 Range** 的缓存键读取完整 200 的 `ETag`/`Last-Modified`；
  - 匹配 → 以带 `Range` 的请求调 `cache.match()` 返回 206/416；
  - **不匹配** → 构造传给 `cache.match()` 的请求时**显式不携带 `Range`**（避免得到 206），再按 `If-None-Match`/`If-Modified-Since` 判定 304 或完整 200；
- 无 `If-Range` 的单段 `Range` → 带 `Range` 的 `cache.match()`；最多 2 次 `cache.match()`；
- 上游路径：转发 Range 与条件头，`redirect: 'manual'` 逐跳校验；206/416 净化透传（416 清空响应体）；200 按 §6.3 尽力写缓存；
- 中断：`request.signal` abort / 流 `cancel` → Tier C 汇总，并 T-FINAL 原子结算。

### 6.5 开发阶段验证（真实 `workerd`，不部署生产）

缓存命中原生 206/416 切片且内存峰值不随文件大小增长；`If-Range` 不匹配时实际传给 `cache.match()` 的请求不含 `Range`；缓存异常状态矩阵全项；30–40 MB 大文件无整包缓冲。

---

## 7. 代理、白名单与上游安全

### 7.1 路径解析、编码与路由无歧义

**诚实边界**：`Request.url` 不能保证保留客户端 request-target 原始字节（边缘/运行时可能已归一化）。安全不依赖「发现 `..`」，而依赖「校验口径与实际上游 URL 完全一致」：

1. 解析路径段 → 每段仅一次 `decodeURIComponent`（失败 403）→ 拒绝解码后仍含残留百分号转义（`%252e%252e` 解码一次得 `%2e%2e`，直接拒绝）、`.`/`..`、NUL、控制字符、反斜杠、`%2f`/`%5c` → `encodeURIComponent` 重编码一次 → **只由规范段与固定模板重建上游 URL**；白名单与 scope 基于同一规范段；
2. `owner`/`repo` 仅 `^[A-Za-z0-9._-]+$`，不含 `%`，规范小写，repo ≤100 字符；
3. 可能含 `/` 的 `tag`/`ref` 统一使用 **UTF-8 base64url**（`A-Za-z0-9-_`，无 `/`/`%`/填充），服务端解码后按 `/` 分段重建上游路径；
4. asset / raw 文件名允许空格、`+`、`.`、`-`、`_`、括号、中文及合法百分号编码，按单段一次解码重编码，拒绝残留转义、点段与分隔符编码；
5. 客户端代理 query 一律拒绝（Git `service=git-upload-pack` 除外）。

### 7.2 统一授权入口

`/gh/*` 与 `/v1/download/*` 必经 `whitelist.ts`：安全前置（§5.3 步骤 1）→ 缓存命中或 HEAD 预检 → §5.3 统一 `normalizeRange` → §5.2 T-ACQUIRE → 代理。

### 7.3 上游逐跳重定向校验

`fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) })` ≤5 跳；逐跳校验 https/443/无 userinfo/精确主机白名单（`github.com`、`codeload.github.com`、`raw.githubusercontent.com`、`release-assets.githubusercontent.com`、`objects.githubusercontent.com`）；签名主机仅允许来自已授权 `github.com/{owner}/{repo}/releases/download/...` 的重定向链并携带授权上下文；绝不返回上游 `Location`，剥离 `Set-Cookie`/`WWW-Authenticate`/签名参数，请求仅放行最小头白名单。

### 7.4 代理路径映射

| 客户端路径 | 上游重建路径 | 方法 | Range |
|---|---|---|---|
| `/gh/{o}/{r}.git/info/refs?service=git-upload-pack` | `https://github.com/{o}/{r}.git/info/refs?service=git-upload-pack` | GET | 不适用 |
| `/gh/{o}/{r}.git/git-upload-pack` | `https://github.com/{o}/{r}.git/git-upload-pack` | POST（pkt-line，流式体 ≤1 MiB，保留 `Git-Protocol`/`Accept`/`Content-Type`） | 不适用 |
| `/v1/download/{o}/{r}/releases/download/{b64u(tag)}/{asset}` | `https://github.com/{o}/{r}/releases/download/{decoded_tag}/{decoded_asset}` | GET/HEAD | 支持 |
| `/gh/{o}/{r}/archive/refs/{heads\|tags}/{b64u(ref)}.{zip\|tar.gz}` | `https://codeload.github.com/{o}/{r}/zip\|tar.gz/refs/{heads\|tags}/{decoded_ref}` | GET/HEAD | 不支持 |
| `/gh/{o}/{r}/raw/{b64u(ref)}/{path...}` | `https://raw.githubusercontent.com/{o}/{r}/{decoded_ref}/{decoded_path}` | GET/HEAD | 支持 |

`git-receive-pack`、含 `receive-pack` 的路径或 `service`、`Upgrade`/101、非白名单方法一律 403。

### 7.5 HEAD 预检、Range 归一化与 GET 响应一致性

1. **阶段 0（本地）**：安全前置，无上游请求；
2. **阶段 1（受限 HEAD 预检）**：`HEAD` + `redirect: 'manual'` ≤5 跳、10s 超时、不读体；受 B1、IP/令牌配额与 `head_ip_hour_cap` 约束；得到 `full_length` 及可选的 `ETag`/`Last-Modified`；失败/缺长度 → 502；
3. **阶段 2（统一 `normalizeRange`，在 T-ACQUIRE 之前）**：
   - `bytes=start-end`：`end_eff = min(end, full_length-1)`；`start > end` 或 `start >= full_length` → **直接 416**（不进 T-ACQUIRE）；`reserve = end_eff - start + 1`；
   - `bytes=start-`：`end_eff = full_length-1`；`reserve = full_length - start`；
   - `bytes=-N`（N>0）：`start = max(0, full_length - N)`；`reserve = full_length - start`；`N=0` → 直接 416；
   - 多段 Range 或无效语法 → 忽略 Range 按完整 200，`reserve = full_length`；
4. **阶段 3（T-ACQUIRE）**：预占失败 → 429/503，绝不发 GET；
5. **阶段 4（GET 流式一致性校验）**：
   - **206**：从 `Content-Range: bytes <s>-<e>/<full>` 解析 `full`；`full != full_length` → 取消流 502 并按 T-FINAL 释放；**`(s, e)` 必须与 `normalizeRange` 预期 `(start, end_eff)` 完全一致**，否则 502；区间长度须 ≤ `reserve_bytes`；
   - **ETag/Last-Modified**：若 HEAD 与 GET 均带 `ETag` 或均带 `Last-Modified`，值必须一致，否则视为资源变化 → 取消流 502 并按 T-FINAL 释放；缺失则不校验；
   - **200（上游忽略 Range）**：**在写出任何响应体字节之前**执行 §5.2 T-UPGRADE 扩容预占；失败则取消上游流 429/503，不输出字节；
   - **416**：执行 T-FINAL（`final_delta=0`）原子释放，返回 416 空体；
6. 预检 ≤5 次上游子请求（Free 50/请求内）、不传响应体。

### 7.6 Git Smart HTTP 未知长度独立流程

1. 安全前置 + §3.4 流式请求体 1 MiB 限制（不依赖 `Content-Length`，逐 chunk 累计，超限 413）；
2. `content_length = NULL`，初始 `reserve_bytes = min(unknown_size_reserve, 当日剩余预算)`（32 MiB），执行 T-ACQUIRE；
3. 透传 `Git-Protocol`/`Accept`/`Content-Type` 与 pkt-line 二进制体，`Cache-Control: no-store`；
4. T-HEARTBEAT 内置 T-TOPUP 追加预占（SQL 内校验单次 ≤32 MiB、总量 ≤512 MiB 硬上限、当日字节与 B2 预算）；
5. 结束/中断/超限 → T-FINAL；超限 `QUOTA_EXHAUSTED`；**不支持超过 512 MiB 的超大型 Git 克隆**，在文档中明示。

---

## 8. Web 管理面板、初始化与 AI Agent 接入指南

### 8.1 管理面板

单管理员；仪表盘（「今日 UTC（按预占日）」与「累计」分明，B0 监控提示、B1/B2/B3 剩余与熔断状态、清理积压行数）、仓库管理、下载保护设置（阈值全可调）、**更新清单管理**（§3.3）、访问日志、AI Agent 接入指南；指南正文由 `protocol/agent-guide.ts` 单一来源生成，页面最底部一键复制，不含任何凭据，协议变更自动同步。

### 8.2 管理员初始化与密钥权威

**唯一权威：D1 `admin.password_hash`；不使用 `ADMIN_PASSWORD` / `ADMIN_PASSWORD_HASH` 环境变量。**

1. 本地 `node scripts/hash-password.mjs` 生成 PBKDF2-SHA256 哈希；
2. 所有者在 Dashboard D1 Console 执行 `INSERT INTO admin (id, password_hash, password_epoch, updated_at) VALUES (1, '<hash>', 1, <unix_ts>)`；
3. 面板改密更新 D1 并 `password_epoch + 1`，旧 Session 失效；Worker 回滚不改变 D1 密码与 epoch；
4. **Dashboard Secrets（仅这些）**：`TOKEN_SECRET`、`SESSION_SECRET`、`IP_HASH_SECRET`，管理端导入可选 `GITHUB_TOKEN`；
5. **PBKDF2 完整参数契约**：`PBKDF2-HMAC-SHA256`，盐 16 字节 `crypto.getRandomValues`，派生密钥 32 字节，迭代次数默认 100,000（开发阶段在真实 `workerd` 上按 Free 10 ms CPU 预算实测调参并固化到配置，登录路径唯一消耗）；格式 `pbkdf2$<iter>$<salt_b64>$<hash_b64>`；校验使用恒定时间字节比较；
6. Session：`__Host-` Cookie（HttpOnly、Secure、SameSite=Strict）+ HMAC 签名载荷含 `epoch`/`exp`/`csrf`；CSRF double-submit + `Origin`/`Sec-Fetch-Site`；登录失败计数与锁定写 `admin`（已计入 §5.5 B2 账本）。

---

## 9. 构建产物与部署接口

- 本地 Node 打包生成 `dist/worker.js`：单文件 ES module，零 npm 运行时依赖，内含管理面板，≤64 MiB、**启动 ≤1 s**、Free CPU ≤10 ms/请求；
- D1 初始化/升级脚本 `migrations/0001_init.sql`（与 `data/schema.sql` 一致，**含 `settings` 单行初始化 INSERT**），Dashboard D1 Console 执行；
- Dashboard 配置：D1 Binding 变量名 `DB`；§8.2 的 Secret；Custom Domain `gh.bobvane.top`；Compatibility date ≥ `2026-11-17` 且标准 `TransformStream` 可用；**WAF 速率规则（硬前置）**；
- 更新代码只替换 `dist/worker.js`，不动 D1 绑定与数据；提供版本历史回滚说明；
- **不配置**：Workers Caching（需 Wrangler）、Rate Limiting binding（Dashboard 不可配）、Analytics Engine binding；
- **目标环境实测清单（开发阶段、不部署生产）**：真实 `workerd` 下的 `TransformStream` 兼容构造、`request.signal` abort、`DELETE ... LIMIT` 支持、Cache API `Range` 切片与 `If-Range` 行为、Dashboard 粘贴/保存/Deploy 单文件流程与启动时间。

---

## 10. 一次性开发前的验证清单（不部署生产）

对每个事务验证 **R1 全成功 / R2 任一语句 0 行 / R3 异常与进程崩溃**，并同时断言 §5.9 不变量 I1–I6：

1. **B2 账本守恒**：按 §5.5 逐事务统计 `meta.rows_written` 与 `d1_rows_estimated`；非终态严守 `budget − 4×max_concurrent_downloads`；B2 耗尽后心跳停流且 T-FINAL 仍能用预留池完成；清理 DELETE 按表精确系数预扣；无重复扣减、无残留。
2. **T-INIT / B1**：首次启动与每日首请求正确创建 `budget_state` 行；非下载请求 `requests` 精确 +1，下载请求不重复计数。
3. **T-ACQUIRE**：全条件满足时 IP 日/小时与令牌三条计数都带本次 `claim_id`；任一条件不满足/0 行/崩溃 → 四表零部分写入；过期配额窗口 `count` 重置为 1。
4. **心跳/结算/僵尸三条字节路径**：正常完成、客户端断连、心跳失败停流的 T-FINAL 精确结算；Worker 崩溃后 T-ZOMBIE 按 `heartbeat_window_byte_cap` 最坏计提进 `bytes_out`，断言真实出站 ≤ `bytes_out`；僵尸谓词在心跳刷新后不释放预算；T-FINAL 重复调用返回幂等成功且与真失败可区分。
5. **心跳熔断**：`circuit_open=1` 时 T-HEARTBEAT 返回 R2 并停流；`downloads_paused=1` 时已预占下载心跳继续成功。
6. **T-TOPUP / T-UPGRADE / Git**：未知长度 >32 MiB 追加预占，SQL 内 512 MiB 硬上限生效；上游忽略 Range 返回 200 时 T-UPGRADE 完整断言、响应体 0 字节前完成、失败不输出；Git POST 流式 1 MiB 限制（含分块）。
7. **Range 与缓存 416 统一**：`start-end`、`start-`、`-N`、超界截断、多段 Range；必然越界 Range 在 T-ACQUIRE 前返回 416 且不计下载；缓存命中与上游口径一致；GET 206 的 `Content-Range` 区间与 ETag/Last-Modified 一致性校验。
8. **缓存与异常矩阵**：真实 `workerd` 下原生切片、`If-Range` 不匹配剥离 `Range`、§6.3 异常状态矩阵、30–40 MB 大文件无整包缓冲。
9. **更新元数据与管理**：`release_manifest` 必填 sha256；登录失败/清零写行计入 B2；PBKDF2 参数在 Free CPU 内实测；初始化唯一权威、改密 Session 失效、CSRF、AI Agent 指南复制与版本一致性。
10. **路径与代理**：合法资源通过；`..`/`%2e%2e`/`%252e%252e`/`%2f`/`%5c`/`%00` 拒绝；Git `git-upload-pack` POST 放行、`git-receive-pack` 拒绝；HEAD 不计入 B3。

## 11. 明确不做的扩张

不新增用户体系、设备注册、多租户、私有仓库、任意 URL 代理、Git LFS、Submodule 自动代理、复杂微服务；不因缓存优化牺牲下载可靠性；不把生产凭据写入公开仓库；本轮不进行生产部署。
