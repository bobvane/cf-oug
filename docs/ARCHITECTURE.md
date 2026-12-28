# CF-OUG 整体架构设计（ARCHITECTURE.md）

> 版本 v1.2（2026-12-28）。基于 v1.1 审查意见修订，解决全部 9 项问题，重点重建租约生命周期、结算原子性、崩溃恢复与 UTC 日归属。
> 依据 `docs/PLAN.md` v1.1 与所有者对 8 项审查结论的批准编写。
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
| 安全模型 | 仓库白名单 + HMAC 短期范围令牌 + 分层限流 + 单事务预算状态机 + 保守熔断；**目标是提高滥用成本，不是官方客户端身份认证** |
| 缓存 | `caches.default` 手动缓存，仅缓存完整 200，命中后由平台原生 Range 切片返回 206；缓存是优化项，Release/APK 附件缓存默认关闭 |
| 故障策略 | 安全检查失败（D1 不可用/过载）→ 拒绝所有新下载与代理请求（fail-closed）；统计失败 → 不影响已获准的流式下载 |

### 0.1 三个核心风险的架构结论

1. **动态授权的实际防滥用能力**：公开授权接口必然可被任何人调用，HMAC 只证明令牌由服务端签发，不证明申请者是官方 App。采用「公开授权 + 授权接口限流 + 短 TTL + 资源范围绑定 + 下游 IP/令牌/全局多重配额」的分层成本模型；最终防线是全局预算熔断，不依赖客户端身份。
2. **D1 原子计数瓶颈**：分 Tier A（实时原子安全计数与字节预占/结算）/ Tier B（isolate 内短窗口快速拒绝）/ Tier C（延迟聚合统计）。**v1.2 核心改进**：所有预算状态转换（预占、心跳续期、增量结算、最终结算、过期释放、跨日迁移）都是**单个 `db.batch()` SQLite 事务内的原子状态机**，全部业务条件写入同一条权威 `UPDATE ... WHERE ... RETURNING` 的 WHERE 子句，写操作用 `last_claim_id` 或 `EXISTS(active lease)` 同守卫，进程崩溃前事务回滚、提交后全部生效，无需依赖运行时逆补偿。
3. **缓存完整 200 再切片 206**：**不在 Worker 内读取整包到 `arrayBuffer()` 再手工切片**。Cloudflare Cache API 的 `cache.match()` 对带 `Range` 的请求会直接从缓存中的完整 200 响应（需带 `Content-Length`）原生返回 206/416；缓存写入受实际字节硬上限约束，失败只取消缓存分支，绝不影响客户端下载。

### 0.2 审查意见落实索引（v1.0 + v1.1）

| 版本 | # | 问题 | 落实章节 |
|---|---|---|---|
| v1.0 | 1–12 | 字节预算、事务原子性、更新元数据、路径编码、公开入口、写行预算、清理、撤销延迟、Cache 实际字节、条件请求、协议一致、管理员初始化 | §3.3、§5.6、§6、§7.1、§8.2 |
| v1.1 | 1 | 10 分钟租约中断正常大文件下载 | §5.1、§5.2、§5.3 |
| v1.1 | 2 | 结算非原子导致永久预算泄漏 | §5.0、§5.2 |
| v1.1 | 3 | 多条件占用进程崩溃时部分占用 | §5.0、§5.3 |
| v1.1 | 4 | UTC 日切换预算归属 | §5.4 |
| v1.1 | 5 | `request.url` 非原始字节、双编码 | §7.1 |
| v1.1 | 6 | Release Tag 含 `/` 路由歧义 | §3.1、§7.1、§7.4 |
| v1.1 | 7 | Content-Length 预检与预占顺序 | §5.1、§7.5 |
| v1.1 | 8 | HEAD 请求预算口径 | §3.1、§5.1 |
| v1.1 | 9 | B1/B2 写行成本账本 | §2.2、§5.5 |

---

## 1. 模块划分与依赖（单文件构建视角）

源码采用模块化 TS/JS，构建时打包为单一零依赖 ES module；模块依赖为单向，无环：

```
src/
  index.ts                 入口：fetch(request, env, ctx)，路由分发、B1 总请求预算闸、顶层异常兜底
  config.ts                默认配置、环境变量解析、配置 TTL 缓存
  types.ts                 Env / 协议 / DB 行类型定义
  lib/
    http.ts                响应构造、统一错误码、头净化、JSON 解析
    crypto.ts              WebCrypto：HMAC 令牌签发/校验、PBKDF2、Session、CSRF、IP 哈希
    ip.ts                  可信 IP 提取（CF-Connecting-IP）、规范化
    path.ts                路径解析、base64url ref/tag、单段解码重编码、上游 URL 重建
    stream.ts              出站字节计数流、心跳驱动流、硬上限截断流、中断回调、按 UTC 日分桶
    time.ts                UTC 日窗口、时间戳
  data/
    schema.sql             D1 建表与索引（初始化与升级脚本）
    db.ts                  参数化查询封装、batch 事务、7429 退避、meta.rows_read/written 累计
    budget.ts              §5 核心：单事务预算状态机、心跳、增量结算、跨日迁移、清理
    settings.ts            配置/白名单读取与 isolate 短 TTL 缓存
    logs.ts                限量环形访问日志
  auth/
    admin.ts               管理员登录、Session Cookie、CSRF、密码校验与改密
    client.ts              客户端动态令牌签发与范围校验
  proxy/
    whitelist.ts           统一仓库授权入口（所有代理请求必经）
    upstream.ts            有限重定向逐跳校验、精确主机白名单、头净化、HEAD 预检
    git.ts                 Git Smart HTTP（仅 git-upload-pack）
    release.ts             Release 信息与附件/APK 下载（主场景）
    codeload.ts            ZIP/TAR.GZ 源码归档
    raw.ts                 Raw 文件
  cache/
    cache.ts               完整 200 缓存读/写、实际字节上限、Range/条件请求、HIT/MISS 统计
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

## 2. 数据库结构（D1 / SQLite）

约束：参数化查询；无交互式事务；热预算行不建索引；单行 ≤2 MB；查询结果 ≤50 MB；SQL ≤100 KB；绑定参数 ≤100。D1 `db.batch()` 在单个 SQLite 事务中执行，抛错整体回滚。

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
  owner TEXT NOT NULL,                  -- 规范小写
  repo TEXT NOT NULL,                   -- 规范小写
  enabled INTEGER NOT NULL DEFAULT 1,
  is_public INTEGER NOT NULL DEFAULT 1,
  public_checked_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(owner, repo)
);

-- 全局配置与限额（单行，读取进 isolate TTL 缓存）
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  protocol_version TEXT NOT NULL,
  api_version TEXT NOT NULL,
  downloads_paused INTEGER NOT NULL DEFAULT 0,
  circuit_open INTEGER NOT NULL DEFAULT 0,
  circuit_reason TEXT,
  worker_daily_request_cap INTEGER NOT NULL DEFAULT 20000, -- 所有非 /healthz 入口的 Worker 总请求预算
  daily_download_cap INTEGER NOT NULL DEFAULT 5000,        -- 业务下载次数预算
  daily_byte_cap INTEGER NOT NULL DEFAULT 5368709120,      -- 5 GiB 业务出站字节预算
  d1_daily_write_budget INTEGER NOT NULL DEFAULT 50000,    -- D1 写行预扣总预算（含心跳/结算/清理/管理）
  unknown_size_reserve INTEGER NOT NULL DEFAULT 33554432,  -- 未知长度会话预占（Git）
  warn_ratio REAL NOT NULL DEFAULT 0.7,
  per_ip_hour_cap INTEGER NOT NULL DEFAULT 120,
  per_ip_day_cap INTEGER NOT NULL DEFAULT 600,
  head_ip_hour_cap INTEGER NOT NULL DEFAULT 60,            -- HEAD 预检单独限流
  per_token_day_cap INTEGER NOT NULL DEFAULT 40,
  max_concurrent_downloads INTEGER NOT NULL DEFAULT 3,
  auth_ip_hour_cap INTEGER NOT NULL DEFAULT 20,
  auth_ip_day_cap INTEGER NOT NULL DEFAULT 100,
  whitelist_cache_ttl_ms INTEGER NOT NULL DEFAULT 10000,   -- 最大撤销延迟 10 秒
  settings_cache_ttl_ms INTEGER NOT NULL DEFAULT 10000,
  heartbeat_interval_ms INTEGER NOT NULL DEFAULT 15000,    -- 活跃流心跳间隔 15 秒
  lease_heartbeat_ttl_ms INTEGER NOT NULL DEFAULT 60000,   -- 超过 60 秒无心跳才视为僵尸租约
  cache_release_attachments INTEGER NOT NULL DEFAULT 0,
  cache_max_bytes INTEGER NOT NULL DEFAULT 33554432,       -- 32 MiB
  updated_at INTEGER NOT NULL
);

-- 当前 UTC 日的全局预算单行（所有硬条件集中在同一行，热行无索引）
-- 不变量：每日 bytes_out + bytes_reserved <= daily_byte_cap
CREATE TABLE IF NOT EXISTS budget_state (
  day TEXT PRIMARY KEY,                 -- YYYY-MM-DD (UTC)
  requests INTEGER NOT NULL DEFAULT 0,  -- 内部 Worker 总请求数（非 /healthz）
  downloads INTEGER NOT NULL DEFAULT 0, -- 已预占的下载次数
  downloads_active INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0, -- 已结算的该 UTC 日实际出站字节
  bytes_reserved INTEGER NOT NULL DEFAULT 0, -- 该 UTC 日进行中下载的剩余预占字节
  d1_rows_estimated INTEGER NOT NULL DEFAULT 0, -- 全局原子预扣的 D1 写行估算
  cache_hits INTEGER NOT NULL DEFAULT 0,
  cache_misses INTEGER NOT NULL DEFAULT 0,
  denied INTEGER NOT NULL DEFAULT 0,
  circuit_triggered INTEGER NOT NULL DEFAULT 0,
  last_claim_id TEXT                    -- 最近一次成功预占的随机 claim_id（同守卫写用）
);

-- 按 IP / 令牌的短周期计数（带过期时间）
CREATE TABLE IF NOT EXISTS ip_quota (
  key TEXT PRIMARY KEY,                 -- "<day>|<ip>"、 "<hour>|<ip>" 或 "<hour>|head|<ip>"
  count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS token_quota (
  jti TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- 下载租约（字节预占与并发名额的权威记录；由心跳续期，不设固定总时长）
CREATE TABLE IF NOT EXISTS download_leases (
  lease_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,                    -- 当前预占所属 UTC 日（跨日迁移更新）
  ip TEXT NOT NULL,
  scope TEXT NOT NULL,
  reserved_bytes INTEGER NOT NULL,      -- 当前日剩余预占字节
  accounted_bytes INTEGER NOT NULL DEFAULT 0, -- 本次预占周期内已结算字节
  total_accounted_bytes INTEGER NOT NULL DEFAULT 0, -- 整个下载累计已结算字节
  content_length INTEGER,               -- 已知则记录，未知为 NULL
  state TEXT NOT NULL DEFAULT 'active', -- active | settled | expired
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,        -- 最近一次活跃心跳；超过 TTL 才视为僵尸
  last_claim_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_leases_heartbeat ON download_leases(heartbeat_at);

-- 更新元数据清单（更新检查唯一权威来源）
CREATE TABLE IF NOT EXISTS release_manifest (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'stable',
  version TEXT NOT NULL,
  version_code INTEGER NOT NULL,
  tag TEXT NOT NULL,                    -- 原始 tag 字符串（可含 /）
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

### 2.2 四类预算与写行成本账本（统一口径）

| 名称 | 约束对象 | 性质 | 计量 / 执行 | 失败策略 |
|---|---|---|---|---|
| **B0 平台请求额度** | 账户级 Workers Free 100,000 请求/天（共享） | 平台硬上限，Worker 无法实时读取 | Dashboard 用量监控 + WAF 前置拦截；内部预算留足余量 | 1027 不可由 Worker 阻止 |
| **B1 内部 Worker 总请求预算** `worker_daily_request_cap` | **所有非 `/healthz` 公开与管理入口** | 硬限制（全局原子） | 每请求一次 `budget_state` 条件 UPDATE（同时预扣 B2 写行成本）；`/healthz` WAF 严格限速且 0 D1 | D1 不可用 → 503 fail-closed |
| **B2 内部 D1 写行预算** `d1_daily_write_budget` | 本 Worker 全部 D1 写行（含请求闸、预占、心跳、结算、清理、管理） | **全局原子预扣的保守估算上限，非精确计量** | 每步按 §5.5 账本的最坏写行数 `W` 原子预扣到 `d1_rows_estimated`；`meta.rows_written` 与 Dashboard Row Metrics 仅监控复核 | 预扣失败 → 拒绝新写；心跳失败 → 中止流并尽力释放 |
| **B3 业务下载额度** `daily_download_cap` / `daily_byte_cap` / `max_concurrent_downloads` / `per_ip_*` / `per_token_*` | 下载与代理的并发、次数、字节 | 硬限制（全局原子预占） | §5.1–5.4 单事务状态机 | 拒绝新下载，已获准下载继续 |

**统一初始预算（全文一致，非已验证安全阈值）**：`worker_daily_request_cap = 20,000`/天、`d1_daily_write_budget = 50,000` 写行/天（D1 Free 硬上限 100,000，留 50% 余量）、`daily_byte_cap = 5 GiB`/天、`daily_download_cap = 5,000`/天，均按 UTC 日窗口。上线后按 Dashboard 实测吞吐、7429 频率与 Row Metrics 复核调整。

---

## 3. 客户端统一接入协议（v1）

### 3.1 端点一览（统一鉴权与预算口径）

| 方法 | 路径 | 用途 | 鉴权 | 计入 B1 | 计入 B3 |
|---|---|---|---|---|---|
| GET | `/healthz` | Worker 存活检查（0 D1 查询） | 无（WAF 严格限速） | 否（WAF） | 否 |
| GET | `/v1/status` | 服务状态、协议/API 版本、是否暂停 | **公开，令牌可选** | 是 | 否 |
| POST | `/v1/auth/token` | 申请短期范围令牌 | 无（严格限流） | 是 | 否（独立授权配额） |
| GET | `/v1/update` | 统一更新检查 | Bearer 令牌（scope=`update`） | 是 | 否 |
| GET/HEAD | `/v1/download/{owner}/{repo}/releases/download/{encodedTag}/{asset}` | Release 附件 / APK 下载 | Bearer 令牌（scope=`asset:`） | 是 | GET 计入；**HEAD 不计入 B3** |
| **GET** | `/gh/{owner}/{repo}.git/info/refs` | Git Smart HTTP 引用发现（仅 `service=git-upload-pack`） | Bearer 令牌（scope=`repo:`） | 是 | 会话预占（仅 POST 计下载） |
| **POST** | `/gh/{owner}/{repo}.git/git-upload-pack` | Git 只读数据传输（**允许 POST**） | 同上 | 是 | 会话预占 |
| GET/HEAD | `/gh/{owner}/{repo}/archive/refs/{heads\|tags}/{encodedRef}.{zip\|tar.gz}` | Codeload ZIP / TAR.GZ | Bearer 令牌（scope=`repo:`） | 是 | GET 计入；HEAD 不计入 B3 |
| GET/HEAD | `/gh/{owner}/{repo}/raw/{encodedRef}/{path...}` | Raw 文件 | Bearer 令牌（scope=`repo:`） | 是 | GET 计入；HEAD 不计入 B3 |
| GET/POST | `/admin/*` | 管理面板与 API | 管理员 Session + CSRF | 是 | 否 |

> `encodedTag` / `encodedRef` 为 UTF-8 字节的 **base64url 编码**（无填充、无 `/`、无 `%`），解决 tag/ref 含 `/` 的路由歧义（§7.1）。服务端生成 `/v1/update` 的 `downloadUrl` 时统一编码，客户端直接使用，不必自行构造。
> **Git POST 边界**：`git-upload-pack` 是只读协议（POST 仅发送 want/have pkt-line），必须放行；`git-receive-pack`、任何 `service=git-receive-pack`、路径含 `git-receive-pack`、`Upgrade` 头一律 403。
> **HEAD 口径**：计入 B1、IP/令牌请求频率与 `head_ip_hour_cap`，**不计入 `daily_download_cap`、`downloads_active`、`bytes_reserved`、`bytes_out`、并发租约**；仅返回净化后的响应头，不读响应体、不创建租约。

### 3.2 统一错误码

HTTP 状态码 + JSON `{ "error": { "code": "...", "message": "...", "retry_after": 60 } }`：

| code | HTTP | 含义 |
|---|---|---|
| `AUTH_REQUIRED` / `AUTH_INVALID` / `AUTH_EXPIRED` | 401 | 令牌缺失/无效/过期；客户端应重新申请 |
| `AUTH_RATE_LIMITED` | 429 | 授权申请超频 |
| `REPO_NOT_ALLOWED` | 403 | 非白名单仓库或路径不合法 |
| `REPO_WRITE_FORBIDDEN` | 403 | 任何写操作企图 |
| `RATE_LIMITED` | 429 | IP/令牌/HEAD 超频 |
| `QUOTA_EXHAUSTED` | 429/503 | 全局请求/字节/D1 写行预算耗尽 |
| `DOWNLOADS_PAUSED` | 503 | 管理员暂停下载 |
| `UPSTREAM_ERROR` | 502 | GitHub 上游异常、预检失败或缺少 Content-Length，安全失败 |
| `PROTECTION_UNAVAILABLE` | 503 | D1 检查失败，fail-closed 拒绝新下载 |
| `RANGE_NOT_SATISFIABLE` | 416 | Range 越界/非法 |

### 3.3 更新检查数据来源

**唯一权威：D1 `release_manifest` 表**，由管理员维护。**公开更新检查热路径绝不调用 `api.github.com`，也不抓取 GitHub 网页**。

| 字段 | 来源 | 可信性规则 |
|---|---|---|
| `version` | 管理员录入或从 GitHub Release tag 导入后确认 | 管理员确认 |
| `versionCode` | 管理员录入（Android 整数版本码，GitHub 无此字段） | 必填，不得猜测 |
| `downloadUrl` | **服务端按 `owner/repo/base64url(tag)/asset_name` 重建**，不存任意外链 | 保证与白名单及 `/v1/download/...` 一致 |
| `sha256` | 管理员从本地构建产物 `sha256sum` 或签名校验文件录入 | **必填 64 hex**；缺失时禁止发布；客户端安装前必须校验 |
| `mandatory` | 管理员标记 | 产品配置 |
| `releaseNotes` | 管理员录入或导入 GitHub Release `body` 后确认 | 纯文本/markdown，长度上限 16 KB，输出转义 |

**维护流程**：Web 管理面板 →「更新清单」→ 手工填写，或「从 GitHub Release 导入」：
1. 可选配置 Dashboard Secret `GITHUB_TOKEN`（PAT，仅管理端使用，不放入公开仓库；未配置时仅允许手工录入）；
2. 管理端 `POST /admin/releases/import` 请求 `https://api.github.com/repos/{owner}/{repo}/releases/latest`（`Accept: application/vnd.github+json`，`User-Agent: cf-oug`），处理 403/429 限流；
3. 返回 tag、body、assets 列表供管理员选择 asset、填写 `versionCode`、可信 `sha256`、`mandatory` 后保存；**导入不等于自动发布**；
4. `api.github.com` 仅出现在管理端独立上游白名单，永不进入公开代理白名单；
5. `/v1/update` 读取 `release_manifest`（isolate 内短 TTL 缓存 30s），返回统一 JSON；`sha256` 始终存在。

---

## 4. 动态授权设计

### 4.1 安全边界声明（写进 `docs/AUTHENTICATION.md`）

- 公开开源客户端无法隐藏永久密钥；**任何能访问 `gh.bobvane.top` 的调用方都可以调用 `/v1/auth/token` 获取合法短期令牌**。
- HMAC-SHA256 保证「令牌确实由本服务端签发、未被篡改、未过期、未越权」，**不证明调用方是官方 App**。
- 作用：提高滥用成本、限制单个 IP/令牌/全局资源消耗、让白名单与暂停开关生效；不是身份认证、防盗版或设备授权体系。
- 不采用客户端永久密钥、不引入设备注册、不做复杂设备指纹。

### 4.2 令牌格式与流程

```
token = base64url(JSON({v:1, iat, exp, scope, jti})) + "." + base64url(HMAC-SHA256(secret, payload))
```
- `scope`：`update`（仅 `/v1/update`，`/v1/status` 无需令牌）、`repo:<owner>/<repo>`（Git / Raw / Codeload）、`asset:<owner>/<repo>/<tag>/<asset>`（具体 Release 附件，APK 推荐）。
- TTL：默认 `update` 5 分钟、下载 15 分钟（管理员可调，上限 60 分钟）。
- `jti`：随机 16 字节；用于按令牌计数与轮换 `TOKEN_SECRET` 批量失效。
- 验签：WebCrypto HMAC verify，零 D1 写入；仅对需要下载/代理的请求进入 Tier A 计数。

### 4.3 分层防滥用

| 层 | 机制 | 作用与局限 |
|---|---|---|
| L1 授权申请限流 | `CF-Connecting-IP` 按小时/日原子计数（Tier A）+ isolate 内存短窗口（Tier B）+ 全局预算闸 | 阻止单 IP 批量刷令牌；换 IP 可绕过 |
| L2 令牌范围与 TTL | `asset:` 绑定具体仓库/版本/文件名，短 TTL | 跨仓库不可用、不可长期复用 |
| L3 下载多重配额 | 每令牌次数、每 IP 小时/日、并发租约、全局日请求/字节预算预占 | 同 IP 与全局预算封顶；多 IP 由全局预算兜底 |
| L4 管理员熔断 | `downloads_paused`、`circuit_open`、WAF 速率规则 | 一键止血，WAF 在 Worker 之前拦截 |
| L5 平台监控 | Dashboard Metrics / D1 Row Metrics + 告警 | 分钟级延迟与采样，无法保证先于 1027/D1 日限额触发 |

**可信 IP**：仅 `CF-Connecting-IP`；绝不读取客户端可控的 `X-Forwarded-For` / `X-Real-IP`。

---

## 5. 单事务预算状态机（解决 v1.1 全部阻断问题）

### 5.0 共同机制（所有预算状态转换遵循）

1. **单事务**：每个状态转换是一个 `db.batch()`（一个 SQLite 事务）。进程在提交前崩溃 → 整批回滚；提交后 → 全部生效。**不存在跨语句的崩溃窗口**。
2. **单一权威条件**：所有业务条件（全局预算 + IP/令牌配额 + 暂停/熔断）写入**同一条**对 `budget_state` 的 `UPDATE ... WHERE ... RETURNING` 的 WHERE 子句；匹配 0 行即零写入、直接拒绝。
3. **同守卫**：事务内其余写操作（租约 INSERT、IP/令牌 UPSERT、租约状态 UPDATE）都带同一守卫条件：
   - 预占类：以 `budget_state.last_claim_id = <claim_id>` 为守卫（由第 1 条语句设置，仅成功时写入）；
   - 结算/释放/过期类：以 `EXISTS (SELECT 1 FROM download_leases WHERE lease_id = ? AND state = 'active')` 为守卫，且 `budget_state` 算术使用 `MAX(0, ...)` 保证不会因边界值失败而与租约状态守卫不一致。
4. **幂等**：结算/释放带 `state='active'` 条件，重复调用为 0 行，绝不重复扣减或双重释放。
5. **无需逆补偿**：v1.1 的多语句逆补偿已全部移除。

### 5.1 活跃租约与心跳续期（解决阻断 1：长下载不被 TTL 打断）

**租约没有固定总时长上限**，只有「心跳活跃性」判定：
- 活跃流每 `heartbeat_interval_ms = 15s` 执行一次**心跳 + 增量结算事务**（§5.2）；心跳成功刷新 `download_leases.heartbeat_at`；
- 只有 `heartbeat_at < now - lease_heartbeat_ttl_ms (60s)`（连续 4 个周期无心跳）的租约才被清理任务判定为**僵尸租约**；
- 只要客户端正常接收、上游持续传输，心跳就不断续期，2 GB / 15 分钟甚至更长的下载不会被中断，仅受全局字节预算与 B2 写行预算约束；
- **心跳失败即停流**：心跳 UPDATE 返回 0 行（租约已被标记 expired/settled，或 D1 不可用/过载）→ 立即 `cancel()` 上游与出站流，停止传输，绝不出现「额度已释放而原下载继续」；
- **残余窗口有界**：心跳周期 15 秒、单 chunk 出站上限 256 KiB；僵尸租约判定需 60 秒无心跳，健康 Worker 必然已续期；仅当 Worker 存活但 D1 故障时出现最多 1 个 chunk（≤256 KiB）的尾量，且预算留 50% 余量吸收。

**心跳成本**：每 15 秒 1 次 D1 事务（约 3 写行）；15 分钟下载约 60 次 ≈ 180 写行，已计入 §5.5 账本与 B2 预扣。

### 5.2 增量结算与最终结算（解决阻断 2：结算原子性）

**出站流按 UTC 日分桶累计**：流循环对每个写出的 chunk 记录 `(utc_day, byte_count)` 到内存累加器；心跳时按日分别结算，保证字节归属实际传输日（§5.4）。

**单事务心跳 + 增量结算（同日，无跨日）**：
```
-- 语句 1：预算增量转移（同日）
UPDATE budget_state
SET bytes_reserved = MAX(0, bytes_reserved - ?delta),
    bytes_out = bytes_out + ?delta,
    d1_rows_estimated = d1_rows_estimated + ?W_step
WHERE day = ?day
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id = ? AND state = 'active')
  AND bytes_reserved >= ?delta
RETURNING ...
-- 语句 2：租约推进与心跳
UPDATE download_leases
SET heartbeat_at = ?, accounted_bytes = accounted_bytes + ?delta,
    reserved_bytes = reserved_bytes - ?delta,
    total_accounted_bytes = total_accounted_bytes + ?delta
WHERE lease_id = ? AND state = 'active'
```
两条语句同守卫 `state='active'` 且在同一事务：崩溃前全回滚、提交后全生效；0 行即停流。每次心跳同时按 §5.5 预扣本次事务的 B2 写行成本；若语句 1 因 `bytes_reserved < delta` 返回 0 行，则语句 2 同守卫 0 行，流停止并按异常路径记录，绝不出现预算已扣而租约未推进。

**最终结算（正常完成 / 客户端中断 / 流取消）**：
```
-- 语句 1：释放该租约在当前日的剩余预占，并把最后一段 delta 计入 bytes_out
UPDATE budget_state
SET bytes_reserved = MAX(0, bytes_reserved - ?reserved_remaining),
    bytes_out = bytes_out + ?final_delta,
    downloads_active = MAX(0, downloads_active - 1)
WHERE day = ?day
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id = ? AND state = 'active')
-- 语句 2：租约终结
UPDATE download_leases SET state = 'settled', heartbeat_at = ?
WHERE lease_id = ? AND state = 'active'
```
无两步崩溃窗口；重复调用两条均 0 行；`reserved_remaining` 与 `final_delta` 由内存累加器计算，受心跳硬上限约束。

**僵尸租约过期释放（清理任务）**：
```
-- 语句 1：先释放预算（同守卫）
UPDATE budget_state
SET bytes_reserved = MAX(0, bytes_reserved - ?reserved_bytes),
    downloads_active = MAX(0, downloads_active - 1)
WHERE day = ?day
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id = ? AND state = 'active')
-- 语句 2：标记 expired（原 Worker 下次心跳必 0 行并立即停流）
UPDATE download_leases SET state = 'expired'
WHERE lease_id = ? AND state = 'active' AND heartbeat_at < ?zombie_cutoff
```
先释放再标记都在同一事务，无泄漏窗口；原 Worker 的心跳守卫使其无法继续传输。

### 5.3 多条件单事务预占（解决阻断 3：进程崩溃无部分占用）

**所有全局与维度条件在一条语句中判定，所有写入在一个事务中同守卫完成**：

```
claim_id = randomHex(16)
-- 语句 1（唯一权威条件，含全部业务条件）
UPDATE budget_state
SET requests = requests + 1,
    downloads = downloads + 1,
    downloads_active = downloads_active + 1,
    bytes_reserved = bytes_reserved + ?reserve_bytes,
    d1_rows_estimated = d1_rows_estimated + ?W_total,
    last_claim_id = ?claim_id
WHERE day = ?today
  AND requests < ?worker_daily_request_cap
  AND d1_rows_estimated + ?W_total <= ?d1_daily_write_budget
  AND downloads < ?daily_download_cap
  AND downloads_active < ?max_concurrent_downloads
  AND bytes_reserved + bytes_out + ?reserve_bytes <= ?daily_byte_cap
  AND circuit_open = 0 AND downloads_paused = 0
  AND COALESCE((SELECT count FROM ip_quota WHERE key = ?ip_day_key AND expires_at > ?now), 0) < ?per_ip_day_cap
  AND COALESCE((SELECT count FROM ip_quota WHERE key = ?ip_hour_key AND expires_at > ?now), 0) < ?per_ip_hour_cap
  AND COALESCE((SELECT count FROM token_quota WHERE jti = ?jti AND expires_at > ?now), 0) < ?per_token_day_cap
RETURNING last_claim_id

-- 语句 2（租约创建，受 claim_id 守卫）
INSERT INTO download_leases (lease_id, day, ip, scope, reserved_bytes, content_length, state, started_at, heartbeat_at, last_claim_id)
SELECT ?, ?today, ?, ?, ?reserve_bytes, ?, 'active', ?, ?, ?claim_id
WHERE (SELECT last_claim_id FROM budget_state WHERE day = ?today) = ?claim_id

-- 语句 3/4（维度计数，受同一 claim_id 守卫）
INSERT INTO ip_quota (key, count, expires_at) SELECT ?, 1, ? WHERE (SELECT last_claim_id FROM budget_state WHERE day=?today) = ?claim_id
  ON CONFLICT(key) DO UPDATE SET count = count + 1
INSERT INTO token_quota (jti, count, scope, expires_at) SELECT ?, 1, ?, ? WHERE (SELECT last_claim_id FROM budget_state WHERE day=?today) = ?claim_id
  ON CONFLICT(jti) DO UPDATE SET count = count + 1
```

- 语句 1 匹配 0 行 → 无任何写入；匹配 1 行 → `last_claim_id` 只对本次唯一 claim 成立，语句 2/3/4 必然执行；
- **进程在事务提交前任意时刻崩溃 → 整个 batch 回滚，零部分占用**；提交后 → 四张表全部一致；
- 无需逆补偿，无需依赖 Worker 继续执行。授权申请接口采用同一模式（不含租约，仅 `budget_state` + `ip_quota`，条件含 `auth_ip_hour_cap`/`auth_ip_day_cap`）。

### 5.4 UTC 日归属与跨日迁移（解决阻断 4）

**统一口径：按实际出站字节发生的 UTC 自然日归属**（`bytes_out[day]` = 该 UTC 日实际传出的字节；`bytes_reserved[day]` = 该日进行中下载的剩余预占）。

- 出站流对每个 chunk 带时间戳归入对应 UTC 日累加器；
- **同日心跳**：只更新当日 `budget_state` 的 `bytes_reserved → bytes_out`（§5.2）；
- **跨日心跳**：当流跨越 UTC 00:00，内存累加器已有 `old_day_bytes` 与 `new_day_bytes`，在**单个 `db.batch` 事务**内完成：
  1. 旧日行：`bytes_out += old_day_bytes`，`bytes_reserved -= 旧租约剩余预占`（释放旧日预占）；
  2. 新日行：以「剩余预计传输量（`Content-Length - total_accounted_bytes`，Git 用 `unknown_size_reserve`）」计算 `new_reserve`，执行包含全部业务条件（含新日预算/熔断/暂停）的单条条件 UPDATE 预占，设置 `last_claim_id = new_claim_id`；
  3. 租约行：以 `state='active'` 与 `last_claim_id` 同守卫，更新 `day = 新日`、`reserved_bytes = new_reserve`、`accounted_bytes = new_day_bytes`、`total_accounted_bytes += old_day_bytes`、刷新 `heartbeat_at`；
  4. 新日预占条件不满足 → 事务内标记租约 `expired` 并立即中止流，返回 `QUOTA_EXHAUSTED`；旧日已传字节仍如实计入旧日 `bytes_out`。
- **清理协调**：`budget_state` 保留 90 天，但只删除 `day < today - 90 AND bytes_reserved = 0` 的行；`download_leases` 跨日迁移后只引用当前日，不存在指向已删预算行的活跃租约。

### 5.5 B1 / B2 写行成本账本（解决其他 9）

每类事件的最坏 D1 写行数（含二级索引更新；`budget_state` 热行无索引）：

| 事件 | 事务内语句 | 本事件写行 W | 说明 |
|---|---|---|---|
| B1 入口闸（所有非 `/healthz`） | 1 UPDATE（可与预占合并时只计一次） | 1 | 同时更新 `requests`、`d1_rows_estimated` |
| GET 下载预占 | §5.3 单事务 4 语句 | 4 | budget_state 1 + lease 1 + ip_quota 1 + token_quota 1 |
| HEAD 预检 | B1 闸 + 可选 head ip_quota | 2 | 无租约，不计 B3 |
| 心跳 + 同日增量结算 | §5.2 单事务 2 语句 | 3 | budget_state 1 + lease 2（含 `idx_leases_heartbeat`） |
| 最终结算 / 中断结算 | §5.2 单事务 2 语句 | 3 | 幂等 |
| 僵尸租约释放 | §5.2 单事务 2 语句 | 3 | 仅清理任务 |
| 跨日迁移 | §5.4 单事务 3 语句 | 4 | 旧日 1 + 新日 1 + lease 2 |
| 逆补偿 | — | 0 | v1.2 已消除 |
| Tier C 聚合刷新（≤30s 或满 N 条） | 1 batch（repo_daily_stats + 日志） | ≤6 / 批 | 按请求分摊 ≈0.3 |
| 清理任务（每 100 请求一次） | ≤3 DELETE，≤500 行 | ≤500 / 100 请求 ≈5/请求 | 执行前预扣 `W_cleanup = min(500, 预估删除行数)` |
| 管理员配置/仓库/清单/改密 | 1–3 语句 | ≤3 / 次 | 低频，从 B2 余量支出 |

**B1 闸的 `W_expected` 按路径取上表最大值**（如 GET 下载 4、HEAD 2、公开读 1、管理写 3），并在**每个额外写步骤（心跳、结算、清理、管理写）执行前再次检查 `d1_rows_estimated + W_step <= d1_daily_write_budget`**：
- 检查失败 → 心跳/结算失败即中止流并尽力释放；清理跳过；管理操作返回 503；
- `d1_daily_write_budget = 50,000` 是**全局原子预扣的保守上限**（含上表全部路径与异常路径），不是精确计量；误差来自异常分支、重试与隔离内 `meta.rows_written` 不可全局汇总，因此保留 50% 平台余量并由 Dashboard Row Metrics 复核。

### 5.6 Tier A / B / C 与公开入口保护

| 级别 | 用途 | 存储 | 一致性 | 失败策略 |
|---|---|---|---|---|
| **Tier A 实时原子** | §5.0–5.5 全部预算转换、IP/令牌配额、授权配额 | D1 单事务状态机 | 全局原子 | **Fail-closed** |
| **Tier B 短窗口快速拒绝** | 单 IP / 单令牌 10–60 秒突发 | isolate 内存 LRU（TTL 60s） | 本地近似，不替代 Tier A | 只作快速拒绝 |
| **Tier C 延迟聚合** | 按仓库统计、缓存 HIT/MISS、访问日志 | isolate 累加器 → `ctx.waitUntil` ≤30s 批量落库 | 最终近似 | 丢弃统计，不影响已获准下载 |

- **B1 总请求闸**在 `index.ts` 最前执行：除 `/healthz` 外每个请求一次原子条件 UPDATE（同时按 §5.5 预扣 B2）；预算耗尽或 D1 不可用 → 503 fail-closed；`/healthz` 返回 200 degraded 且 0 D1 查询，**必须**由 Dashboard WAF 严格限速（建议 10 请求/分钟/IP）；
- **WAF 前置规则（硬前置）**：`/healthz` 严格限速；`/v1/status`、`/v1/update` 单 IP 突发限速（60/分钟）；全站单 IP 粗筛（600/分钟）；
- **配置与白名单缓存**：`settings` 与 `repos` 各缓存 10 秒（**最大撤销延迟 10 秒**）；**D1 故障时绝不使用缓存白名单放行新下载/代理**，安全路径必须实时通过 Tier A；D1 `7429 overloaded` 仅对只读/幂等重试（≤2 次退避），写不盲目重试，直接 fail-closed。

### 5.7 故障矩阵

| 故障 | `/healthz` | `/v1/status` | `/v1/update` | 授权申请 | 新下载 / Git POST | 已开始流式下载 |
|---|---|---|---|---|---|---|
| D1 超时/过载 | 200 (degraded) | 503 或缓存状态标注 degraded | 503 | 503 fail-closed | 503 fail-closed | 心跳失败即停流，尽力结算 |
| GitHub 上游超时/非法重定向 | 200 | 200 | 200（缓存清单） | 正常 | 502 安全失败 | 断开并原子结算、释放租约 |
| 达到内部任意预算熔断 | 200 (circuit_open) | 200 | 200（清单可读时） | 429/503 | 拒绝新下载 | 心跳续期失败则停流；已传字节按日结算 |
| 管理员暂停下载 | 200 | 正常 | 正常 | 正常 | 503 `DOWNLOADS_PAUSED` | 已获准下载完成其已预占额度 |

### 5.8 数据生命周期与清理

机会式触发（每 100 请求或管理面板手动，单次 ≤3 条 DELETE、≤500 行，`ctx.waitUntil`，执行前按 §5.5 预扣 B2）：

| 表 | 保留期限 | 清理方式 |
|---|---|---|
| `ip_quota` | day 25h、hour 2h | `DELETE ... WHERE expires_at < ? LIMIT 200` |
| `token_quota` | 令牌 exp + 5 分钟 | `DELETE ... WHERE expires_at < ? LIMIT 200` |
| `download_leases` | `settled`/`expired` 立即；active 靠心跳 TTL 60s | 先按 §5.2 原子释放僵尸租约，再 `DELETE ... WHERE state != 'active' LIMIT 100` |
| `budget_state` | 90 天且 `bytes_reserved = 0` | `DELETE ... WHERE day < ? AND bytes_reserved = 0 LIMIT 30` |
| `repo_daily_stats` | 90 天 | `DELETE ... WHERE day < ? LIMIT 100` |
| `access_logs` | 容量硬上限 2,000 行且 ≤30 天 | 超限时按 id 升序 `LIMIT 100` 分批删除 |

---

## 6. 缓存与 Range 设计

### 6.1 核心原则

**正确下载是硬要求，缓存是优化项。** 任何缓存路径失败必须退化为「上游流式透传」，绝不把整包读入 `arrayBuffer()` / `text()` 后在内存切片（128 MB isolate 限制）。

### 6.2 平台原生 Range 切片机制（已核实）

- `cache.put()` 仅接受 GET 且非 206 响应；返回 `undefined` 无论是否存成功；单对象上限 512 MB；
- `cache.match(request)` 尊重 `Range`：缓存中存在带 `Content-Length` 的完整 200 时原生返回 206，Worker 侧零整包缓冲；越界返回 416；缓存不跨数据中心，Dashboard 预览无效果。
- 来源：https://developers.cloudflare.com/workers/runtime-apis/cache/

### 6.3 缓存策略与写入实际字节上限

| 资源 | 默认行为 | 缓存键（无 Range/令牌/签名 query） | TTL |
|---|---|---|---|
| Git Smart HTTP | 不缓存（`no-store`） | — | — |
| 动态授权 / 更新检查 / 管理接口 | 不缓存（`no-store`） | — | — |
| Raw 分支文件 | 短缓存 | 规范化 `owner/repo/raw/ref/path` | 300 s |
| Raw Commit SHA 文件 | 较长缓存 | 同上 | 86400 s |
| Codeload 分支源码 | 短缓存；**不承诺 Range** | 规范化 `owner/repo/archive/ref` | 300 s |
| Codeload Tag / SHA | 较长缓存；**不承诺 Range** | 同上 | 86400 s |
| Release 附件 / APK | **默认关闭**；开启后仅缓存不可变版本化附件且 ≤`cache_max_bytes` | 规范化 `owner/repo/release/tag/asset` | 86400 s |

**写入安全规则**：仅上游 200、有 `Content-Length <= cache_max_bytes`、无 `Set-Cookie`/`Location`/签名 query 时进入写入；**缓存分支用实际字节计数流**，超 `cache_max_bytes` 立即仅 `cancel()` 缓存分支而绝不取消客户端分支；`tee()` + `ctx.waitUntil(cache.put(...))` 捕获所有异常；缓存键始终不带 Range；绝不缓存 206。默认仅对 ≤32 MiB 响应启用，大附件默认不缓存。

### 6.4 Range 与条件请求

- 仅接受单段 `Range`；多段 → 忽略 Range 返回完整 200；
- 缓存命中：`If-Range` 与缓存 `ETag`/`Last-Modified` 匹配才用带 `Range` 的 `cache.match()` 返回 206/416；不匹配则忽略 Range 再按 `If-None-Match`/`If-Modified-Since` 判定 304/200；最多 2 次 `cache.match()`（Free 50 次/请求内）；
- 上游路径：转发 Range 与条件头，`redirect: 'manual'` 逐跳校验；上游 206/416 净化透传（416 清空响应体）；200 按 §6.3 尽力写缓存；
- 客户端中断：`request.signal` abort / 流 `cancel` → 汇总已写字节落入 Tier C，并按 §5.2 原子结算租约。

### 6.5 开发阶段验证（真实 `workerd`，不部署生产）

缓存命中 206/416 原生切片且内存峰值不随文件大小线性增长；§6.4 条件请求矩阵（含 `If-Range` 不匹配不返回陈旧 206）；缓存分支超实际字节上限仅取消缓存分支；30–40 MB 模拟大文件流式透传。

---

## 7. 代理、白名单与上游安全

### 7.1 路径解析、编码与路由无歧义（解决其他 5、6）

**关于「原始路径」的诚实边界**：`Request.url` **不能保证保留客户端最初发送的 request-target 原始字节**；Cloudflare 边缘或 Worker 运行时可能已先做 URL 归一化。因此**不宣称能检测已丢失的原始字节**，安全保证不依赖「发现 `..`」，而依赖「校验口径与实际上游 URL 完全一致」：

1. **解析后校验 + 重建**：从 `request.url` 解析路径段 → 每段**仅一次** `decodeURIComponent`（失败 403）→ 拒绝解码后仍含残留百分号转义（如 `%252e%252e` 一次解码得 `%2e%2e`，直接拒绝）、`.`/`..`、NUL、控制字符、反斜杠、`%2f`/`%5c` → 用 `encodeURIComponent` 规范重编码一次 → **只由规范段与固定模板重建上游 URL**；白名单与 scope 均基于同一规范段，故边缘归一化不会造成校验与请求不一致；
2. **`owner` / `repo`**：仅 `^[A-Za-z0-9._-]+$`，不含 `%`，规范小写，repo ≤100 字符；
3. **无歧义的 tag / ref 路由（解决其他 6）**：所有可能含 `/` 的 `tag` 与 `ref` 在客户端路由中统一使用 **UTF-8 字节的 base64url 编码**（字符集 `A-Za-z0-9-_`，无 `/`、无 `%`、无填充），解码失败 403；服务端解码后按 `/` 分段重建 GitHub 上游路径，因此 `refs/heads/feature/x`、`v1.0/rc1` 等均可无歧义表示，且不会与 `asset` 或文件路径冲突。`/v1/update` 返回的 `downloadUrl` 由服务端统一编码，客户端直接请求即可；
4. **asset / raw 文件名**：允许空格、`+`、`.`、`-`、`_`、括号、中文及合法百分号编码；单段一次解码重编码，拒绝残留百分号转义、点段与分隔符编码；
5. 客户端代理 query 一律拒绝（Git `service=git-upload-pack` 除外；更新检查参数属于独立协议）；
6. 上述规则同时拒绝 `..`、`%2e%2e`、`%252e%252e`、`%2f`、`%5c`、`%00`，且不误伤合法资源名。

### 7.2 统一授权入口

`/gh/*` 与 `/v1/download/*` 必经 `whitelist.ts`：B1 闸 → `CF-Connecting-IP` 与 Tier B → HMAC 验签 → §7.1 规范化 → 规范小写 `owner/repo` 与白名单比对（缓存 TTL ≤10s，D1 故障不沿用缓存）→ `scope` 精确匹配 → §5.3 单事务预占（HEAD 除外）→ 代理。

### 7.3 上游逐跳重定向校验

`fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) })`，最多 5 跳；每跳校验 https/443/无 userinfo/精确主机白名单（`github.com`、`codeload.github.com`、`raw.githubusercontent.com`、`release-assets.githubusercontent.com`、`objects.githubusercontent.com`）；签名主机仅允许来自已授权 `github.com/{owner}/{repo}/releases/download/...` 的重定向链并携带授权上下文；绝不向客户端返回 `Location`，响应剥离 `Location`/`Set-Cookie`/`WWW-Authenticate`/签名参数，请求剥离 `Authorization`/`Cookie`/`CF-*`/`X-Forwarded-*`/`Upgrade`。

### 7.4 代理路径映射

| 客户端路径 | 上游重建路径 | 方法 | Range |
|---|---|---|---|
| `/gh/{o}/{r}.git/info/refs?service=git-upload-pack` | `https://github.com/{o}/{r}.git/info/refs?service=git-upload-pack` | GET | 不适用 |
| `/gh/{o}/{r}.git/git-upload-pack` | `https://github.com/{o}/{r}.git/git-upload-pack` | POST（pkt-line 二进制体，限制体大小，保留 `Git-Protocol`/`Accept`/`Content-Type`） | 不适用 |
| `/v1/download/{o}/{r}/releases/download/{b64u(tag)}/{asset}` | `https://github.com/{o}/{r}/releases/download/{decoded_tag}/{decoded_asset}` | GET/HEAD | 支持 |
| `/gh/{o}/{r}/archive/refs/{heads\|tags}/{b64u(ref)}.{zip\|tar.gz}` | `https://codeload.github.com/{o}/{r}/zip\|tar.gz/refs/{heads\|tags}/{decoded_ref}` | GET/HEAD | 不支持 |
| `/gh/{o}/{r}/raw/{b64u(ref)}/{path...}` | `https://raw.githubusercontent.com/{o}/{r}/{decoded_ref}/{decoded_path}` | GET/HEAD | 支持 |

`git-receive-pack`、任何含 `receive-pack` 的路径或 `service` 参数、`Upgrade`/101、非白名单方法一律 403。

### 7.5 Content-Length 预检与预算预占顺序（解决其他 7）

明确分阶段且**预检本身受限**：

1. **阶段 0（本地，零上游）**：B1 总请求预算闸 + Tier B + 令牌验签 + 白名单 + scope + HEAD/GET 区分；此时未发起任何上游请求；
2. **阶段 1（受限上游 HEAD 预检）**：对目标 GitHub 路径以 `HEAD` + `redirect: 'manual'`（≤5 跳、每跳 10s 超时、**不读取响应体**）取得最终 200 的 `Content-Length`。该阶段已受阶段 0 的 B1、IP/令牌小时/日与短窗口配额、`head_ip_hour_cap` 约束，且 HEAD 不计入 B3 下载预算；预检失败/缺 Content-Length → 502，不进入阶段 2；
3. **阶段 2（单事务原子预占）**：以 HEAD 得到的 `Content-Length` 计算 `reserve_bytes`，执行 §5.3 单事务预占；失败 → 429/503，**绝不发起 GET 下载**；
4. **阶段 3（实际 GET 流式传输）**：发起 GET（透传 Range），流式计数与心跳按 §5.1–5.4 执行；若 GET 实际 `Content-Length` 与 HEAD 不一致，以 GET 为准重算预占并不足则中止（返回 502/429），绝不静默放行超额传输；
5. **成本边界**：预检最多 5 次上游子请求（Free 50/请求内），不传响应体；滥用预检由 B1 + IP/令牌配额 + WAF 三层拦截，且受 B2 写行预算约束。

---

## 8. Web 管理面板、初始化与 AI Agent 接入指南

### 8.1 管理面板

- 单管理员；仪表盘（「今日 UTC」与「累计」分明，展示 B0 监控提示、B1/B2/B3 剩余与熔断状态）、仓库管理、下载保护设置（全部阈值可调）、**更新清单管理**（§3.3）、访问日志、AI Agent 接入指南；
- **AI Agent 接入指南**：正文由 `protocol/agent-guide.ts` 单一来源生成（协议版本、API 版本、授权流程、更新检查、下载、令牌过期、失败重试、Range、安全限制、不得写永久密钥、先检查现有更新机制、最小改动原则），面板最底部一键复制；不含任何凭据；协议变更自动同步。

### 8.2 管理员初始化与密钥权威

**唯一权威：D1 `admin.password_hash`。不使用任何 `ADMIN_PASSWORD` / `ADMIN_PASSWORD_HASH` 环境变量。**

1. 本地 `node scripts/hash-password.mjs` 生成 PBKDF2-SHA256 哈希串；
2. 所有者在 Dashboard D1 Console 执行 `INSERT INTO admin (id, password_hash, password_epoch, updated_at) VALUES (1, '<hash>', 1, <unix_ts>)`；
3. 管理面板支持修改密码，更新 D1 行并 `password_epoch + 1`，旧 Session 全部失效；Worker 回滚不改变 D1 密码与 epoch，仍以 D1 为准（哈希格式带 `pbkdf2$` 版本前缀）；
4. **Dashboard Secrets（仅这些）**：`TOKEN_SECRET`、`SESSION_SECRET`、`IP_HASH_SECRET`，以及管理端导入可选 `GITHUB_TOKEN`；均 Secret 类型，不入源码与公开仓库；
5. 认证：WebCrypto PBKDF2-SHA256（不用 scrypt，迭代数按 Free 10 ms CPU 预算实测，仅登录路径）；`__Host-` Cookie（HttpOnly、Secure、SameSite=Strict）+ HMAC 载荷含 `epoch`/`exp`/`csrf`；CSRF double-submit + `Origin`/`Sec-Fetch-Site`；登录失败计数与锁定写 `admin`。

---

## 9. 构建产物与部署接口

- 本地 Node 打包生成 `dist/worker.js`：单文件 ES module，零 npm 运行时依赖，内含管理面板 HTML/CSS/JS，≤64 MiB、**启动 ≤1 s**（禁止顶层昂贵初始化）、Free CPU ≤10 ms/请求；
- D1 初始化/升级脚本 `migrations/0001_init.sql`（与 `data/schema.sql` 一致），Dashboard D1 Console 执行；
- Dashboard 配置清单：
  - Bindings → D1 database → 变量名 `DB`
  - Settings → Variables and Secrets → §8.2 的 Secret
  - Settings → Domains & Routes → Custom Domain：`gh.bobvane.top`
  - Compatibility date ≥ `2026-11-17`（`enable_request_signal`）且标准 `TransformStream` 构造可用（≥ `2022-11-30`）
  - **WAF 速率规则（硬前置）**：`/healthz` 严格限速、公开入口突发限速、全站单 IP 粗筛（§5.6）
- 更新代码只替换 `dist/worker.js`，不动 D1 绑定与数据；提供版本历史回滚说明；
- **不配置**：Workers Caching（`cache.enabled` 需 Wrangler）、Rate Limiting binding（Dashboard 不可配）、Analytics Engine binding（保持纯 Dashboard 粘贴可部署）。

---

## 10. 一次性开发前的验证清单（不部署生产）

1. **租约与长下载**：模拟 15 分钟以上持续流，心跳续期不被 TTL 打断；心跳 0 行立即停流；僵尸租约释放后原流无法继续传输。
2. **结算与崩溃原子性**：在心跳、最终结算、过期释放的每个事务中点注入进程终止/D1 失败，断言 `budget_state` 与 `download_leases` 始终一致、无永久 `bytes_reserved` 泄漏；重复结算幂等。
3. **预占崩溃恢复**：在预占事务任意语句前注入崩溃/D1 失败/0 行，断言四张表无部分占用。
4. **UTC 跨日**：23:55→00:10 模拟下载，断言前日字节计前日、次日字节计次日，旧日预算行清理不破坏活跃租约。
5. **请求与写行预算**：所有公开入口计入 B1；`/healthz` 0 D1 且 WAF 前置；§5.5 账本逐路径验证 `d1_rows_estimated` 不低估。
6. **更新元数据**：`release_manifest` 必填 sha256；`/v1/update` 不访问 `api.github.com`；`downloadUrl` 与白名单一致。
7. **路径与路由**：合法资源（空格/`+`/中文/含 `/` tag 的 base64url）通过；`..`/`%2e%2e`/`%252e%252e`/`%2f`/`%5c`/`%00` 拒绝；Git `git-upload-pack` POST 放行、`git-receive-pack` 拒绝；HEAD 不计入 B3。
8. **缓存 Range**：真实 `workerd` 下原生切片、条件请求矩阵、缓存分支超限仅取消自身、30–40 MB 大文件无整包缓冲。
9. **管理面板**：初始化唯一权威、登录/改密/Session 失效/CSRF、仓库与限额、日志、仪表盘、AI Agent 指南复制与版本一致性。

## 11. 明确不做的扩张

不新增用户体系、设备注册、多租户、私有仓库、任意 URL 代理、Git LFS、Submodule 自动代理、复杂微服务；不因缓存优化牺牲下载可靠性；不把生产凭据写入公开仓库；本轮不进行生产部署。
