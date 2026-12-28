# CF-OUG 整体架构设计（ARCHITECTURE.md）

> 版本 v1.0（2026-12-28）。依据 `docs/PLAN.md` v1.1 与所有者对 8 项审查结论的批准编写。
> 本轮只交付架构设计，不含实现代码、不部署生产。
> 设计优先级：**下载正确性 > 安全边界 > 资源保护 > 缓存优化**。

## 0. 架构决策总览

| 维度 | 决策 |
|---|---|
| 运行形态 | 单一 Cloudflare Worker（ES module，零 npm 依赖，单文件粘贴产物）+ 单一 D1 数据库 |
| 部署方式 | Cloudflare Dashboard 在线编辑器粘贴 `dist/worker.js`；D1 Binding、Secrets、Custom Domain 由所有者在 Dashboard 手工配置 |
| 生产域名 | `gh.bobvane.top`（Custom Domain；要求 `bobvane.top` 已有 Cloudflare active zone） |
| 存储 | D1 仅存白名单、配置、安全计数、聚合统计与限量日志；不逐请求写明细 |
| 客户端协议 | 版本化公开协议 `v1`，无账号、无永久客户端密钥、无设备注册 |
| 安全模型 | 仓库白名单 + HMAC 短期范围令牌 + 分层限流 + 保守内部熔断；**目标是提高滥用成本，不是官方客户端身份认证** |
| 缓存 | `caches.default` 手动缓存，仅缓存完整 200，命中后由平台原生 Range 切片返回 206；缓存是优化项，可整体关闭 |
| 故障策略 | 安全检查失败（D1 不可用/过载）→ 拒绝新下载（fail-closed）；统计失败 → 不影响已获准的流式下载 |

### 0.1 三个核心风险的架构结论（所有者指定必须解决）

1. **动态授权的实际防滥用能力**：公开授权接口必然可被任何人调用，HMAC 只证明令牌由服务端签发，不证明申请者是官方 App。因此采用「**公开授权 + 授权接口限流 + 短 TTL + 资源范围绑定 + 下游 IP/令牌/全局多重配额**」的分层成本模型；最终防线是全局日预算熔断，不依赖客户端身份。
2. **D1 原子计数瓶颈**：把计数拆成「实时原子安全计数（Tier A）/ 隔离内短窗口快速拒绝（Tier B）/ 延迟聚合统计（Tier C）」三层；热计数器收敛到单行、无热列索引、一次 `db.batch()` 提交；配置在 isolate 内短 TTL 缓存；D1 过载时安全路径拒绝、非安全路径放行已获准下载。30,000 请求/天与 30,000 写行/天只是**初始预算建议，不是已验证的安全阈值**，上线后按实测吞吐与 D1 过载率复核调整。
3. **缓存完整 200 再切片 206**：**不在 Worker 内读取整包到 `arrayBuffer()` 再手工切片**。Cloudflare Cache API 的 `cache.match()` 对带 `Range` 的请求会直接从缓存中的完整 200 响应（需带 `Content-Length`）原生返回 206/416，Worker 只透传流并统计出站字节。缓存写入采用 `tee()` + `ctx.waitUntil()` 尽力而为、可配置关闭；缓存不可用时由上游直接流式透传 Range，下载正确性不依赖缓存。

---

## 1. 模块划分与依赖（单文件构建视角）

源码采用模块化 TS/JS，构建时打包为单一零依赖 ES module；模块依赖为单向，无环：

```
src/
  index.ts                 入口：fetch(request, env, ctx)，路由分发与顶层异常兜底
  config.ts                默认配置、环境变量解析、配置 TTL 缓存
  types.ts                 Env / 协议 / DB 行类型定义
  lib/
    http.ts                响应构造、统一错误码、头净化、JSON 解析
    crypto.ts              WebCrypto：HMAC 令牌签发/校验、PBKDF2、Session、CSRF
    ip.ts                  可信 IP 提取（CF-Connecting-IP）、规范化
    url.ts                 严格路径解析、白名单规范化、上游 URL 重建
    stream.ts              出站字节计数 TransformStream、中断回调、限额字节预检
    time.ts                UTC 日窗口、时间戳
  data/
    schema.sql             D1 建表与索引（初始化与升级脚本）
    db.ts                  参数化查询封装、batch、7429 退避、meta.rows_read/written 累计
    counters.ts            Tier A 原子计数与并发租约、Tier B 隔离内窗口、Tier C 聚合刷新
    settings.ts            配置/白名单读取与 isolate 短 TTL 缓存
    logs.ts                限量环形访问日志
  auth/
    admin.ts               管理员登录、Session Cookie、CSRF、密码校验
    client.ts              客户端动态令牌签发与范围校验
  proxy/
    whitelist.ts           统一仓库授权入口（所有代理请求必经）
    upstream.ts            有限重定向逐跳校验、精确主机白名单、头净化
    git.ts                 Git Smart HTTP（仅 git-upload-pack）
    release.ts             Release 信息与附件/APK 下载（主场景）
    codeload.ts            ZIP/TAR.GZ 源码归档
    raw.ts                 Raw 文件
  cache/
    cache.ts               完整 200 缓存读/写、Range 规范化、HIT/MISS 统计
  protocol/
    status.ts              服务状态、协议版本、健康检查
    update.ts              统一更新检查接口
    agent-guide.ts         AI Agent 接入指南文本（服务端统一维护，前端只做复制）
  admin-ui/
    panel.ts               内嵌 HTML/CSS/JS 管理面板（无需外部静态资源）
scripts/
  build.mjs                生成 dist/worker.js（单文件、零依赖、内含管理面板）
  migrate.sql              D1 初始化 / 升级 SQL（与 data/schema.sql 一致）
```

依赖方向：`index → {auth, proxy, protocol, admin-ui, cache}`；`proxy → {whitelist, upstream, counters, cache}`；`auth → {lib, data}`；`data → {lib}`。禁止 `lib` 反向依赖 `data` 或 `proxy`。

---

## 2. 数据库结构（D1 / SQLite）

约束：参数化查询；无交互式事务；热计数行不建索引；单行 ≤2 MB；查询结果 ≤50 MB；SQL ≤100 KB；绑定参数 ≤100。

### 2.1 表定义

```sql
-- 管理员（单管理员，密码哈希与会话版本）
CREATE TABLE IF NOT EXISTS admin (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,          -- PBKDF2-SHA256: pbkdf2$<iter>$<salt_b64>$<hash_b64>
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
  daily_request_cap INTEGER NOT NULL DEFAULT 20000,
  daily_byte_cap INTEGER NOT NULL DEFAULT 5368709120,     -- 5 GiB 内部预算
  daily_d1_write_budget INTEGER NOT NULL DEFAULT 50000,  -- 内部 D1 写行预算（保守）
  warn_ratio REAL NOT NULL DEFAULT 0.7,
  per_ip_hour_cap INTEGER NOT NULL DEFAULT 120,
  per_ip_day_cap INTEGER NOT NULL DEFAULT 600,
  per_token_day_cap INTEGER NOT NULL DEFAULT 40,
  max_concurrent_downloads INTEGER NOT NULL DEFAULT 3,
  auth_ip_hour_cap INTEGER NOT NULL DEFAULT 20,          -- 授权接口单独限流
  auth_ip_day_cap INTEGER NOT NULL DEFAULT 100,
  cache_release_attachments INTEGER NOT NULL DEFAULT 0,  -- 默认关闭大附件缓存
  cache_max_bytes INTEGER NOT NULL DEFAULT 33554432,     -- 32 MiB
  updated_at INTEGER NOT NULL
);

-- 按 UTC 日的全局聚合计数（单行/日，热行无索引）
CREATE TABLE IF NOT EXISTS daily_counters (
  day TEXT PRIMARY KEY,                 -- YYYY-MM-DD (UTC)
  requests INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  d1_rows_written INTEGER NOT NULL DEFAULT 0,
  cache_hits INTEGER NOT NULL DEFAULT 0,
  cache_misses INTEGER NOT NULL DEFAULT 0,
  denied INTEGER NOT NULL DEFAULT 0,
  circuit_triggered INTEGER NOT NULL DEFAULT 0
);

-- 按 IP 的日/小时计数（仅安全关键路径写，带过期清理）
CREATE TABLE IF NOT EXISTS ip_quota (
  key TEXT PRIMARY KEY,                 -- "<day>|<ip>" 或 "<hour>|<ip>"
  count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);

-- 按令牌 jti 的计数（限制单令牌复用次数）
CREATE TABLE IF NOT EXISTS token_quota (
  jti TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- 并发下载租约（带过期时间，防进程崩溃泄漏名额）
CREATE TABLE IF NOT EXISTS download_leases (
  lease_id TEXT PRIMARY KEY,
  ip TEXT NOT NULL,
  scope TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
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
  kind TEXT NOT NULL,                   -- auth/update/git/release/codeload/raw/admin
  owner TEXT,
  repo TEXT,
  status INTEGER NOT NULL,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  ip_hash TEXT                          -- HMAC 截断哈希，不存明文 IP
);
CREATE INDEX IF NOT EXISTS idx_access_logs_ts ON access_logs(ts DESC);
```

### 2.2 D1 读写预算模型（初始建议，非已验证安全阈值）

| 路径 | 每次请求 D1 写行 | 说明 |
|---|---|---|
| 健康检查 `/healthz` | 0 | 不查 D1，返回静态存活与已缓存熔断状态 |
| 更新检查 `/v1/update` | 0（Tier C 聚合刷新） | 验签只做 HMAC，不写 D1；计数在 isolate 聚合后定时落库 |
| 授权申请 `/v1/auth/token` | 1–2（Tier A 原子） | 按 IP 小时/日原子自增 + 全局日请求计数；高频超限先由 Tier B 内存拒绝 |
| Release / APK 下载 | 2–4（Tier A 一次 `batch`） | 全局日请求/字节预占 + IP 日计数 + 令牌计数 + 并发租约；传输字节在结束/中断时聚合写 1 行 |
| Git `info/refs` GET | 0（Tier C 聚合） | 只读会话发现，不做 D1 写 |
| Git `git-upload-pack` POST | 2–4（Tier A 一次 `batch`） | 按一次拉取会话原子获取名额与日计数 |
| 管理面板读/写 | 按操作 | 管理操作低频，不进入热路径 |

`meta.rows_read` / `meta.rows_written` 在每次查询后累加进 isolate 内存与 `daily_counters.d1_rows_written`，用于内部 D1 写行预算熔断；**D1 免费版 100,000 写行/天（00:00 UTC 重置）**是硬上限，内部预算显著低于该值。

---

## 3. 客户端统一接入协议（v1）

### 3.1 端点一览

| 方法 | 路径 | 用途 | 鉴权 |
|---|---|---|---|
| GET | `/healthz` | Worker 存活检查（不查 D1） | 无 |
| GET | `/v1/status` | 服务状态、协议/API 版本、是否暂停、通用提示 | 无 |
| POST | `/v1/auth/token` | 申请短期范围令牌 | 无（严格限流） |
| GET | `/v1/update` | 统一更新检查 | Bearer 令牌（scope=`update`） |
| GET | `/v1/download/{owner}/{repo}/releases/download/{tag}/{asset}` | Release 附件 / APK 下载 | Bearer 令牌（scope 绑定该资源范围） |
| GET/POST | `/gh/{owner}/{repo}.git/info/refs` | Git Smart HTTP 引用发现（仅 `service=git-upload-pack`） | Bearer 令牌（scope=`repo:owner/repo`） |
| POST | `/gh/{owner}/{repo}.git/git-upload-pack` | Git 只读数据传输（**允许 POST**） | 同上 |
| GET | `/gh/{owner}/{repo}/archive/refs/{type}/{ref}.{ext}` | Codeload ZIP / TAR.GZ | Bearer 令牌 |
| GET | `/gh/{owner}/{repo}/raw/{ref}/{path...}` | Raw 文件 | Bearer 令牌 |
| GET/POST | `/admin/*` | 管理面板与 API | 管理员 Session + CSRF |

> 统一前缀 `/gh/` 承载所有代理入口，所有入口强制经过 `whitelist.ts` 的同一授权检查；`/v1/download/...` 为客户端主下载通道，映射到 GitHub `releases/download` 精确路径。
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
| `QUOTA_EXHAUSTED` | 429/503 | 全局日请求/字节/写行预算耗尽 |
| `DOWNLOADS_PAUSED` | 503 | 管理员暂停下载 |
| `UPSTREAM_ERROR` | 502 | GitHub 上游异常，安全失败 |
| `PROTECTION_UNAVAILABLE` | 503 | D1 检查失败，fail-closed 拒绝新下载 |
| `RANGE_NOT_SATISFIABLE` | 416 | Range 越界/非法 |

### 3.3 更新检查响应

`GET /v1/update?owner=<o>&repo=<r>&channel=<stable>` →
```json
{
  "protocol_version": "1.0",
  "version": "1.2.3",
  "versionCode": 123,
  "downloadUrl": "https://gh.bobvane.top/v1/download/o/r/releases/download/v1.2.3/app.apk",
  "sha256": "<64 hex>",
  "mandatory": false,
  "releaseNotes": "..."
}
```
`sha256` 由服务端从 Release 元数据/校验文件提供（缺失时返回 `null`，客户端不得把缺失当作校验通过）；客户端必须在安装前校验 SHA-256，Android 必须保留系统 APK 签名校验。更新检查接口不依赖 Cloudflare 内部变量、D1 表或 Worker 路由实现，便于未来迁移 VPS。

---

## 4. 动态授权设计（风险 1 的正式方案）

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
  - `update`：仅允许 `/v1/status` 与 `/v1/update`
  - `repo:<owner>/<repo>`：仅允许该仓库的代理路径（Git / Raw / Codeload）
  - `asset:<owner>/<repo>/<tag>/<asset>`：仅允许该具体 Release 附件下载（最严格，APK 下载推荐）
- TTL：默认 `update` 5 分钟、下载 15 分钟（管理员可调；上限 60 分钟）。
- `jti`：随机 16 字节；用于按令牌计数与可选吊销（通过 `token_version` 全局轮换 Secret/版本即可批量失效）。
- 验签：WebCrypto `crypto.subtle.verify('HMAC', key, sig, payload)`，零 D1 写入；仅对需要下载/代理的请求进入 Tier A 计数。

### 4.3 分层防滥用（公开授权接口下的实际约束力）

| 层 | 机制 | 作用与局限 |
|---|---|---|
| L1 授权申请限流 | `CF-Connecting-IP` 按小时/日原子计数（Tier A）+ isolate 内存短窗口（Tier B）+ 全局授权总量上限 | 阻止单 IP 脚本批量刷令牌；换 IP 可绕过，故需 L2/L3 |
| L2 令牌范围与 TTL | `asset:` 范围绑定具体仓库/版本/文件名，短 TTL | 为 A 仓库申请的令牌不能下载 B 仓库；无法长期复用 |
| L3 下载多重配额 | 每令牌次数上限、每 IP 小时/日上限、全局并发租约、全局日请求与字节预算 | 即使不断换令牌，同一 IP 与全局预算仍封顶；多 IP 攻击由全局预算兜底 |
| L4 管理员熔断 | `downloads_paused`、`circuit_open`、WAF 速率规则（Dashboard 配置） | 人工一键止血；WAF 在 Worker 之前拦截，节省请求额度 |
| L5 平台监控 | Cloudflare Dashboard Metrics / D1 Row Metrics + 告警 | 分钟级延迟与采样，无法保证先于 1027/D1 日限额触发（见 PLAN v1.1 第 2 条） |

**可信 IP**：仅使用 `CF-Connecting-IP`（由 Cloudflare 边缘写入）；绝不读取客户端可控的 `X-Forwarded-For` / `X-Real-IP` 作为限额键。

---

## 5. Tier A / B / C 计数与 D1 并发控制（风险 2 的正式方案）

### 5.1 分级规则

| 级别 | 用途 | 存储 | 一致性 | 失败策略 |
|---|---|---|---|---|
| **Tier A 实时原子** | 授权 IP 配额、下载并发租约、全局日请求/字节硬配额、令牌次数上限、暂停/熔断开关 | D1 `UPDATE ... WHERE ... RETURNING` + `db.batch()` | 全局原子（SQLite 单行条件更新） | **Fail-closed**：拒绝新的下载/代理/授权请求（503/429） |
| **Tier B 短窗口快速拒绝** | 单 IP / 单令牌 10–60 秒突发频率 | isolate 内存固定容量 LRU 滑动窗口（TTL 60s） | 机房/isolate 本地近似，非全局严格 | 只作快速拒绝，不替代 Tier A；内存满时降级为仅 Tier A |
| **Tier C 延迟聚合** | 传输字节、缓存 HIT/MISS、按仓库统计、更新检查计数、访问日志 | isolate 内存累加器 → `ctx.waitUntil` 定时/定量批量落库（≤30s 或满 N 条） | 最终近似；isolate 回收可能丢尾部增量 | 丢弃/延后统计，**不影响已获准下载继续流式传输** |

### 5.2 关键原子操作示例（设计语义）

- 全局配额预占（单次 `db.batch`，一个 SQLite 事务）：
  `UPDATE daily_counters SET requests = requests + 1, downloads = downloads + 1 WHERE day = ? AND requests < ? AND downloads < ? AND bytes_out < ? AND ? = 0 RETURNING ...`
  配合 `settings.circuit_open = 0` 与 `downloads_paused = 0` 的隔离检查。
- 并发租约获取：
  `INSERT INTO download_leases ... SELECT ... WHERE (SELECT COUNT(*) FROM download_leases WHERE expires_at > ?) < ?` 或单行计数条件自增 `UPDATE ... RETURNING`；租约带 `expires_at = now + 300s`；释放时按 `lease_id` 条件删除；过期租约惰性清理。进程异常终止时名额在 300s 后自动释放。
- IP / 令牌计数：`INSERT ... ON CONFLICT(key) DO UPDATE SET count = count + 1 WHERE count < ? RETURNING count`（原子、无 SELECT-then-UPDATE 竞态）。
- 所有语句均有 where 条件与上限，避免无界自增；热表 `daily_counters` 不建额外索引，减少写行放大。

### 5.3 读放大与配置缓存

- `settings`、`repos` 在 isolate 内存缓存 15 秒（白名单 30 秒）；管理员变更后最多秒级生效；缓存失效时仍可服务已获准请求。
- 配置首次读取失败：默认 `downloads_paused = 1`（fail-closed），`/healthz` 仍返回存活但标记 degraded。
- D1 `7429 overloaded`：仅对只读/幂等查询做指数退避 + 抖动（≤2 次）；写查询不盲目重试，直接按 Tier A fail-closed 返回 503。
- 统计落库使用 `db.batch()` 合并多行聚合为一次调用；不逐 Range 分段写 D1。

### 5.4 初始预算与验证要求

内部初始预算：≤20,000 请求/天、≤50,000 D1 写行/天、≤5 GiB 出站字节/天（均显著低于 Workers Free 100,000 请求/天与 D1 100,000 写行/天）。**这些是初始保守建议，不是已验证的安全阈值**；开发阶段需以本地压测验证单库并发更新延迟与 7429 触发点，上线后按 Cloudflare Dashboard 实测调整，并保留 Paid 升级路径。

### 5.5 故障矩阵

| 故障 | 健康检查 | 更新检查 | 授权申请 | 新下载 / Git POST | 已开始流式下载 |
|---|---|---|---|---|---|
| D1 超时/过载 | 200 (degraded) | 200（可返回缓存状态） | 503 fail-closed | 503 fail-closed | 继续完成（不中途切断） |
| GitHub 上游超时/非法重定向 | 200 | 200（缓存元数据） | 正常 | 502 安全失败 | 断开并释放租约 |
| 达到内部熔断阈值 | 200 (circuit_open) | 200（仍可检查更新） | 429/503 | 拒绝新下载，返回明确限额错误 | 已获准下载继续 |
| 管理员暂停下载 | 200 | 正常 | 正常 | 503 `DOWNLOADS_PAUSED` | 已获准下载继续 |

---

## 6. 缓存与 Range 设计（风险 3 的正式方案）

### 6.1 核心原则

**正确下载是硬要求，缓存是优化项。** 任何缓存路径失败都必须退化为「上游流式透传」，绝不把整包读入 `arrayBuffer()` 或 `text()` 后在内存切片（128 MB isolate 内存限制，30–40 MB 及以上 APK 会直接超限）。

### 6.2 平台原生 Range 切片机制（已核实）

Cloudflare Cache API 文档明确规定：
- `cache.put()` 只接受 GET 且状态非 206 的响应；返回 `undefined` 无论是否真正存成功（故不可把 put 的成功当作命中依据）；单对象上限 512 MB（Free/Pro/Business）。
- `cache.match(request)` 尊重请求头 `Range`：若缓存中存在带 `Content-Length` 的匹配响应，直接返回 **206**，由平台从缓存对象切片，**Worker 侧零整包缓冲**；越界返回 416；缓存不跨数据中心复制，Dashboard 预览无效果。
- 来源：https://developers.cloudflare.com/workers/runtime-apis/cache/

### 6.3 缓存策略表

| 资源 | 默认行为 | 缓存键 | TTL |
|---|---|---|---|
| Git Smart HTTP | 不缓存（`Cache-Control: no-store`） | — | — |
| 动态授权 / 更新检查 / 管理接口 | 不缓存（`no-store`） | — | — |
| Raw 分支文件 | 短缓存 | 规范化 `owner/repo/raw/ref/path`（不含令牌） | 300 s |
| Raw Commit SHA 文件 | 较长缓存 | 同上（SHA 不可变） | 86400 s |
| Codeload 分支源码 | 短缓存；**不承诺 Range** | 规范化 `owner/repo/archive/ref` | 300 s |
| Codeload Tag / SHA | 较长缓存；**不承诺 Range** | 同上 | 86400 s |
| Release 附件 / APK | **默认关闭**；可由管理员开启 `cache_release_attachments`，仅缓存不可变版本化附件且 ≤`cache_max_bytes`（默认 32 MiB） | 规范化 `owner/repo/release/tag/asset` | 86400 s |

### 6.4 Range 处理流程

1. **标准化**：仅接受单段 `Range: bytes=<start>-<end>`、`bytes=<start>-`、`bytes=-<suffix>`；多段 Range → 忽略 Range，返回完整 200（HTTP 规范允许服务器忽略 Range，且避免内存切片与 multipart 复杂度）。
2. **缓存命中路径**（仅当该资源类型允许缓存）：
   - 用规范化无令牌 URL 构造 `new Request(cacheUrl, { headers: { Range: normalizedRange } })` 调 `cache.match()`；
   - 返回 206 → 用出站字节计数流透传，记录 cache_hit；
   - 返回 416 → 清空响应体返回 416 + `Content-Range: bytes */<size>`；
   - 返回 200（无 Range 或平台忽略）→ 透传完整流；
   - `undefined` → 走上游路径，记录 cache_miss。
3. **上游路径**：
   - 转发 `Range` 到上游，`redirect: 'manual'` 逐跳校验；
   - 上游 206/416 → 直接透传净化后的响应（清空 416 响应体）；
   - 上游 200 且允许缓存、有 `Content-Length` 且 ≤`cache_max_bytes` → `response.body.tee()`，一路返回客户端，另一路用 `ctx.waitUntil(cache.put(...))` 尽力写入完整 200（带 `Cache-Control: public, max-age=...`）；`cache.put` 异常全部吞掉并记录诊断，不影响客户端；
   - **绝不**把 206 传给 `cache.put()`。
4. **客户端中断**：`request.signal` abort / 流 `cancel` 时汇总已写入出站流的字节数，经 `ctx.waitUntil` 落入 Tier C 聚合；释放 Tier A 并发租约。
5. **口径限制**：统计为「Worker 出站流近似字节」，不等于客户端 TCP 实收或 Cloudflare 计费字节；缓存 HIT/MISS 仅为当前机房 Cache API 观测。

### 6.5 开发阶段必须验证（在编码时作为单元测试/集成测试执行，不部署生产）

- 缓存命中时的 Range 206/416 由平台原生切片，Worker 内存峰值不随文件大小线性增长；
- 多段 Range、无效 Range、越界 Range、客户端中断的返回与统计行为；
- 缓存写入失败（超 512 MB、put 抛错、206 禁止 put）时下载仍成功；
- 30–40 MB 模拟大文件流式透传无整包缓冲。

---

## 7. 代理、白名单与上游安全

### 7.1 统一授权入口

所有 `/gh/*` 与 `/v1/download/*` 请求先经过 `whitelist.ts`：
1. `CF-Connecting-IP` 提取与 Tier B 快速检查；
2. Bearer 令牌 HMAC 验签（零 D1 写）；
3. 路径严格解析：拒绝 `%`、`..`、`.`、`\`、Unicode 点、NUL、控制字符、空 owner/repo、非法仓库名字符（仅 ASCII 字母数字 `. - _`，≤100）；
4. 规范小写后与 `repos` 白名单比对（`enabled=1`）；未命中或状态不可确认 → 403 fail-closed；
5. 令牌 `scope` 与请求仓库/资源精确匹配；
6. Tier A 原子配额与并发租约获取 → 通过后进入代理。

**上游 URL 只由校验过的 `owner`/`repo` 与固定路径模板重建**，绝不使用客户端原始 path 拼接。

### 7.2 上游逐跳重定向校验

- `fetch(upstreamUrl, { redirect: 'manual' })`，最多 5 跳；
- 每跳校验：`https`、443 端口、无 userinfo、主机名在精确白名单内：`github.com`、`codeload.github.com`、`raw.githubusercontent.com`、`release-assets.githubusercontent.com`、`objects.githubusercontent.com`；
- 签名主机（`release-assets` / `objects`）**仅允许**从已授权 `github.com/{owner}/{repo}/releases/download/...` 起始的重定向链进入，授权上下文随链路传递；静态主机白名单本身不足以证明资源归属；
- 绝不向客户端返回上游 `Location`；响应头剥离 `Location`、`Set-Cookie`、`WWW-Authenticate`、上游签名查询；请求头剥离 `Authorization`、`Cookie`、`CF-*`、自定义 `X-Forwarded-*`、`Upgrade`；仅放行最小请求头白名单。

### 7.3 代理路径映射

| 客户端路径 | 上游重建路径 | 方法 | Range |
|---|---|---|---|
| `/gh/{o}/{r}.git/info/refs?service=git-upload-pack` | `https://github.com/{o}/{r}.git/info/refs?service=git-upload-pack` | GET | 不适用 |
| `/gh/{o}/{r}.git/git-upload-pack` | `https://github.com/{o}/{r}.git/git-upload-pack` | POST（透传 pkt-line 二进制体，限制体大小，保留 `Git-Protocol`/`Accept`/`Content-Type`） | 不适用 |
| `/v1/download/{o}/{r}/releases/download/{tag}/{asset}` | `https://github.com/{o}/{r}/releases/download/{tag}/{asset}` | GET/HEAD | 支持 |
| `/gh/{o}/{r}/archive/refs/{heads\|tags}/{ref}.zip\|.tar.gz` | `https://codeload.github.com/{o}/{r}/zip\|tar.gz/refs/{heads\|tags}/{ref}` | GET | 不支持（上游忽略） |
| `/gh/{o}/{r}/raw/{ref}/{path...}` | `https://raw.githubusercontent.com/{o}/{r}/{ref}/{path}` | GET/HEAD | 支持 |

`git-receive-pack`、任何含 `receive-pack` 的路径或 `service` 参数、`Upgrade`/101、非白名单 HTTP 方法一律 403。

---

## 8. Web 管理面板与 AI Agent 接入指南

- 单管理员，密码用 WebCrypto PBKDF2-SHA256 + 随机盐存 `admin.password_hash`（**不使用 scrypt**；迭代数按 Free 10 ms CPU 预算在本地实测设定）；
- Session：`__Host-` Cookie（HttpOnly、Secure、SameSite=Strict），HMAC 签名载荷含 `epoch`（对应 `admin.password_epoch`）、`exp`、`csrf`；CSRF 用 double-submit + `Origin`/`Sec-Fetch-Site` 校验；登录失败计数与锁定写 `admin`；所有密钥来自 Dashboard Secret；
- 页面：仪表盘（明确标注「今日 UTC」与「累计」）、仓库管理、下载保护设置（全部阈值可调）、访问日志、AI Agent 接入指南；
- **AI Agent 接入指南**：正文由 `protocol/agent-guide.ts` 单一来源生成（包含协议版本、API 版本、授权流程、更新检查、下载、令牌过期、失败重试、Range、安全限制、不得写永久密钥、先检查现有更新机制、最小改动原则），面板最底部只做一键复制；不含任何管理员密码或服务端密钥；协议变更时指南自动同步。

---

## 9. 构建产物与部署接口

- 构建命令（开发阶段）：本地 Node 打包生成 `dist/worker.js`——单文件 ES module，零 npm 运行时依赖，内含管理面板 HTML/CSS/JS，≤64 MiB、启动 ≤1 s；
- D1 初始化/升级脚本：`migrations/0001_init.sql`（与 `data/schema.sql` 一致），在 Dashboard D1 Console 执行；
- Dashboard 配置清单：
  - Bindings → D1 database → 变量名 `DB`
  - Settings → Variables and Secrets → Secrets：`ADMIN_PASSWORD_HASH`（或初始化用 `ADMIN_PASSWORD` + 首次登录改密）、`TOKEN_SECRET`、`SESSION_SECRET`、`IP_HASH_SECRET`
  - Settings → Domains & Routes → Custom Domain：`gh.bobvane.top`
  - Compatibility date ≥ `2026-11-17`（`enable_request_signal` 默认启用）且标准 `TransformStream` 构造可用（≥ `2022-11-30`）
- 更新 Worker 代码只替换 `dist/worker.js`，不动 D1 绑定与数据；提供版本历史回滚说明。
- **不配置**：Workers Caching（`cache.enabled` 需 Wrangler，Dashboard 不可配）、Rate Limiting binding（Dashboard 不可配；由 D1 原子计数 + Dashboard WAF 速率规则替代）、Analytics Engine binding（保持纯 Dashboard 粘贴可部署）。

---

## 10. 一次性开发前的验证清单（不部署生产）

架构设计已解决三个风险的设计层面问题；下列机制需在开发阶段以本地测试验证，未通过不进入发布：

1. **动态授权**：公开授权申请超频被拒；令牌过期/伪造/越权被拒；同 IP 不断重申令牌仍受 IP 与全局配额约束；D1 故障时新下载 fail-closed。
2. **D1 并发计数**：并发下载抢占同一计数器无超卖；并发租约过期释放；7429/超时时健康与已开始下载的行为符合故障矩阵；聚合写行数在预算内。
3. **缓存 Range**：缓存命中 Range 206/416 由平台原生切片、无整包缓冲；多段/非法/越界 Range 处理正确；缓存写入失败不影响下载；30–40 MB 模拟大文件流式透传通过。
4. **白名单与代理**：Git `git-upload-pack` POST 放行、`git-receive-pack` 拒绝；大小写/编码/点段/重定向绕过全部拒绝；Release/APK、Codeload、Raw 覆盖完整测试。
5. **管理面板**：登录/退出/密码错误/未授权访问/CSRF/仓库增删/限额修改/日志/仪表盘/AI Agent 指南复制与版本一致性。

## 11. 明确不做的扩张

不新增用户体系、设备注册、多租户、私有仓库、任意 URL 代理、Git LFS、Submodule 自动代理、复杂微服务；不因缓存优化牺牲下载可靠性；不把生产凭据写入公开仓库；本轮不进行生产部署。
