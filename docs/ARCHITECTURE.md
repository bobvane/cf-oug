# CF-OUG 整体架构设计（ARCHITECTURE.md）

> 版本 v1.1（2026-12-28）。基于 v1.0 审查意见修订，解决全部 12 项问题。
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
| 安全模型 | 仓库白名单 + HMAC 短期范围令牌 + 分层限流 + 内部预算预占/结算 + 保守熔断；**目标是提高滥用成本，不是官方客户端身份认证** |
| 缓存 | `caches.default` 手动缓存，仅缓存完整 200，命中后由平台原生 Range 切片返回 206；缓存是优化项，Release/APK 附件缓存默认关闭 |
| 故障策略 | 安全检查失败（D1 不可用/过载）→ 拒绝所有新下载与代理请求（fail-closed）；统计失败 → 不影响已获准的流式下载 |

### 0.1 三个核心风险的架构结论

1. **动态授权的实际防滥用能力**：公开授权接口必然可被任何人调用，HMAC 只证明令牌由服务端签发，不证明申请者是官方 App。采用「公开授权 + 授权接口限流 + 短 TTL + 资源范围绑定 + 下游 IP/令牌/全局多重配额」的分层成本模型；最终防线是全局预算熔断，不依赖客户端身份。
2. **D1 原子计数瓶颈**：拆成 Tier A（实时原子安全计数与字节预占/结算）/ Tier B（isolate 内短窗口快速拒绝）/ Tier C（延迟聚合统计）三层；热预算收敛到单行 `budget_state`，多条件占用由「单条条件 UPDATE + 条件维度更新 + 显式逆补偿 + TTL 兜底」保证无部分占用；配置短 TTL 缓存，D1 故障时安全路径 fail-closed。初始预算是**保守建议，不是已验证安全阈值**，须按上线实测复核。
3. **缓存完整 200 再切片 206**：**不在 Worker 内读取整包到 `arrayBuffer()` 再手工切片**。Cloudflare Cache API 的 `cache.match()` 对带 `Range` 的请求会直接从缓存中的完整 200 响应（需带 `Content-Length`）原生返回 206/416；缓存写入受实际字节硬上限约束，失败只取消缓存分支，绝不影响客户端下载。

### 0.2 v1.0 审查意见落实索引

| # | 问题 | 落实章节 |
|---|---|---|
| 1 | 全局字节预算并发超卖 | §5.1、§5.2、§5.3、§5.6 |
| 2 | `db.batch()` 事务原子性 ≠ 业务配额原子性 | §5.2 |
| 3 | 更新元数据来源未定义 | §3.3、§2.1 `release_manifest`、§8.1 |
| 4 | 路径编码规则误伤合法资源 / 归一化绕过 | §7.1 |
| 5 | 请求总量保护未覆盖公开入口 | §5.4 |
| 6 | D1 写行预算计量口径不一致、非全局精确 | §5.4、§5.5 |
| 7 | 数据清理与保留策略 | §5.7 |
| 8 | 白名单撤销延迟与 D1 故障 | §5.3、§5.6 |
| 9 | Cache 写入实际字节限制与 `tee()` | §6.3、§6.4 |
| 10 | Range 与条件请求组合 | §6.5 |
| 11 | 协议定义不一致 | §3.1、§3.2、§5.4 |
| 12 | 管理员初始化与密钥权威 | §8.2 |

---

## 1. 模块划分与依赖（单文件构建视角）

源码采用模块化 TS/JS，构建时打包为单一零依赖 ES module；模块依赖为单向，无环：

```
src/
  index.ts                 入口：fetch(request, env, ctx)，路由分发、总请求预算闸、顶层异常兜底
  config.ts                默认配置、环境变量解析、配置 TTL 缓存
  types.ts                 Env / 协议 / DB 行类型定义
  lib/
    http.ts                响应构造、统一错误码、头净化、JSON 解析
    crypto.ts              WebCrypto：HMAC 令牌签发/校验、PBKDF2、Session、CSRF、IP 哈希
    ip.ts                  可信 IP 提取（CF-Connecting-IP）、规范化
    path.ts                原始路径预检、单段解码/重编码、规范化路径重建
    stream.ts              出站字节计数流、硬上限截断流、中断回调
    time.ts                UTC 日窗口、时间戳
  data/
    schema.sql             D1 建表与索引（初始化与升级脚本）
    db.ts                  参数化查询封装、batch、7429 退避、meta.rows_read/written 累计
    budget.ts              §5 核心：全局原子预算闸、字节预占/结算、逆补偿、并发租约、清理
    settings.ts            配置/白名单读取与 isolate 短 TTL 缓存
    logs.ts                限量环形访问日志
  auth/
    admin.ts               管理员登录、Session Cookie、CSRF、密码校验与改密
    client.ts              客户端动态令牌签发与范围校验
  proxy/
    whitelist.ts           统一仓库授权入口（所有代理请求必经）
    upstream.ts            有限重定向逐跳校验、精确主机白名单、头净化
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

约束：参数化查询；无交互式事务；热预算行不建索引；单行 ≤2 MB；查询结果 ≤50 MB；SQL ≤100 KB；绑定参数 ≤100。

### 2.1 表定义

```sql
-- 管理员（唯一权威：D1 行；不使用环境变量密码）
CREATE TABLE IF NOT EXISTS admin (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,          -- pbkdf2$<iter>$<salt_b64>$<hash_b64>
  password_epoch INTEGER NOT NULL DEFAULT 1,  -- 改密后递增，使旧 Session 失效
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
  is_public INTEGER NOT NULL DEFAULT 1, -- 管理员确认/最近一次核验状态；失败不清真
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
  d1_daily_write_budget INTEGER NOT NULL DEFAULT 50000,    -- D1 写行保守预算（估算预扣）
  unknown_size_reserve INTEGER NOT NULL DEFAULT 33554432,  -- 未知长度流预占（发布主路径禁用）
  warn_ratio REAL NOT NULL DEFAULT 0.7,
  per_ip_hour_cap INTEGER NOT NULL DEFAULT 120,
  per_ip_day_cap INTEGER NOT NULL DEFAULT 600,
  per_token_day_cap INTEGER NOT NULL DEFAULT 40,
  max_concurrent_downloads INTEGER NOT NULL DEFAULT 3,
  auth_ip_hour_cap INTEGER NOT NULL DEFAULT 20,
  auth_ip_day_cap INTEGER NOT NULL DEFAULT 100,
  whitelist_cache_ttl_ms INTEGER NOT NULL DEFAULT 10000,   -- 最大撤销延迟 10 秒
  settings_cache_ttl_ms INTEGER NOT NULL DEFAULT 10000,
  lease_ttl_ms INTEGER NOT NULL DEFAULT 600000,            -- 10 分钟
  cache_release_attachments INTEGER NOT NULL DEFAULT 0,
  cache_max_bytes INTEGER NOT NULL DEFAULT 33554432,       -- 32 MiB
  updated_at INTEGER NOT NULL
);

-- 当前 UTC 日的全局预算单行（所有硬条件集中在同一行，热行无索引）
CREATE TABLE IF NOT EXISTS budget_state (
  day TEXT PRIMARY KEY,                 -- YYYY-MM-DD (UTC)
  requests INTEGER NOT NULL DEFAULT 0,  -- 内部 Worker 总请求数（非 /healthz）
  downloads INTEGER NOT NULL DEFAULT 0, -- 已预占的下载次数
  downloads_active INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0, -- 已结算出站字节
  bytes_reserved INTEGER NOT NULL DEFAULT 0, -- 进行中下载的预占字节
  d1_rows_estimated INTEGER NOT NULL DEFAULT 0, -- 最坏成本预扣的 D1 写行估算
  cache_hits INTEGER NOT NULL DEFAULT 0,
  cache_misses INTEGER NOT NULL DEFAULT 0,
  denied INTEGER NOT NULL DEFAULT 0,
  circuit_triggered INTEGER NOT NULL DEFAULT 0
);

-- 按 IP / 令牌的短周期计数（带过期时间）
CREATE TABLE IF NOT EXISTS ip_quota (
  key TEXT PRIMARY KEY,                 -- "<day>|<ip>" 或 "<hour>|<ip>"
  count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS token_quota (
  jti TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- 下载租约（字节预占与并发名额的权威记录，带 TTL 与结算状态）
CREATE TABLE IF NOT EXISTS download_leases (
  lease_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  ip TEXT NOT NULL,
  scope TEXT NOT NULL,
  reserved_bytes INTEGER NOT NULL,
  actual_bytes INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active', -- active | settled | released
  started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_leases_expires ON download_leases(expires_at);

-- 更新元数据清单（更新检查唯一权威来源）
CREATE TABLE IF NOT EXISTS release_manifest (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'stable',
  version TEXT NOT NULL,
  version_code INTEGER NOT NULL,
  tag TEXT NOT NULL,
  asset_name TEXT NOT NULL,             -- 解码后的规范文件名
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

-- 限量环形访问日志（不记录令牌/密码/Cookie/签名 URL；仅错误、限流、拒绝及抽样成功）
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

### 2.2 三类预算与口径（统一定义）

| 名称 | 约束对象 | 性质 | 计量 / 执行方式 | 失败策略 |
|---|---|---|---|---|
| **B0 Cloudflare 平台请求额度** | 账户级 Workers Free 100,000 请求/天（含同账户其他 Worker） | 平台硬上限，Worker 无法实时读取 | Dashboard 用量监控 + WAF 速率规则前置拦截；内部预算保守留足余量 | 1027 不可由 Worker 阻止；WAF 尽量前置削减 |
| **B1 内部 Worker 总请求预算** `worker_daily_request_cap` | **所有非 `/healthz` 公开与管理入口**（`/v1/status`、`/v1/update`、`/v1/auth/token`、`/gh/*`、`/v1/download/*`、`/admin/*`） | 硬限制（全局原子） | 每请求一次 `budget_state` 条件 `UPDATE ... WHERE requests < cap ... RETURNING`；`/healthz` 由 WAF 严格限流且 0 D1 查询 | D1 不可用 → 503 fail-closed；`/healthz` 保持 200 degraded |
| **B2 内部 D1 写行预算** `d1_daily_write_budget` | 本 Worker 对 D1 的写行消耗 | **保守估算预扣，非全局精确计量** | 每请求按最坏写行成本 `W` 在 `budget_state.d1_rows_estimated` 原子预扣；`meta.rows_written` 仅用于 isolate 本地监控与 Dashboard Row Metrics 复核 | 估算达阈值 → 熔断新写；保留 50% 安全余量 |
| **B3 业务下载额度** `daily_download_cap` / `daily_byte_cap` / `max_concurrent_downloads` / `per_ip_*` / `per_token_*` | 下载与代理的并发、次数、字节 | 硬限制（全局原子预占） | §5.1–5.3 预占、结算、释放 | 拒绝新下载，已获准下载继续 |

**统一初始预算（全文一致，非已验证安全阈值）**：`worker_daily_request_cap = 20,000`/天，`d1_daily_write_budget = 50,000` 写行/天（估算预扣，D1 Free 硬上限 100,000，留 50% 余量），`daily_byte_cap = 5 GiB`/天，`daily_download_cap = 5,000`/天（均按 UTC 日窗口）。上线后按 Cloudflare Dashboard 实测吞吐、7429 频率与 Row Metrics 复核调整。

---

## 3. 客户端统一接入协议（v1）

### 3.1 端点一览（统一鉴权口径）

| 方法 | 路径 | 用途 | 鉴权 | 计入 B1 |
|---|---|---|---|---|
| GET | `/healthz` | Worker 存活检查（0 D1 查询） | 无（WAF 严格限流） | 否（WAF 控制） |
| GET | `/v1/status` | 服务状态、协议/API 版本、是否暂停 | **公开，令牌可选**（携带也接受，不要求） | 是 |
| POST | `/v1/auth/token` | 申请短期范围令牌 | 无（严格限流） | 是 |
| GET | `/v1/update` | 统一更新检查 | Bearer 令牌（scope=`update`） | 是 |
| GET/HEAD | `/v1/download/{owner}/{repo}/releases/download/{tag}/{asset}` | Release 附件 / APK 下载 | Bearer 令牌（scope=`asset:`） | 是 |
| **GET** | `/gh/{owner}/{repo}.git/info/refs` | Git Smart HTTP 引用发现（仅 `service=git-upload-pack`） | Bearer 令牌（scope=`repo:`） | 是 |
| **POST** | `/gh/{owner}/{repo}.git/git-upload-pack` | Git 只读数据传输（**允许 POST**） | 同上 | 是 |
| GET | `/gh/{owner}/{repo}/archive/refs/{heads\|tags}/{ref}.{zip\|tar.gz}` | Codeload ZIP / TAR.GZ | Bearer 令牌（scope=`repo:`） | 是 |
| GET/HEAD | `/gh/{owner}/{repo}/raw/{ref}/{path...}` | Raw 文件 | Bearer 令牌（scope=`repo:`） | 是 |
| GET/POST | `/admin/*` | 管理面板与 API | 管理员 Session + CSRF | 是 |

> `/gh/*` 与 `/v1/download/*` 所有入口强制经过 `whitelist.ts` 同一授权检查。
> **Git POST 边界**：`git-upload-pack` 是只读协议（POST 仅发送 want/have pkt-line），必须放行；`git-receive-pack`、任何 `service=git-receive-pack`、路径含 `git-receive-pack`、`Upgrade` 头一律 403。

### 3.2 统一错误码

HTTP 状态码 + JSON `{ "error": { "code": "...", "message": "...", "retry_after": 60 } }`：

| code | HTTP | 含义 |
|---|---|---|
| `AUTH_REQUIRED` / `AUTH_INVALID` / `AUTH_EXPIRED` | 401 | 令牌缺失/无效/过期；客户端应重新申请 |
| `AUTH_RATE_LIMITED` | 429 | 授权申请超频 |
| `REPO_NOT_ALLOWED` | 403 | 非白名单仓库或路径不合法 |
| `REPO_WRITE_FORBIDDEN` | 403 | 任何写操作企图 |
| `RATE_LIMITED` | 429 | IP/令牌/并发超限 |
| `QUOTA_EXHAUSTED` | 429/503 | 全局请求/字节/D1 写行预算耗尽 |
| `DOWNLOADS_PAUSED` | 503 | 管理员暂停下载 |
| `UPSTREAM_ERROR` | 502 | GitHub 上游异常或缺少 Content-Length，安全失败 |
| `PROTECTION_UNAVAILABLE` | 503 | D1 检查失败，fail-closed 拒绝新下载 |
| `RANGE_NOT_SATISFIABLE` | 416 | Range 越界/非法 |

### 3.3 更新检查数据来源（解决审查问题 3）

**唯一权威：D1 `release_manifest` 表**，由管理员维护。**公开更新检查热路径绝不调用 `api.github.com`，也不抓取 GitHub 网页**。

字段来源与可信性：

| 字段 | 来源 | 可信性规则 |
|---|---|---|
| `version` | 管理员录入或从 GitHub Release tag 导入后确认 | 管理员确认 |
| `versionCode` | 管理员录入（Android 整数版本码，GitHub 无此字段） | 必填，不得猜测 |
| `downloadUrl` | **服务端按 `owner/repo/tag/asset_name` 重建**，不存任意外链 | 保证与白名单及 `/v1/download/...` 一致 |
| `sha256` | 管理员从本地构建产物 `sha256sum` 或签名校验文件录入 | **必填 64 hex**；缺失时禁止发布该条目；客户端安装前必须校验 |
| `mandatory` | 管理员标记 | 产品配置 |
| `releaseNotes` | 管理员录入或导入 GitHub Release `body` 后确认 | 纯文本/markdown，长度上限 16 KB，输出转义 |

**维护流程**：Web 管理面板 →「更新清单」→ 手工填写，或点击「从 GitHub Release 导入」：
1. 管理员可选配置 Dashboard Secret `GITHUB_TOKEN`（PAT，仅管理端使用，不放入公开仓库；未配置时仅允许手工录入）；
2. 管理端 `POST /admin/releases/import` 请求 `https://api.github.com/repos/{owner}/{repo}/releases/latest`（`Accept: application/vnd.github+json`，`User-Agent: cf-oug`），处理 403/429 限流并向管理员显示明确错误；
3. 返回 tag、body、assets 列表供管理员选择具体 asset、填写 `versionCode`、可信 `sha256`、`mandatory` 后保存到 `release_manifest`；**导入不等于自动发布**；
4. `api.github.com` 仅出现在管理端独立上游白名单，永不进入公开代理白名单；
5. `/v1/update` 读取 `release_manifest`（isolate 内短 TTL 缓存 30s），返回 §3.3 响应；`sha256` 始终存在；缓存命中/未命中按本机房 Cache API 统计。

---

## 4. 动态授权设计

### 4.1 安全边界声明（写进 `docs/AUTHENTICATION.md`）

- 公开开源客户端无法隐藏永久密钥；**任何能访问 `gh.bobvane.top` 的调用方都可以调用 `/v1/auth/token` 获取合法短期令牌**。
- HMAC-SHA256 保证「令牌确实由本服务端签发、未被篡改、未过期、未越权」，**不证明调用方是官方 App**。
- 本机制的作用：提高滥用成本、限制单个 IP/令牌/全局资源消耗、让白名单与暂停开关生效；不是身份认证、不是防盗版、不是设备授权体系。
- 不采用客户端永久密钥、不引入设备注册、不做复杂设备指纹。

### 4.2 令牌格式与流程

```
token = base64url(JSON({v:1, iat, exp, scope, jti})) + "." + base64url(HMAC-SHA256(secret, payload))
```
- `scope` 枚举：
  - `update`：仅允许 `/v1/update`（`/v1/status` 无需令牌）
  - `repo:<owner>/<repo>`：仅允许该仓库的代理路径（Git / Raw / Codeload）
  - `asset:<owner>/<repo>/<tag>/<asset>`：仅允许该具体 Release 附件下载（APK 下载推荐）
- TTL：默认 `update` 5 分钟、下载 15 分钟（管理员可调，上限 60 分钟）。
- `jti`：随机 16 字节；用于按令牌计数与轮换 `TOKEN_SECRET` 批量失效。
- 验签：WebCrypto `crypto.subtle.verify('HMAC', key, sig, payload)`，零 D1 写入；仅对需要下载/代理的请求进入 Tier A 计数。

### 4.3 分层防滥用（公开授权接口下的实际约束力）

| 层 | 机制 | 作用与局限 |
|---|---|---|
| L1 授权申请限流 | `CF-Connecting-IP` 按小时/日原子计数（Tier A）+ isolate 内存短窗口（Tier B）+ 全局授权总量上限 | 阻止单 IP 脚本批量刷令牌；换 IP 可绕过，故需 L2/L3 |
| L2 令牌范围与 TTL | `asset:` 范围绑定具体仓库/版本/文件名，短 TTL | 为 A 仓库申请的令牌不能下载 B 仓库；无法长期复用 |
| L3 下载多重配额 | 每令牌次数上限、每 IP 小时/日上限、全局并发租约、全局日请求/字节预算预占 | 即使不断换令牌，同一 IP 与全局预算仍封顶；多 IP 攻击由全局预算兜底 |
| L4 管理员熔断 | `downloads_paused`、`circuit_open`、WAF 速率规则 | 人工一键止血；WAF 在 Worker 之前拦截，节省请求额度 |
| L5 平台监控 | Cloudflare Dashboard Metrics / D1 Row Metrics + 告警 | 分钟级延迟与采样，无法保证先于 1027/D1 日限额触发（见 PLAN v1.1 第 2 条） |

**可信 IP**：仅使用 `CF-Connecting-IP`（由 Cloudflare 边缘写入）；绝不读取客户端可控的 `X-Forwarded-For` / `X-Real-IP` 作为限额键。

---

## 5. 预算、预占与结算（解决审查问题 1、2、5、6、7、8）

### 5.1 字节预算预占 / 结算 / 释放（硬预算）

**不变量（任何时刻成立）**：
```
budget_state.bytes_out + budget_state.bytes_reserved <= settings.daily_byte_cap
```
其中 `bytes_out` = 已完成/已中断下载的已结算出站字节之和，`bytes_reserved` = 所有 `active` 租约的 `reserved_bytes` 之和。

**预占（下载开始，进入上游之前）**：
1. 对 Release / APK 主路径，先取得上游最终 200 响应头并确认 `Content-Length` 存在且为安全整数；**缺少 Content-Length 时 fail-closed 返回 502 `UPSTREAM_ERROR`**（已核实 GitHub Release 附件、Raw、Codeload 均返回 Content-Length；Git Smart HTTP 无 Content-Length，走独立的 Git 会话预占）；
2. `reserve_bytes = min(Content-Length, 剩余字节预算)`；若 `Content-Length > 剩余预算` → 拒绝新下载（429 `QUOTA_EXHAUSTED`），**不启动传输**；
3. 在 `budget_state` 单行条件 UPDATE 中原子预占：`bytes_reserved = bytes_reserved + reserve_bytes`、`downloads = downloads + 1`、`downloads_active = downloads_active + 1`、`requests = requests + 1`、`d1_rows_estimated += W`，WHERE 同时检查 `bytes_out + bytes_reserved + reserve_bytes <= daily_byte_cap`、`downloads < daily_download_cap`、`downloads_active < max_concurrent_downloads`、`requests < worker_daily_request_cap`、`circuit_open = 0`、`downloads_paused = 0`；
4. 创建 `download_leases` 行，记录 `reserved_bytes`、`day`、`expires_at = now + lease_ttl_ms`。

**流式硬上限**：出站计数流对**单个下载**强制已写字节 ≤ `reserve_bytes`；达到上限立即停止转发并中止上游，防止单连接超出预占额度（对应 Content-Length 与实际流不一致的情况）。

**结算（正常完成 / 客户端中断 / 流取消 / 租约到期，恰好一次）**：
1. 条件更新租约 `UPDATE download_leases SET actual_bytes = ?, state = 'settled' WHERE lease_id = ? AND state = 'active' RETURNING day, reserved_bytes`（0 行表示已结算，直接结束，保证幂等）；
2. 单条原子 UPDATE 结算预算：`UPDATE budget_state SET bytes_reserved = bytes_reserved - reserved_bytes, bytes_out = bytes_out + actual_bytes, downloads_active = downloads_active - 1 WHERE day = ? AND bytes_reserved >= reserved_bytes AND downloads_active > 0`；
3. 用 `ctx.waitUntil` 执行；客户端中断由 `request.signal` abort 与流 `cancel` 触发。

**未使用额度释放**：`reserved_bytes - actual_bytes` 在第 2 步中随 `bytes_reserved` 扣减自动释放；预占时已计入的 `requests` 与 `downloads` 不回退（它们代表真实发生的请求与开始下载次数）。

**租约 TTL 兜底**：Worker 崩溃/超时导致未结算时，租约 `expires_at` 到期后由清理任务按同一幂等流程（先 `state='active' → 'released'` 条件更新，再按 `reserved_bytes` 扣减 `bytes_reserved` 与 `downloads_active`）释放；租约到期同时中止对应上游流。

**未知 Content-Length 与 Git**：
- Release / APK / Raw / Codeload 主路径要求 Content-Length，缺失即 502；
- Git Smart HTTP 的 `info/refs` GET 与 `git-upload-pack` POST 响应无 Content-Length，按「一次会话预占 `unknown_size_reserve`（默认 32 MiB，可调）+ 出站流硬上限截断」执行；达到预占上限则中止该会话并记录 `QUOTA_EXHAUSTED` 原因。

### 5.2 多条件业务原子占用与 `db.batch()` 边界（解决审查问题 2）

**明确区分**：`db.batch()` 只保证多条语句在同一个 SQLite 事务中提交/回滚（语句抛错才回滚）；**某条 UPDATE 匹配 0 行不会自动回滚 batch**。因此不允许仅靠 batch 宣称业务原子性。

**占用协议（所有下载/代理入口统一）**：

1. **全局预算条件 UPDATE（唯一权威闸）**：在 `budget_state` 单行上执行一条包含全部全局条件的 `UPDATE ... WHERE ... RETURNING ...`（§5.1 第 3 步）。条件不满足 → 匹配 0 行 → **零写入** → 直接拒绝。
2. **维度条件更新**：依次执行 IP 配额 `INSERT ... ON CONFLICT DO UPDATE SET count = count + 1 WHERE count < cap RETURNING count`、令牌配额同类条件更新。每条 0 行即视为拒绝。
3. **显式逆补偿**：若第 2 步任一维度拒绝，按相反顺序对已成功的更新执行**精确算术逆操作**（`UPDATE budget_state SET requests = requests - 1, downloads = downloads - 1, downloads_active = downloads_active - 1, bytes_reserved = bytes_reserved - ?, d1_rows_estimated = d1_rows_estimated - W WHERE day = ? AND bytes_reserved >= ? AND ...`；维度表同理 `count = count - 1`）。逆操作均为条件原子 UPDATE，不产生负值。
4. **租约创建**：仅当上述全部通过后创建 `download_leases`；创建失败则执行同序逆补偿。
5. **补偿失败兜底**：若进程在补偿前崩溃，残留预占由 `download_leases.expires_at` 到期清理（但此时尚无租约行 → 进一步要求租约创建与全局预算更新放在**同一个 batch** 中，租约 INSERT 为无条件语句；若该 batch 抛错整体回滚，则不产生残留）。最终残余风险由小 TTL 与保守预算吸收，并在测试中以「每一步失败注入」验证无部分占用。

**测试判据**：对「全局拒绝 / IP 拒绝 / 令牌拒绝 / 租约写失败」四种注入，断言 `budget_state`、`ip_quota`、`token_quota`、`download_leases` 四张表无部分增量（明确区分：只预期拒绝计数 `denied` 的监控增量）。

### 5.3 分层计数与隔离内缓存

| 级别 | 用途 | 存储 | 一致性 | 失败策略 |
|---|---|---|---|---|
| **Tier A 实时原子** | §5.1/§5.2 全局预算、字节预占/结算、并发租约、IP/令牌配额、授权申请配额 | D1 条件原子 UPDATE + 显式逆补偿 | 全局原子 | **Fail-closed** |
| **Tier B 短窗口快速拒绝** | 单 IP / 单令牌 10–60 秒突发频率 | isolate 内存固定容量 LRU 滑动窗口（TTL 60s） | 本地近似，不替代 Tier A | 只作快速拒绝；内存满时降级为仅 Tier A |
| **Tier C 延迟聚合** | 传输字节明细汇总、缓存 HIT/MISS、按仓库统计、更新检查计数、访问日志 | isolate 内存累加器 → `ctx.waitUntil` 定时/定量批量落库（≤30s） | 最终近似；isolate 回收可能丢尾部增量 | 丢弃统计，**不影响已获准下载继续传输** |

**配置与白名单缓存（解决审查问题 8）**：
- `settings` 缓存 10 秒，`repos` 白名单缓存 10 秒；**最大撤销延迟 = 10 秒**（管理员禁用仓库后，最多 10 秒内所有 isolate 生效；不支持全局即时失效）。
- **D1 故障时不允许使用任何缓存白名单放行新下载/代理**：`settings`/`repos` 缓存仅用于展示状态与 `/v1/status`，所有安全路径必须实时通过 Tier A D1 检查，失败即 503 `PROTECTION_UNAVAILABLE`。缓存过期后无法刷新同样 fail-closed。
- D1 `7429 overloaded`：仅对只读/幂等查询做指数退避 + 抖动（≤2 次）；写查询不盲目重试，直接 fail-closed。

### 5.4 覆盖全部公开入口的请求预算与 D1 写行预算（解决审查问题 5、6）

**总请求预算闸（在 `index.ts` 入口最前执行）**：
- 除 `/healthz` 外，**每个请求**执行一次 `budget_state` 原子条件 UPDATE：`requests = requests + 1`、`d1_rows_estimated = d1_rows_estimated + W_expected`，WHERE 检查 `requests < worker_daily_request_cap`、`d1_rows_estimated + W_expected <= d1_daily_write_budget`、`circuit_open = 0`；
- `W_expected` 为本次请求的最坏写行成本估算（公开读请求 1，下载预占 4–5，结算 2，管理写操作按实际）；
- 预算耗尽或 D1 不可用 → 所有非 `/healthz` 请求返回 429/503 fail-closed；`/healthz` 返回 200 但标记 `degraded`；
- `/healthz` 不受 D1 预算保护，因此**必须在 Dashboard WAF 配置严格速率限制**（建议 10 请求/分钟/IP，且仅允许 HEAD/GET），作为部署硬前置条件之一；其响应体极小、0 D1 查询。

**D1 写行预算口径（统一全文档）**：
- `d1_daily_write_budget = 50,000` 写行/天（D1 Free 硬上限 100,000，留 50% 安全余量）；
- `d1_rows_estimated` 是**全局原子保守估算预扣**（按每步最坏写行数），**不是精确计量**；误差来源包括：异常路径、重试、管理操作、写回统计本身、多 isolate 本地 `meta.rows_written` 无法全局汇总；
- 因此 `meta.rows_written` 与 Dashboard D1 Row Metrics 仅用于**监控与人工复核**，不把 isolate 本地累计描述为全局精确硬熔断；按最坏成本预扣 + 50% 余量保证实际写行远低于平台限额。
- 全文统一为 20,000 请求/天、50,000 写行估算/天、5 GiB 出站/天；v1.0 中出现的 30,000/30,000 表述已废止。

**WAF 前置规则（Dashboard 配置，不消耗 Worker 请求也不写 D1）**：
- `/healthz` 严格单 IP 限速；
- `/v1/status`、`/v1/update` 单 IP 突发限速（如 60/分钟）；
- 全站单 IP 突发上限（如 600/分钟）作为 DDoS 粗筛。

### 5.5 故障矩阵

| 故障 | `/healthz` | `/v1/status` | `/v1/update` | 授权申请 | 新下载 / Git POST | 已开始流式下载 |
|---|---|---|---|---|---|---|
| D1 超时/过载 | 200 (degraded) | 503 或缓存状态标注 degraded | 503 | 503 fail-closed | 503 fail-closed | 继续完成，结束时尽力结算（失败则由租约 TTL 释放） |
| GitHub 上游超时/非法重定向 | 200 | 200 | 200（缓存清单） | 正常 | 502 安全失败 | 断开并结算实际字节、释放租约 |
| 达到内部任意预算熔断 | 200 (circuit_open) | 200（仍可检查更新） | 200（清单可读时） | 429/503 | 拒绝新下载，返回明确限额错误 | 已预占下载继续 |
| 管理员暂停下载 | 200 | 正常 | 正常 | 正常 | 503 `DOWNLOADS_PAUSED` | 已预占下载继续 |

### 5.6 白名单撤销延迟与故障安全（汇总）

- 管理员禁用仓库 → 数据库立即生效；isolate 缓存最多 **10 秒**后全部生效（最大撤销延迟 10 秒）；
- D1 不可用期间，新下载/代理 **一律拒绝**，不允许沿用过期白名单；
- 管理员可一键 `downloads_paused = 1` 并配合 Dashboard WAF 规则立即止血（WAF 不等 isolate 缓存）。

### 5.7 数据生命周期与清理（解决审查问题 7）

D1 Free 单库 500 MB；DELETE 同样计写行。清理采用**机会式触发**（每 100 次请求或管理面板手动触发一次，单次 ≤3 条 DELETE、≤500 行，经 `ctx.waitUntil` 执行）：

| 表 | 保留期限 | 清理方式 |
|---|---|---|
| `ip_quota` | day 键 25 小时、hour 键 2 小时 | `DELETE FROM ip_quota WHERE expires_at < ? LIMIT 200` |
| `token_quota` | 与令牌 `exp` 一致（≤60 分钟）+ 5 分钟余量 | `DELETE FROM token_quota WHERE expires_at < ? LIMIT 200` |
| `download_leases` | `state != 'active'` 立即；active 租约 10 分钟 TTL | 先按 §5.1 释放过期 active 租约预算，再 `DELETE FROM download_leases WHERE expires_at < ? OR state != 'active' LIMIT 100` |
| `budget_state` | 90 天 | `DELETE FROM budget_state WHERE day < ? LIMIT 30` |
| `repo_daily_stats` | 90 天 | `DELETE FROM repo_daily_stats WHERE day < ? LIMIT 100` |
| `access_logs` | **容量硬上限 2,000 行**，且不超过 30 天 | 超过 2,000 行时 `DELETE FROM access_logs WHERE id IN (SELECT id FROM access_logs ORDER BY id ASC LIMIT 100)`；再按时间清理超 30 天记录 |

管理面板显示各表估算行数与「立即清理过期数据」按钮（仍受单次 ≤500 行上限约束）。

---

## 6. 缓存与 Range 设计（解决审查问题 9、10）

### 6.1 核心原则

**正确下载是硬要求，缓存是优化项。** 任何缓存路径失败必须退化为「上游流式透传」，绝不把整包读入 `arrayBuffer()` 或 `text()` 后在内存切片（128 MB isolate 内存限制，30–40 MB 及以上 APK 会直接超限）。

### 6.2 平台原生 Range 切片机制（已核实）

Cloudflare Cache API 文档明确规定：
- `cache.put()` 只接受 GET 且状态非 206 的响应；返回 `undefined` 无论是否真正存成功（故不可把 put 成功当作命中依据）；单对象上限 512 MB（Free/Pro/Business）；
- `cache.match(request)` 尊重请求头 `Range`：若缓存中存在带 `Content-Length` 的匹配响应，直接返回 **206**，由平台从缓存对象切片，**Worker 侧零整包缓冲**；越界返回 416；缓存不跨数据中心复制，Dashboard 预览无效果。
- 来源：https://developers.cloudflare.com/workers/runtime-apis/cache/

### 6.3 缓存策略与写入实际字节上限

| 资源 | 默认行为 | 缓存键（无 Range、无令牌、无签名 query） | TTL |
|---|---|---|---|
| Git Smart HTTP | 不缓存（`no-store`） | — | — |
| 动态授权 / 更新检查 / 管理接口 | 不缓存（`no-store`） | — | — |
| Raw 分支文件 | 短缓存 | 规范化 `owner/repo/raw/ref/path` | 300 s |
| Raw Commit SHA 文件 | 较长缓存 | 同上（SHA 不可变） | 86400 s |
| Codeload 分支源码 | 短缓存；**不承诺 Range** | 规范化 `owner/repo/archive/ref` | 300 s |
| Codeload Tag / SHA | 较长缓存；**不承诺 Range** | 同上 | 86400 s |
| Release 附件 / APK | **默认关闭**；管理员开启后仅缓存不可变版本化附件且 ≤`cache_max_bytes` | 规范化 `owner/repo/release/tag/asset` | 86400 s |

**缓存写入安全规则**：
1. 仅当上游 200、存在 `Content-Length` 且 `Content-Length <= cache_max_bytes`（默认 32 MiB）、无 `Set-Cookie`、无 `Location`、无签名 query、响应可缓存时进入写入分支；
2. **不信任 Content-Length 作为唯一大小依据**：缓存分支使用**实际字节计数流**，累计写入超过 `cache_max_bytes` 时立即对**缓存分支**调用 `cancel()` 并放弃写入，**绝不取消或影响客户端分支**；
3. `response.body.tee()` 的两个分支独立消费：`cache.put` 在 `ctx.waitUntil` 中执行并捕获所有异常（含 413）；缓存分支超时或客户端中断时仅结束缓存分支；客户端分支始终是主路径；
4. 缓存键始终使用**不带 Range 的规范化请求**；绝不把 206 传给 `cache.put()`；
5. `tee()` 缓冲压力缓解：仅对 ≤32 MiB 响应启用，大附件默认不缓存；若实测 backpressure 影响下载，可一键 `cache_release_attachments=0` 关闭。

### 6.4 Range 处理流程

1. **标准化**：仅接受单段 `Range: bytes=<start>-<end>`、`bytes=<start>-`、`bytes=-<suffix>`；多段 Range → 按 RFC 9110 允许忽略 Range，返回完整 200（避免内存切片与 multipart 复杂度）。
2. **缓存命中路径**（仅当资源类型允许缓存）：见 §6.5 条件请求流程；构造带 `Range` 的规范化请求调 `cache.match()`：
   - 206 → 出站字节计数流透传，记录 cache_hit；
   - 416 → 清空响应体返回 416 + `Content-Range: bytes */<size>`；
   - 200（无 Range 或条件请求要求完整响应）→ 透传完整流；
   - `undefined` → 走上游路径，记录 cache_miss。
3. **上游路径**：转发 `Range` 与条件头，`redirect: 'manual'` 逐跳校验；上游 206/416 直接透传净化响应（清空 416 响应体）；上游 200 按 §6.3 尽力写入缓存；**绝不缓存 206**。
4. **客户端中断**：`request.signal` abort / 流 `cancel` 时汇总已写入出站流的字节数，经 `ctx.waitUntil` 落入 Tier C 聚合，并按 §5.1 结算字节预占与释放租约。
5. **口径限制**：统计为「Worker 出站流近似字节」，不等于客户端 TCP 实收或 Cloudflare 计费字节；缓存 HIT/MISS 仅为当前机房 Cache API 观测。

### 6.5 Range 与条件请求组合（解决审查问题 10）

遵循 RFC 9110 优先级，缓存命中时保证不返回陈旧 206：

| 客户端请求 | 处理 |
|---|---|
| `If-None-Match` / `If-Modified-Since`（无 Range） | 以无 Range 缓存键 `cache.match()`；命中且校验器匹配返回 304（不切片、不计传输字节）；否则上游条件请求 |
| `If-Range` + `Range` | 先用无 Range 缓存键读取缓存响应的 `ETag` / `Last-Modified`；**仅当 `If-Range` 与缓存校验器匹配**才用带 `Range` 的 `cache.match()` 返回 206；不匹配则忽略 Range，转按 `If-None-Match` / `If-Modified-Since` 判断 304 或返回完整 200 |
| `If-Range` + `If-None-Match` + `Range` | `If-Range` 不匹配时忽略 Range，再按 `If-None-Match` 判定 304/200 |
| 仅 `Range`（单段） | 带 `Range` 的 `cache.match()` 返回 206/416；无缓存则上游转发 Range |
| 多段 `Range` | 忽略 Range，返回完整 200 |
| 非法 / 越界 `Range` | 语法非法 → 416 空体；已知长度且越界 → 416 + `Content-Range: bytes */<size>` 空体 |

缓存命中路径最多 2 次 `cache.match()` 调用（在 Free 50 次/请求配额内）。

### 6.6 开发阶段必须验证（真实 Workers Runtime，不部署生产）

- 使用 `workerd`（本地 `wrangler dev --local` / miniflare，非本地 mock Cache API）验证缓存命中 Range 206/416 由平台原生切片、Worker 内存峰值不随文件大小线性增长；
- 验证 §6.5 条件请求矩阵、`If-Range` 校验器不匹配时不返回陈旧 206；
- 验证缓存分支实际字节超限时仅取消缓存分支、客户端分支完成；
- 验证 30–40 MB 模拟大文件流式透传无整包缓冲。

---

## 7. 代理、白名单与上游安全

### 7.1 路径解析与编码规则（解决审查问题 4）

**目标**：既不误伤合法 GitHub 资源（空格、中文、`+`、`.`、含 `/` 的 tag/ref），又杜绝 URL Parser 归一化造成的校验/请求 TOCTOU 绕过。

**算法（按顺序执行）**：
1. **归一化前预检原始路径**：从 `request.url` 原始字符串提取 `?` 之前的路径部分（**不使用 `new URL().pathname` 作为预检输入**），拒绝原始串中的 `\`、`%5c`/`%5C`、`%00`、控制字符、连续 `//`、以及任何编码点段指示（`%2e%2e`、`%2e.`、` .%2e` 等，大小写不敏感）；
2. **解析后再次校验**：按 `/` 切分路径段，对每段仅做**一次** `decodeURIComponent`（失败即 403）；拒绝解码后的 `.` / `..`、NUL、控制字符、反斜杠；拒绝编码斜杠 `%2f`/`%2F` 出现在单个段内（避免改变段数）；
3. **规范重编码**：对每段解码结果用 `encodeURIComponent` 重新编码一次（保留安全未编码字符），得到**唯一规范路径**；
4. **重建上游 URL**：仅由规范段 + 固定路径模板拼接，**绝不把客户端原始 path 直接拼接到上游**；白名单与 scope 校验都基于同一规范段，消除归一化前后口径不一致；
5. **段级规则**：
   - `owner` / `repo`：仅 `^[A-Za-z0-9._-]+$`，不含 `%`、`.`/`..`，规范小写，repo ≤100 字符（GitHub 仓库名字符集本身不含 `%`）；
   - Release `tag`：允许含 `/`、空格、`+`、`.`、`-`、`_` 与合法 UTF-8 百分号编码；按段解码/重编码，拒绝点段；
   - Release `asset`：允许空格、`+`、`.`、`-`、`_`、括号、中文及合法百分号编码；按段解码/重编码，拒绝点段与分隔符编码；
   - Codeload / Raw `ref` 与 `path`：允许 `/` 与合法编码；按段解码/重编码，拒绝点段与分隔符编码；
   - 所有客户端 query 一律拒绝（Git `service=git-upload-pack` 除外；更新检查的 `owner/repo/channel` 为独立协议参数，不走代理路径）。

**结果**：合法资源（如 `My App v1.0+arm64.apk`、`refs/heads/feature/x`）可正常下载；`..`、`%2e%2e`、`%2f`、`%5c`、`%00`、双编码 `%252e%252e` 一律 403。

### 7.2 统一授权入口

所有 `/gh/*` 与 `/v1/download/*` 请求先经过 `whitelist.ts`：
1. B1 总请求预算闸（§5.4）已在入口完成；
2. `CF-Connecting-IP` 提取与 Tier B 快速检查；
3. Bearer 令牌 HMAC 验签（零 D1 写）；
4. §7.1 路径规范化与合法性检查；
5. 规范小写 `owner/repo` 与 `repos` 白名单比对（`enabled=1`）；缓存 TTL ≤10 秒；D1 不可用时不使用缓存放行；
6. 令牌 `scope` 与规范仓库/资源精确匹配；
7. Tier A 原子预算预占与并发租约（§5.2）→ 通过后进入代理。

### 7.3 上游逐跳重定向校验

- `fetch(upstreamUrl, { redirect: 'manual' })`，最多 5 跳；
- 每跳校验：`https`、443 端口、无 userinfo、主机名在精确白名单内：`github.com`、`codeload.github.com`、`raw.githubusercontent.com`、`release-assets.githubusercontent.com`、`objects.githubusercontent.com`；
- 签名主机（`release-assets` / `objects`）**仅允许**从已授权 `github.com/{owner}/{repo}/releases/download/...` 起始的重定向链进入，授权上下文随链路传递；静态主机白名单本身不足以证明资源归属；
- 绝不向客户端返回上游 `Location`；响应头剥离 `Location`、`Set-Cookie`、`WWW-Authenticate`、上游签名查询；请求头剥离 `Authorization`、`Cookie`、`CF-*`、自定义 `X-Forwarded-*`、`Upgrade`；仅放行最小请求头白名单。

### 7.4 代理路径映射

| 客户端路径 | 上游重建路径 | 方法 | Range |
|---|---|---|---|
| `/gh/{o}/{r}.git/info/refs?service=git-upload-pack` | `https://github.com/{o}/{r}.git/info/refs?service=git-upload-pack` | GET | 不适用 |
| `/gh/{o}/{r}.git/git-upload-pack` | `https://github.com/{o}/{r}.git/git-upload-pack` | POST（透传 pkt-line 二进制体，限制体大小，保留 `Git-Protocol`/`Accept`/`Content-Type`） | 不适用 |
| `/v1/download/{o}/{r}/releases/download/{tag}/{asset}` | `https://github.com/{o}/{r}/releases/download/{tag}/{asset}` | GET/HEAD | 支持 |
| `/gh/{o}/{r}/archive/refs/{heads\|tags}/{ref}.zip\|.tar.gz` | `https://codeload.github.com/{o}/{r}/zip\|tar.gz/refs/{heads\|tags}/{ref}` | GET | 不支持（上游忽略） |
| `/gh/{o}/{r}/raw/{ref}/{path...}` | `https://raw.githubusercontent.com/{o}/{r}/{ref}/{path}` | GET/HEAD | 支持 |

`git-receive-pack`、任何含 `receive-pack` 的路径或 `service` 参数、`Upgrade`/101、非白名单 HTTP 方法一律 403。

---

## 8. Web 管理面板、初始化与 AI Agent 接入指南

### 8.1 管理面板

- 单管理员；仪表盘（明确标注「今日 UTC」与「累计」、三类预算剩余与熔断状态）、仓库管理、下载保护设置（全部阈值可调）、**更新清单管理**（§3.3）、访问日志、AI Agent 接入指南；
- **AI Agent 接入指南**：正文由 `protocol/agent-guide.ts` 单一来源生成（协议版本、API 版本、授权流程、更新检查、下载、令牌过期、失败重试、Range、安全限制、不得写永久密钥、先检查现有更新机制、最小改动原则），面板最底部只做一键复制；不含任何管理员密码或服务端密钥；协议变更时指南自动同步。

### 8.2 管理员初始化与密钥权威（解决审查问题 12）

**唯一权威：D1 `admin.password_hash`。不使用任何 `ADMIN_PASSWORD` / `ADMIN_PASSWORD_HASH` 环境变量，不存在两套权威。**

首次部署流程：
1. 本地运行 `node scripts/hash-password.mjs` 生成 PBKDF2-SHA256 哈希串（WebCrypto，带随机盐与迭代参数）；
2. 所有者在 Dashboard D1 Console 执行一条 `INSERT INTO admin (id, password_hash, password_epoch, updated_at) VALUES (1, '<hash>', 1, <unix_ts>)`；
3. 首次登录改密：管理面板提供「修改密码」，更新 D1 行并 `password_epoch + 1`，使所有旧 Session 立即失效；
4. Worker 代码回滚不改变 D1 中的密码与 epoch，回滚后仍以 D1 为准；若回滚到不支持当前哈希参数格式的版本，部署手册须提示先确认兼容（哈希格式带版本前缀 `pbkdf2$`）。

**Dashboard Secrets（仅这些，无明文密码）**：`TOKEN_SECRET`、`SESSION_SECRET`、`IP_HASH_SECRET`，以及管理端导入可选的 `GITHUB_TOKEN`。全部为 Secret 类型，不进入源码与公开仓库。

**认证实现**：WebCrypto PBKDF2-SHA256（**不使用 scrypt**；迭代数按 Free 10 ms CPU 预算在本地实测设定，仅登录路径消耗）；`__Host-` Cookie（HttpOnly、Secure、SameSite=Strict）+ HMAC 签名载荷含 `epoch`/`exp`/`csrf`；CSRF double-submit + `Origin`/`Sec-Fetch-Site`；登录失败计数与锁定写 `admin`。

---

## 9. 构建产物与部署接口

- 构建命令（开发阶段）：本地 Node 打包生成 `dist/worker.js`——单文件 ES module，零 npm 运行时依赖，内含管理面板 HTML/CSS/JS，≤64 MiB（已核实官方文档一致）、**启动 ≤1 s**（禁止顶层昂贵初始化）、Free CPU ≤10 ms/请求（PBKDF2 仅在登录路径）；
- D1 初始化/升级脚本：`migrations/0001_init.sql`（与 `data/schema.sql` 一致），在 Dashboard D1 Console 执行；
- Dashboard 配置清单：
  - Bindings → D1 database → 变量名 `DB`
  - Settings → Variables and Secrets → 上述 4 个 Secret
  - Settings → Domains & Routes → Custom Domain：`gh.bobvane.top`
  - Compatibility date ≥ `2026-11-17`（`enable_request_signal` 默认启用）且标准 `TransformStream` 构造可用（≥ `2022-11-30`）
  - **WAF 速率规则（硬前置）**：`/healthz` 严格限速、公开入口突发限速、全站单 IP 粗筛（§5.4）
- 更新 Worker 代码只替换 `dist/worker.js`，不动 D1 绑定与数据；提供版本历史回滚说明；
- **不配置**：Workers Caching（`cache.enabled` 需 Wrangler，Dashboard 不可配）、Rate Limiting binding（Dashboard 不可配；由 D1 原子计数 + Dashboard WAF 规则替代）、Analytics Engine binding（保持纯 Dashboard 粘贴可部署）；
- Dashboard 粘贴部署流程需在实际部署手册中给出逐步骤截图级说明，并在开发阶段核对单文件产物的粘贴/保存/Deploy 流程（不部署生产）。

---

## 10. 一次性开发前的验证清单（不部署生产）

架构设计已解决全部 12 项审查问题；下列机制需在开发阶段以本地测试验证，未通过不进入发布：

1. **字节预算**：并发下载预占总和不超 `daily_byte_cap`；正常完成/中断/超时结算与未使用额度释放；租约过期兜底释放；未知 Content-Length 与 Git 会话预占行为。
2. **多条件原子占用**：全局/IP/令牌/租约四类失败注入下无部分占用；结算幂等；7429 与 D1 故障时新下载 fail-closed、已开始下载继续。
3. **更新元数据**：`release_manifest` 必填 sha256；导入流程限流与错误展示；`/v1/update` 不访问 `api.github.com`；`downloadUrl` 与白名单一致。
4. **请求与写行预算**：所有公开入口（含 `/v1/status`、`/v1/update`）计入 B1；`/healthz` 0 D1 且 WAF 规则前置；`d1_rows_estimated` 预算口径与实测 Row Metrics 一致性复核。
5. **路径与代理**：合法编码资源（空格、`+`、中文、含 `/` tag/ref）通过；`..`/`%2e%2e`/`%2f`/`%5c`/`%00`/双编码拒绝；Git `git-upload-pack` POST 放行、`git-receive-pack` 拒绝；重定向逐跳校验。
6. **缓存 Range**：真实 `workerd` Runtime 下缓存命中 206/416 原生切片、无整包缓冲；条件请求矩阵；缓存分支超实际字节上限仅取消缓存分支；30–40 MB 模拟大文件流式透传。
7. **数据生命周期**：过期配额、租约、日志、统计的清理上限与保留期限生效。
8. **管理面板**：初始化唯一权威（D1 哈希）、登录/退出/改密/Session 失效/CSRF、仓库增删、限额修改、日志、仪表盘、AI Agent 指南复制与版本一致性。

## 11. 明确不做的扩张

不新增用户体系、设备注册、多租户、私有仓库、任意 URL 代理、Git LFS、Submodule 自动代理、复杂微服务；不因缓存优化牺牲下载可靠性；不把生产凭据写入公开仓库；本轮不进行生产部署。
