# CF-OUG 整体架构设计（ARCHITECTURE.md）

> 版本 v1.25（2026-12-28）。按 RFC 9110 §13.1.5 修正 §6.4 If-Range 的 HTTP-date 匹配条件为与当前 Last-Modified 精确相等（不套用 If-Unmodified-Since 的「不晚于」规则）；其余章节不再改动。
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
| 预算日归属 | **B1/B3 按预占日（下载开始 UTC 日）归属**：`5 GiB/天` = 按 UTC 日新增预占的字节预算，跨日下载全部计入开始日；**B2 D1 写行按实际写入日归属**（§5.4） |
| B2 账本模型 | **按实际 UTC 写入日的独立 `d1_write_ledger[?write_day]` 单调累计完整 W**（含账本自身与索引，W 按 §5.5 逐事务推导）；非终态事务额外预留 `SETTLE_W_MAX = 7 × (活跃租约数 + 本次新建租约数)` 终态余量；B3 字节预算仍按 `budget_state[?lease_day]` 预占日归属 |
| 字节结算模型 | 正常/断连精确结算；Worker 崩溃时 T-ZOMBIE 按 `heartbeat_window_byte_cap` 最坏计提进 `bytes_out`，保证真实出站 ≤ 内部预算（保守上界，§5.2/§5.9） |
| 缓存 | `caches.default` 手动缓存，仅缓存完整 200，命中后由平台原生 Range 切片返回 206；缓存是优化项，Release/APK 附件缓存默认关闭 |
| 故障策略 | 安全检查失败（D1 不可用/过载）→ 拒绝所有新下载与代理请求（fail-closed）；统计失败 → 不影响已获准的流式下载 |

### 0.1 三个核心风险的架构结论

1. **动态授权的实际防滥用能力**：公开授权接口必然可被任何人调用，HMAC 只证明令牌由服务端签发，不证明申请者是官方 App。采用「公开授权 + 授权接口限流 + 短 TTL + 资源范围绑定 + 下游 IP/令牌/全局多重配额」的分层成本模型；最终防线是全局预算熔断，不依赖客户端身份。
2. **D1 原子计数瓶颈**：Tier A（实时原子安全计数与字节预占/结算）/ Tier B（isolate 内短窗口快速拒绝）/ Tier C（延迟聚合统计）。每个预算转换是**单个** `db.batch()` SQLite 事务，末尾 `tx_guard` 断言哨兵把任一业务语句 0 行转为 CHECK 约束错误使整批回滚。
3. **缓存完整 200 再切片 206**：**不在 Worker 内读取整包到 `arrayBuffer()` 再手工切片**。Cloudflare Cache API 的 `cache.match()` 对带 `Range` 的请求会从缓存的完整 200 响应（需带 `Content-Length`）原生返回 206/416；`If-Range` 由应用层校验后决定是否向 `cache.match()` 传 `Range`。

### 0.2 二十四审查落实索引

| 版本 | 落实章节 |
|---|---|
| v1.0 审查 12 项 | §3.3、§5.6、§6、§7.1、§8.2 |
| v1.1 审查 9 项 | §5.1–5.4、§7.1、§7.4、§7.5 |
| v1.2 审查 10 项 | §2.1 `tx_guard`、§5.0 三类结果、§5.2 断言回滚、§5.1 逐 chunk 闸门、§5.5 账本 |
| v1.3 审查 20 项 | §5.4 预占日归属、§5.3 配额 `last_claim_id` 与过期重置、§5.2 严格字节守恒与 T-TOPUP、§5.5 日初始化与登录写行、§7.5/7.6 Range 与 Git 独立流程、§3.4 接口契约、§5.9 不变量 |
| v1.4 审查 20+ 项 | §5.2 僵尸尾量最坏计提、§5.2 心跳熔断、§5.2 T-UPGRADE 完整断言、§5.3 缓存 416 统一、§5.7 故障矩阵、§8.2 PBKDF2 契约 |
| v1.5 审查 10 项 | §5.5 单一累计 B2 账本、§5.2 心跳 CAS + claim 幂等、512 MiB 仅未知长度、T-ZOMBIE SQL 强制 min、§5.1 双闸门、§5.3/6.4 304 终态、§5.2 T-FINAL 重读重试、T-B2-RESERVE |
| v1.6 审查 8 项 | §5.5 索引清单重算全部 W（`rows_written` 含主键索引）、跨日活跃租约配置下调守卫、§5.2 `lease_version` 零增量 CAS、`?final_delta <= ?reserved_remaining` SQL 约束、B1 与内部 HEAD 预检口径、T-TOPUP 公式、T-B2-RESERVE 批次上限 |
| v1.7 审查 7 项 | §5.2 T-HEARTBEAT 字节预算 WHERE 去掉误减 delta、B1 入站计数提前至入口事务（与 T-ACQUIRE 分离）、§5.2/§5.5 用户 HEAD 全套配额写行 W=11、§3.4/§5.5 管理端 Release 单事务 1 条、§5.9 I1 分阶段守恒表述、§5.5 配置下调完整事务 SQL |
| v1.8 审查 3 项 | §5.2 T-HEARTBEAT 的 B2 `+3` 预扣与守卫已在完整文档落实（明确标注行号）、§5.9 I1 僵尸尾量运行时联合证明、§5.2 心跳完整字段断言与 CAS、§5.5 T-ENTRY 保守预扣吞吐口径 |
| v1.9 审查 1 P0 + 2 非阻断 | §5.2 T-ZOMBIE 完整释放 `R` 并计提 `billed`、§5.9 I1/I2/字节预算/配置守卫重新核对、§2.1 澄清 `head_ip_quota` 为 `ip_quota` key 类型、§10 T-UPGRADE 并发测试 |
| v1.10 审查 1 P0 | §5.5 管理员配置更新事务 B2 预扣 `+1` → `+2`（`budget_state` 1 + `settings` 1），补入账本表并明确 T-ENTRY W=9 归属边界 |
| v1.11 审查 1 P0 | §2.1 `d1_write_ledger[实际写入日]`、§2.2/§5.2/§5.4/§5.5/§5.9 B2 与 B3 日归属分离，非终态事务预留 `4×活跃租约数` 终态余量 |
| v1.12 审查 2 P0 + 1 P1 | §5.2/§5.5 `SETTLE_W_MAX = 7` 替代 4、T-ACQUIRE 守卫计入新建租约 `+1`、§2.3 用户 HEAD W=14 |
| v1.13 审查 1 P0 + 1 P1 | §5.5 配置下调守卫显式计入本事务 `+4` 且先于账本自增执行、§5.2/§5.4 `?lease_day` 在 T-ENTRY 固定并贯穿整请求 |
| v1.14 审查 1 P1 | §5.5 配置下调守卫由历史 `MAX(rows_estimated)` 改为当前写入日 `d1_write_ledger[?write_day]` |
| v1.15 审查 1 P1 | §2.2/§5.2/§5.6 B1 定义为「T-ENTRY 准入请求数」，全部到达请求归 B0 / WAF / Dashboard |
| v1.16 审查 1 P1 | §5.2 T-ENTRY 写前只读/内存预筛、§5.5 失败 batch 的平台计量诚实边界、§10 平台计量实测门禁 |
| v1.17 审查 1 P0 + 1 P2 | §5.2/§5.5 T-ENTRY 收敛为纯入口事务（管理入口 W=6）、管理写操作独立事务 W 契约、§5.2 预筛 `>` 对齐原子准入 |
| v1.18 审查 1 P0 + 3 P1 + 1 P2 | §5.2/§8.2 `/admin/login` 唯一未认证事务例外与 CSRF/Origin 阶段、预筛仅用单调数据、登录 IP 限流与锁定后零业务写入、§5.5/§10 双环境平台计量门禁、Free 计划 B2/B1 硬上限 SQL 约束 |
| v1.19 审查 2 P0 + 3 P1 | §5.2 T-ENTRY 路径配额显式条件分支与逐路径 W 对账、§2.2/§5.6 B0 不可保证风险与 WAF 60/min、统一 WAF→Tier B→T-ENTRY 顺序、§5.7 熔断期 T-FINAL 不执行由 T-ZOMBIE 延迟释放、登录锁定仍计 T-ENTRY W=6 |
| v1.20 审查 1 P0 + 2 P1 | §5.6 Tier B 覆盖全部非 `/healthz` 入口、§2.2/§5.6 修正 WAF 计数口径、§8.2 `__Host-` Cookie 完整属性、§5.5/§10 跨日次日首笔终态初始条件证明与专项测试 |
| v1.20 二轮审查 1 P0 + 5 P1 + 4 P2 | §5.2 写前只读权威检查、§5.6 写事务禁止同 claim 重试、§5.2/§8.2 登录 `password_epoch` CAS、§2.2 B4 读行预算、§7.1 base64url 解码后同标准校验、§5.5 吞吐量口径、§9 WAF 规则参数表、§6.4 If-Range 强校验、§7.1 字面百分号规则 |
| 有条件通过意见 4 项 | §6.3 `cache.put()` 正常解析 vs 抛错、§2.2 B4 校准目标与降级阈值边界、§6.4 If-Range 日期语义、§5.5 `T-ADMIN-LOGIN` 单独标注 |
| 最终意见 1 项 | §2.2/§10 B4 明确为「每日容量规划目标 + 单事务校准指标」，非每日硬熔断 |
| RFC 9110 §13.1.5 核对 | §6.4 If-Range HTTP-date 改为与 `Last-Modified` 精确相等；架构冻结候选 v1.25 |

---

## 1. 模块划分与依赖（单文件构建视角）

源码采用模块化 TS/JS，构建时打包为单一零依赖 ES module；模块依赖单向、无环：

```
src/
  index.ts                 入口：fetch(request, env, ctx)，路由分发、WAF/Tier B 之后的 T-ENTRY 入站准入闸（所有非 /healthz 请求的第一个 D1 事务）、顶层异常兜底
  config.ts                默认配置、环境变量解析、配置 TTL 缓存
  types.ts                 Env / 协议 / DB 行类型定义
  lib/
    http.ts                响应构造、统一错误码、头净化、JSON 解析
    crypto.ts              WebCrypto：HMAC 令牌、PBKDF2、Session、CSRF、IP 哈希
    ip.ts                  可信 IP 提取（CF-Connecting-IP）
    path.ts                路径解析、base64url ref/tag、单段解码重编码、上游 URL 重建
    range.ts               Range 全形式归一化（start/end/后缀/多段）
    stream.ts              逐 chunk 双闸门、心跳驱动流、硬上限截断、中断回调
    time.ts                UTC 日窗口、时间戳
  data/
    schema.sql             D1 建表与索引（初始化与升级脚本）
    db.ts                  参数化查询封装、batch 事务、tx_guard 断言、7429 退避、meta 累计
    budget.ts              §5 核心：断言事务状态机、心跳/追加预占、结算、清理、B2 预留事务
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
  d1_daily_read_budget INTEGER NOT NULL DEFAULT 4000000,  -- B4：D1 Free 5,000,000 读行的 80%
  heartbeat_window_byte_cap INTEGER NOT NULL DEFAULT 262144, -- 256 KiB
  unknown_size_reserve INTEGER NOT NULL DEFAULT 33554432, -- 32 MiB 初始/追加步长
  unknown_size_hard_cap INTEGER NOT NULL DEFAULT 536870912, -- 512 MiB 仅未知长度单租约硬上限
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
  updated_at INTEGER NOT NULL,
  last_claim_id TEXT                    -- 管理配置事务断言用（非索引列）
);

-- 当前 UTC 日的 B3 预算单行（按预占日；热行无索引；不含 downloads_paused / circuit_open / B2 写行）
CREATE TABLE IF NOT EXISTS budget_state (
  day TEXT PRIMARY KEY,                 -- YYYY-MM-DD (UTC)，按预占日归属 B3，首次请求由 T-ENTRY 幂等创建
  requests INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0,
  downloads_active INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  bytes_reserved INTEGER NOT NULL DEFAULT 0,
  cache_hits INTEGER NOT NULL DEFAULT 0,
  cache_misses INTEGER NOT NULL DEFAULT 0,
  denied INTEGER NOT NULL DEFAULT 0,
  circuit_triggered INTEGER NOT NULL DEFAULT 0,
  last_claim_id TEXT
);

-- B2 写行预算单行（按实际 UTC 写入日归属，与 Cloudflare D1 自然日额度口径一致）
CREATE TABLE IF NOT EXISTS d1_write_ledger (
  day TEXT PRIMARY KEY,                 -- 实际执行 SQL 写入的 UTC 日
  rows_estimated INTEGER NOT NULL DEFAULT 0, -- 单调累计最坏写行预扣（含本表自身写入）
  last_claim_id TEXT
);

-- 事务断言哨兵：正常无任何行；INSERT v=1 触发 CHECK 约束错误，使整个 batch 回滚
CREATE TABLE IF NOT EXISTS tx_guard (
  v INTEGER NOT NULL CHECK (v = 0)
);

-- 按 IP / 令牌的短周期计数（text 主键各含 1 个主键索引）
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

-- 下载租约（text 主键 1 索引 + 2 个二级索引；lease_version 使 delta=0 心跳仍可 CAS）
CREATE TABLE IF NOT EXISTS download_leases (
  lease_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,                    -- 预占日（UTC），整个下载生命周期不变
  ip TEXT NOT NULL,
  scope TEXT NOT NULL,
  reserved_bytes INTEGER NOT NULL,
  accounted_bytes INTEGER NOT NULL DEFAULT 0,
  total_accounted_bytes INTEGER NOT NULL DEFAULT 0,
  content_length INTEGER,
  state TEXT NOT NULL DEFAULT 'active', -- active | settled | expired
  lease_version INTEGER NOT NULL DEFAULT 0, -- 每次成功心跳/终态 +1，零增量 CAS 依据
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

-- 按仓库的日聚合统计（复合 text 主键含 1 个主键索引）
CREATE TABLE IF NOT EXISTS repo_daily_stats (
  day TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, owner, repo)
);

-- 限量环形访问日志（integer 主键无额外索引 + 1 个二级索引）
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
| **B0 平台请求额度** | 账户级 Workers Free 100,000 请求/天（共享） | 平台硬上限，**Worker 内部无法提供可证明的每日硬上限（剩余风险）** | WAF 边缘按 IP/数据中心计数前置限速（Free 计划无跨数据中心全局共享计数）+ Dashboard 用量监控 | 1027 不可由 Worker 阻止；**明确列为不可保证的剩余风险** |
| **B1 内部准入请求预算** `worker_daily_request_cap` | **成功通过入口事务 T-ENTRY 的入站非 `/healthz` 请求数（admitted requests）** | 业务准入预算（非平台请求保护） | **每个入站请求最先执行 T-ENTRY `requests+1`**，早于任何上游预检、管理员认证、业务授权、缓存查询、Range/304 前置判定；T-ENTRY 完整提交才计入，任一条件失败则整批回滚、零 D1 写入（不消耗 B1/B2）；**内部上游 HEAD 预检不计 B1**（§2.3） | D1 不可用 → 503 fail-closed |
| **B2 内部 D1 写行预算** `d1_daily_write_budget` | 本 Worker 全部 D1 写行（含主键/二级索引） | 全局单调累计最坏写行预扣，**按实际 UTC 写入日归属 `d1_write_ledger[?write_day]`** | 每个写事务按 §5.5 预扣完整 W（含账本表自身写入）；非终态事务额外预留 `SETTLE_W_MAX = 7 × (活跃租约数 + 本次新建租约数)` 终态余量；终态事务可用当日完整预算 | 非终态写失败 → 拒绝新写/停流；终态写由当日预留余量保障 |
| **B3 业务下载额度** | 并发、下载次数、字节、IP/令牌配额 | 硬限制（全局原子预占） | §5.1–5.4 断言事务状态机；未知长度支持 T-TOPUP；僵尸尾量最坏计提 | 拒绝新下载，已获准下载继续 |
| **B4 D1 读行监控与校准目标** `d1_daily_read_budget` | D1 Free 5,000,000 读行/天 | **每日容量规划目标 + 单事务校准指标，非每日硬熔断** | 逐事务 `meta.rows_read` 单事务上界校准（§10）与 isolate 本地累加 → Tier C 汇总；`COUNT(active_leases)` 走 `idx_leases_state` 且受 `max_concurrent_downloads` 约束；管理面板读取一律带 `LIMIT`；**不建立全局原子读行账本，也不做读行预占与结算** | 本地/监控估算达到 4,000,000（80%）时暂停 Tier C/清理并拒绝管理面板重查询，不阻断已获准下载；**单事务上界不能证明每日累计上界，实际每日平台读行额度依赖 Cloudflare Dashboard 监控** |

**统一初始预算（全文一致，非已验证安全阈值）**：`worker_daily_request_cap = 20,000`/天、`d1_daily_write_budget = 50,000` 写行/天（D1 Free 100,000 留 50% 余量）、`daily_byte_cap = 5 GiB`/天（按预占日）、`daily_download_cap = 5,000`/天。上线后按实测复核调整。

**B0 与 B1 的计数口径区分（诚实边界）**：
- **全部到达 Worker 的入站请求（attempts）**：包括被 T-ENTRY 拒绝（B2 耗尽、`circuit_open=1`、B1 达上限、路径配额不足或 D1 故障）的请求；这类请求由 **B0 平台额度 + WAF 前置速率规则 + Cloudflare Dashboard Workers 请求量监控** 覆盖，仪表盘不得把 B1 当作全量请求数。
- **准入请求（admitted，`budget_state.requests`）**：仅 T-ENTRY 完整提交的请求。因 T-ENTRY 是单个原子事务，拒绝时整批回滚、**零 D1 写入**；Worker 不可能在 D1 不可用或 B2 耗尽时再原子地全局累计「失败请求数」（那本身需要一次 D1 写入）。
- 因此 B1 是「内部准入请求预算」，B0 是「全部入站请求的平台额度」；两者在监控面板分列显示，文档与测试一律使用「准入请求数」表述。
- **B0 剩余风险（不可保证，必须明示）**：Workers Free 无法在 Worker 或 WAF 内提供可证明的全局每日 100,000 请求硬上限。Cloudflare WAF 速率计数器按规则的 `characteristics` 组合分别维护，且自动包含 `cf.colo.id`，Free 计划主要按 IP 与数据中心计数；跨数据中心全局限速属于 Advanced Rate Limiting 能力，不适用于 Free 计划 IP 特征。因此**不得把「60 次/分钟」换算成全站 86,400 次/天的理论日上限**，WAF 只能是按 IP/机房的前置降噪，不能作为全局日容量证明。B1 是请求到达 Worker 后的准入计数，WAF 与 B1 达上限后的拒绝请求本身仍消耗平台请求；`/healthz` 不写 D1 但仍消耗平台请求。超出平台额度时返回 `1027`，所有请求失败。**不得把 B1 20,000/80,000 或 WAF 速率描述为等效的每日平台请求硬保护**；依据所有者说明第 3 条，该边界与「无实时额度 API」一并保留为 Cloudflare Dashboard 用量监控项，上线后按实测复核并决定是否升级 Paid。

### 2.3 B1 入站请求与内部 HEAD 预检的计数口径

| 类别 | 是否消耗 B1 `requests` | 是否消耗 `head_ip_hour_cap` | 计入的预算 |
|---|---|---|---|
| **用户发起的 HEAD 请求**（如 `HEAD /v1/download/...`） | **是**（T-ENTRY 最前 `requests+1`） | **是**（`ip_quota` head key 更新） | B1 + B2（W=14，含账本自身、IP 日/小时与令牌配额）+ IP/令牌请求频率；不计 B3；不创建租约 |
| **Worker 为 GET 下载发起的内部上游 HEAD 预检** | **否**（不是入站请求；该 GET 已在 T-ENTRY 计入一次 `requests`） | **否**（不更新 `head_ip_quota`） | 只消耗该 GET 的上游子请求数（≤5，在 Free 50/请求配额内）与同 GET 已计的 B1/B2；继承该 GET 的 IP/令牌配额 |

§7.5 中「HEAD 预检受 B1、IP/令牌与 `head_ip_hour_cap` 约束」仅指**用户 HEAD 请求**；内部预检不再独立增加 `requests`，避免一次 GET 消耗两次 B1 额度。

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

> `encodedTag` / `encodedRef` 为 UTF-8 base64url（无填充、无 `/`、无 `%`），由服务端生成 `downloadUrl` 时统一编码。
> **Git POST 边界**：`git-upload-pack` 只读放行；`git-receive-pack`、含 `receive-pack` 的路径或 `service`、`Upgrade`/101 一律 403。
> **HEAD 口径**：计入 B1、IP/令牌请求频率与 `head_ip_hour_cap`，**不计入 B3**；不读响应体、不创建租约。

### 3.2 统一错误码

JSON `{ "error": { "code": "...", "message": "...", "retry_after": 60 } }`：`AUTH_REQUIRED`/`AUTH_INVALID`/`AUTH_EXPIRED`/`AUTH_INVALID_SCOPE` (401/403)、`AUTH_RATE_LIMITED` (429)、`REPO_NOT_ALLOWED` (403)、`REPO_WRITE_FORBIDDEN` (403)、`RATE_LIMITED` (429，含 HEAD 超频)、`QUOTA_EXHAUSTED` (429/503)、`DOWNLOADS_PAUSED` (503)、`UPSTREAM_ERROR` (502)、`PROTECTION_UNAVAILABLE` (503)、`RANGE_NOT_SATISFIABLE` (416)。

### 3.3 更新检查数据来源

**唯一权威：D1 `release_manifest`**；公开热路径绝不调用 `api.github.com`，也不抓 GitHub 网页。字段：`version`（管理员确认）、`versionCode`（必填整数）、`downloadUrl`（服务端按 `owner/repo/base64url(tag)/asset_name` 重建）、`sha256`（**必填 64 hex**，客户端安装前校验）、`mandatory`、`releaseNotes`（≤16 KB 输出转义）。管理端可选 Secret `GITHUB_TOKEN` 导入 GitHub Release 候选，补齐后保存；导入不等于自动发布；`api.github.com` 仅管理端白名单。

### 3.4 精确接口契约（一次性实现依据）

**客户端协议**：
- `GET /v1/status` → `200 { protocol_version, api_version, downloads_paused, circuit_open, server_time }`（公开）
- `POST /v1/auth/token`，body `{ "scope": "update" | "repo:<owner>/<repo>" | "asset:<owner>/<repo>/<tag>/<asset>" }` → `200 { token, expires_in, scope }`；scope 必须属于白名单，否则 403 `AUTH_INVALID_SCOPE`；TTL 服务端决定
- `GET /v1/update?owner=<o>&repo=<r>&channel=<stable>&current=<ver>`，Bearer `update` → `200 { protocol_version, version, versionCode, downloadUrl, sha256, mandatory, releaseNotes }`；`update` scope 允许访问所有已启用白名单仓库的更新清单；无 manifest 404；`current` 仅诊断
- `GET/HEAD /v1/download/{o}/{r}/releases/download/{b64u(tag)}/{asset}`，Bearer `asset:` → 200/206/304/416/502/503；透传净化后的 `Content-Type`、`Content-Disposition`、`Content-Length`、`Content-Range`、`Accept-Ranges`、`ETag`、`Last-Modified`
- `GET /gh/{o}/{r}.git/info/refs?service=git-upload-pack` → 200 `application/x-git-upload-pack-advertisement`（`Cache-Control: no-store`）
- `POST /gh/{o}/{r}.git/git-upload-pack`，`Content-Type: application/x-git-upload-pack-request`，**流式请求体 ≤ `git_post_body_max_bytes = 1 MiB`**（不依赖 Content-Length，超限 413），透传 `Git-Protocol`/`Accept`/`Content-Type`
- `GET /gh/{o}/{r}/archive/refs/{heads|tags}/{b64u(ref)}.{zip|tar.gz}`、`GET /gh/{o}/{r}/raw/{b64u(ref)}/{path...}`

**管理 API（均需 `__Host-` Session Cookie + CSRF token）**：
- `GET /admin/login`、`POST /admin/login`、`POST /admin/logout`、`POST /admin/password`
- `GET /admin/dashboard`、`GET /admin/logs?limit=&offset=`
- `GET/POST /admin/repos`、`POST /admin/repos/toggle`、`DELETE /admin/repos`
- `GET/POST /admin/settings`（下调受 §5.5 跨日一致性守卫）
- `GET/POST /admin/releases`、`POST /admin/releases/import`（**import 只返回候选列表，不写库**；保存走 `POST /admin/releases`，**单事务最多写入 1 条 `release_manifest`**，见 §5.5）
- `POST /admin/maintenance/pause-downloads`、`resume-downloads`、`cleanup`
- `GET /admin/agent-guide`

---

## 4. 动态授权设计

### 4.1 安全边界声明

- 公开开源客户端无法隐藏永久密钥；**任何能访问 `gh.bobvane.top` 的调用方都可调用 `/v1/auth/token` 取得合法短期令牌**。
- HMAC-SHA256 只证明令牌由服务端签发、未篡改、未过期、未越权，**不证明调用方是官方 App**。
- 目标是提高滥用成本、限制 IP/令牌/全局消耗、让白名单与暂停开关生效；不是身份认证、防盗版或设备授权体系；不采用永久客户端密钥、设备注册或复杂指纹。

### 4.2 令牌与分层防滥用

`token = base64url(JSON({v:1, iat, exp, scope, jti})) + "." + base64url(HMAC-SHA256(secret, payload))`
- `scope`：`update`、`repo:<owner>/<repo>`、`asset:<owner>/<repo>/<tag>/<asset>`；TTL 默认 5/15 分钟（上限 60 分钟）；`jti` 随机 16 字节。
- L1 授权接口限流；L2 范围 + 短 TTL；L3 下载 IP/令牌/并发/字节/全局预算；L4 熔断 + WAF；L5 Dashboard 监控（分钟级延迟与采样，无法保证先于 1027/D1 日限额触发）。
- **可信 IP**：仅 `CF-Connecting-IP`，绝不读 `X-Forwarded-For`/`X-Real-IP`。

---

## 5. 约束断言事务状态机（§5.0–5.9）

### 5.0 三类结果契约与业务不变量

| 结果 | 定义 | 必须成立的性质 |
|---|---|---|
| **R1 全成功** | 全部业务语句生效且 `tx_guard` 断言成立 | 事务提交，所有 §5.9 不变量成立 |
| **R2 某语句 0 行** | 任一业务条件不满足导致 UPDATE/INSERT 影响 0 行 | `tx_guard` 断言失败 → CHECK 约束错误 → **整批回滚，零部分写入** |
| **R3 SQL/进程异常** | 语句抛错、7429、进程崩溃 | SQLite 事务回滚，零部分写入 |

**`tx_guard` 机制**：`tx_guard` 表带 `CHECK (v = 0)` 且正常为空。每个多语句事务生成唯一随机 `txn_claim_id`，第 1 条业务语句成功时写入 `budget_state.last_claim_id`；末尾追加 `INSERT INTO tx_guard (v) SELECT 1 WHERE NOT ( <success_predicate> );`。任一语句 0 行 → 触发 CHECK 错误 → 整批回滚；断言成功插入 0 行、计 0 写行。**用唯一 claim 标记与本租约自身列做断言，不用全局绝对字节值。**

**关键界定**：`tx_guard` 保证**事务完整性**，不自动保证**业务状态正确性**；每个事务的 R1 必须与 §5.9 不变量一起验证。预算算术使用严格 `>=`，**禁止 `MAX(0,...)`**。所有业务条件统一从 `settings` 标量子查询读取。

### 5.1 活跃租约、逐 chunk 双闸门与心跳续期

- **无固定总时长**，租约靠心跳续期：每 `heartbeat_interval_ms = 15s` 或每 `heartbeat_window_byte_cap = 256 KiB` 触发心跳事务；`heartbeat_at < now - lease_heartbeat_ttl_ms (60s)` 才算僵尸。
- **逐 chunk 双闸门（同时成立）**：
  1. **窗口增量闸门**：`lease_active == true` 且 `bytes_since_heartbeat + chunk.length <= heartbeat_window_byte_cap`；
  2. **租约总量闸门**：`bytes_since_heartbeat + chunk.length <= lease.reserved_bytes_at_last_confirmed_heartbeat`。
  - 超过任一闸门则暂停上游 pull 等下一次确认心跳；单 chunk 超过窗口只写出前 256 KiB 再等待心跳。第二项闸门保证实际输出永不超预占。

### 5.2 预算状态转换（全部带 `tx_guard`）

> **两张日账本严格分离**：
> - `budget_state[?lease_day]`：B1 请求数、B3 下载次数/字节/并发，**按预占日归属**，租约生命周期内始终操作这一行；
> - `d1_write_ledger[?write_day]`：B2 D1 写行预扣，**按事务实际执行的 UTC 日归属**（`?write_day` 为当前 UTC 日），与 Cloudflare D1 自然日额度口径一致。
>
> **UTC 午夜边界契约**：`?lease_day` **在 T-ENTRY 入口时一次性确定为请求入口的 `?today`**，并通过请求上下文固定传递给 T-ACQUIRE 及该请求后续所有事务；请求中途跨越 UTC 午夜也不得重算 `?lease_day`，因而 T-ACQUIRE 要更新的 `budget_state[?lease_day]` 行必然已由 T-ENTRY 幂等创建（W=14 不变，无需额外初始化 SQL）。`?write_day` 则按**每个事务实际执行的 UTC 日**独立计算，每个写事务各自执行 `INSERT INTO d1_write_ledger (day) VALUES (?write_day) ON CONFLICT(day) DO NOTHING`，其创建成本已含在该事务 W 中。
>
> **统一 B2 写法**：每个写事务生成唯一 `?claim_id`，在同一 `db.batch` 中先执行 `INSERT INTO d1_write_ledger (day) VALUES (?write_day) ON CONFLICT(day) DO NOTHING` + `UPDATE d1_write_ledger SET rows_estimated = rows_estimated + ?W, last_claim_id = ?claim_id WHERE day=?write_day AND rows_estimated + ?W (+ 终态余量) <= d1_daily_write_budget`。其中 `?W` 已含这两条账本语句自身的写行（最坏 2+1=3）。**非终态事务加 `SETTLE_W_MAX × (活跃租约数 + 本次新建租约数)` 的终态余量（`SETTLE_W_MAX = 7`，取 T-FINAL 最坏 7 行，T-ZOMBIE 6 行 ≤ 7）；终态事务用当日完整预算**（证明见 §5.5）。

**统一执行顺序契约（全请求唯一口径，先于 T-ENTRY 的是边缘与内存检查）**：
`1. WAF 边缘限速（0 D1）` → `2. Tier B isolate 内存 LRU（0 D1）` → `3. T-ENTRY（第一个 D1 写事务，B2+B1 原子提交）` → `4. 路径业务（只读检查 / 上游预检 / T-ACQUIRE / 管理员认证与业务事务）`。
`/admin/login` 同样遵守此顺序：WAF → Tier B → T-ENTRY → Origin/CSRF → 只读锁定检查 → T-ADMIN-LOGIN（§5.2 后文）。因此 Tier B 与 WAF **先于** T-ENTRY 保护其 D1 写入成本；T-ENTRY 是「第一个 D1 事务」，不是「请求最先执行的检查」。

**T-ENTRY 写前预筛（0 次 D1 写入，最小化失败写批次；仅使用单调数据，避免误拒绝）**：
在进入 T-ENTRY 写事务之前，先执行不产生任何 D1 写入的快速检查：
1. WAF 速率规则与 Tier B isolate 内存 LRU（10s/60s 突发；含 `/admin/login` 的独立 IP 限流，见 §5.6）→ 超阈直接 429；
2. **仅单调计数的只读缓存估计**（TTL ≤2s，仅用于提前拒绝、不作准入依据）：`requests >= worker_daily_request_cap` 或 `d1_write_ledger[?write_day].rows_estimated + W > d1_daily_write_budget`（用 `>` 与原子准入 `<=` 对齐，恰好等于上限时不提前拒绝；不含非单调项 `7×active_leases`）。因 `requests` 与 `rows_estimated` 均单调不减，缓存值 ≤ 真实值，故预筛绝不会误拒绝本可提交的合法请求。
3. **非单调数据不参与缓存提前拒绝**：`circuit_open`、`downloads_paused`、`active_leases` 与配置新值可能反向变化（熔断关闭、租约终态释放、管理员上调预算），故绝不用 TTL 缓存旧值拒绝；其**实时权威值**见第 4 步只读检查，其余原子条件仍在 T-ENTRY 内判定。
4. **写前只读权威检查（1 次只读 D1 查询，0 写行）**：在决定发起 T-ENTRY 写 batch 之前，执行只读 `SELECT circuit_open, downloads_paused, worker_daily_request_cap FROM settings WHERE id=1` 与 `SELECT requests FROM budget_state WHERE day=?today`、`SELECT rows_estimated FROM d1_write_ledger WHERE day=?write_day`；若 `circuit_open=1`、`downloads_paused=1`（下载路径）、`requests >= cap` 或 `rows_estimated + W > budget` 则**直接拒绝，根本不发起写 batch**。该检查读取实时权威值（非 TTL 缓存），把 `circuit_open`、B1 达上限、B2 耗尽等常见拒绝从「先写后回滚」变成「零写调用」；与原子 T-ENTRY 条件之间仍可能存在并发竞态，失败写批次仅剩此窄窗口。
预筛只减少进入 T-ENTRY 的请求量，**不替代 T-ENTRY 的原子条件**；仅当预筛通过后，才执行下面的写事务。

**T-ENTRY（准入请求闸：入口总请求计数，每个非 `/healthz` 入站请求最先执行，早于所有上游预检、管理员认证、业务授权、缓存查询、前置 416 或 304；仅完整提交才计入 B1 `requests`；W=6/14/10/6）**：
```
claim_id = randomHex(16)
-- 1) B2 实际写入日账本（含账本表自身 3 行 + budget_state 初始化 2 行 + UPDATE 1 行 + 路径配额）
INSERT INTO d1_write_ledger (day) VALUES (?write_day) ON CONFLICT(day) DO NOTHING
UPDATE d1_write_ledger
SET rows_estimated = rows_estimated + ?W, last_claim_id = ?claim_id
WHERE day = ?write_day
  AND rows_estimated + ?W + 7 * (SELECT COUNT(*) FROM download_leases WHERE state='active')
      <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)

-- 2) B3 预占日预算行初始化 + B1 条件 UPDATE
INSERT INTO budget_state (day) VALUES (?today) ON CONFLICT(day) DO NOTHING
UPDATE budget_state
SET requests = requests + 1, last_claim_id = ?claim_id
WHERE day = ?today
  AND requests < (SELECT worker_daily_request_cap FROM settings WHERE id=1)
  AND (SELECT circuit_open FROM settings WHERE id=1) = 0

-- 3) 路径配额写入：仅条件分支执行，普通公开读 / GET 下载入口 / 所有 /admin/* 入口为 0 行
--    用户 HEAD：ip_quota(head key) + ip_day + ip_hour + token_quota 四条 UPSERT（过期重置 count=1）
--    授权申请：ip_day + ip_hour 两条 UPSERT（条件含 auth_ip_hour_cap/auth_ip_day_cap）
-- 4) 断言
INSERT INTO tx_guard (v) SELECT 1 WHERE NOT (
  EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=?write_day AND last_claim_id=?claim_id)
  AND EXISTS (SELECT 1 FROM budget_state WHERE day=?today AND last_claim_id=?claim_id)
  AND <路径配额写入断言：对应分支的配额行 last_claim_id=?claim_id；无配额分支为空真>
)
```
**逐路径 W 对账（每条 SQL 与写行逐项对应）**：

| 入口 | 账本 INSERT+UPDATE | budget_state INSERT+UPDATE | 路径配额 UPSERT | 最坏实际 | `?W` |
|---|---|---|---|---|---|
| 公开读 / GET 下载入口 / 所有 `/admin/*` | 2+1=3 | 2+1=3 | **0 行** | 6 | **6** |
| 用户 HEAD | 3 | 3 | 4 × 2 = 8 | 14 | **14** |
| 授权申请 `/v1/auth/token` | 3 | 3 | 2 × 2 = 4 | 10 | **10** |

因此 W=6 的路径**确实不执行任何配额 UPSERT**；只有用户 HEAD 与授权申请执行条件分支并分别使用 W=14 / W=10。
**命名澄清**：全文「head_ip_quota」**不是独立表**，而是 `ip_quota` 中 `<hour>|head|<ip>` 的 key 类型；Schema 仅一张 `ip_quota` 表。用户 HEAD 四条 UPSERT 均带 `expires_at <= ?now THEN 1 ELSE count + 1` 与 `last_claim_id = ?claim_id`。

**T-ACQUIRE（仅 GET 下载 / Git 会话预占；W=14，无终态预付；B1 已在 T-ENTRY 计入）**：
```
claim_id = randomHex(16)
-- 1) B2 实际写入日账本（3 + budget_state[lease_day] 1 + lease INSERT 4 + 三条配额 6 = 14）
INSERT INTO d1_write_ledger (day) VALUES (?write_day) ON CONFLICT(day) DO NOTHING
UPDATE d1_write_ledger
SET rows_estimated = rows_estimated + 14, last_claim_id = ?claim_id
WHERE day = ?write_day
  AND rows_estimated + 14 + 7 * ((SELECT COUNT(*) FROM download_leases WHERE state='active') + 1)
      <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)

-- 2) B3 预占日权威条件（不再 requests+1、不再持有 B2 字段）
UPDATE budget_state
SET downloads = downloads + 1, downloads_active = downloads_active + 1,
    bytes_reserved = bytes_reserved + ?reserve_bytes, last_claim_id = ?claim_id
WHERE day = ?lease_day
  AND downloads < (SELECT daily_download_cap FROM settings WHERE id=1)
  AND downloads_active < (SELECT max_concurrent_downloads FROM settings WHERE id=1)
  AND bytes_reserved + bytes_out + ?reserve_bytes <= (SELECT daily_byte_cap FROM settings WHERE id=1)
  AND (SELECT downloads_paused FROM settings WHERE id=1) = 0
  AND (SELECT circuit_open FROM settings WHERE id=1) = 0
  AND COALESCE((SELECT count FROM ip_quota WHERE key=?ip_day AND expires_at>?now),0) < (SELECT per_ip_day_cap FROM settings WHERE id=1)
  AND COALESCE((SELECT count FROM ip_quota WHERE key=?ip_hour AND expires_at>?now),0) < (SELECT per_ip_hour_cap FROM settings WHERE id=1)
  AND COALESCE((SELECT count FROM token_quota WHERE jti=?jti AND expires_at>?now),0) < (SELECT per_token_day_cap FROM settings WHERE id=1)

-- 3) 租约创建（day=?lease_day，claim_id 守卫）
-- 4/5/6) IP 日 / IP 小时 / 令牌三条 UPSERT（过期重置 count=1；claim_id 守卫，同前）
-- 7) 断言：d1_write_ledger、租约、三条配额行均带 ?claim_id
INSERT INTO tx_guard (v) SELECT 1 WHERE NOT (
  EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=?write_day AND last_claim_id=?claim_id)
  AND EXISTS (SELECT 1 FROM budget_state WHERE day=?lease_day AND last_claim_id=?claim_id)
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND last_claim_id=?claim_id AND state='active')
  AND COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?ip_day),'') = ?claim_id
  AND COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?ip_hour),'') = ?claim_id
  AND COALESCE((SELECT last_claim_id FROM token_quota WHERE jti=?jti),'') = ?claim_id
)
```

**T-HEARTBEAT（零增量 CAS + 心跳幂等 + 增量结算 + T-TOPUP + 熔断；W=6）**：
- 携带 `?base_accounted_bytes`、`?base_reserved_bytes`、`?base_total_accounted_bytes`、`?pre_bytes_out`、`?base_lease_version` 与 `?delta`（可为 0）；CAS 与心跳幂等条件同前。
- `?lease_day` = 租约预占日（B3），`?write_day` = 当前 UTC 日（B2）；两者可不同，但在**同一事务**中各自原子更新。

```
-- 1) B2 实际写入日账本（3 + budget_state[lease_day] 1 + lease 2 = 6；含 circuit_open 熔断）
INSERT INTO d1_write_ledger (day) VALUES (?write_day) ON CONFLICT(day) DO NOTHING
UPDATE d1_write_ledger
SET rows_estimated = rows_estimated + 6, last_claim_id = ?txn_claim_id
WHERE day = ?write_day
  AND rows_estimated + 6 + 7 * (SELECT COUNT(*) FROM download_leases WHERE state='active')
      <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)
  AND (SELECT circuit_open FROM settings WHERE id=1) = 0   -- 熔断停流；不含 downloads_paused
  AND EXISTS (SELECT 1 FROM download_leases WHERE <P_lease>)

-- 2) B3 预占日字节转移（严格 >=；bytes_reserved + bytes_out + topup <= daily_byte_cap）
UPDATE budget_state
SET bytes_reserved = bytes_reserved - ?delta + ?topup,
    bytes_out = bytes_out + ?delta, last_claim_id = ?txn_claim_id
WHERE day = ?lease_day AND bytes_reserved >= ?delta
  AND bytes_reserved + bytes_out + ?topup <= (SELECT daily_byte_cap FROM settings WHERE id=1)
  AND EXISTS (SELECT 1 FROM download_leases WHERE <P_lease>)

-- 3) 租约推进（<P_lease> + lease_version + last_claim_id）
-- <P_lease> 含：state='active'、reserved_bytes >= ?delta、heartbeat_at >= ?zombie_cutoff、
--   last_claim_id != ?txn_claim_id、accounted_bytes/reserved_bytes/total_accounted_bytes 三字段旧值 CAS、
--   lease_version=?base_lease_version、未知长度硬上限与单次 topup 上限（content_length IS NULL 时）

-- 4) 断言：B2 账本、B3 预算与租约关键字段均达预期
INSERT INTO tx_guard (v) SELECT 1 WHERE NOT (
  EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=?write_day AND last_claim_id=?txn_claim_id
          AND rows_estimated >= ?pre_rows_estimated + 6)
  AND EXISTS (SELECT 1 FROM budget_state WHERE day=?lease_day AND last_claim_id=?txn_claim_id
              AND bytes_out >= ?pre_bytes_out + ?delta)
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active'
              AND last_claim_id=?txn_claim_id AND lease_version=?base_lease_version + 1
              AND accounted_bytes=?base_accounted_bytes + ?delta
              AND reserved_bytes=?base_reserved_bytes - ?delta + ?topup
              AND total_accounted_bytes=?base_total_accounted_bytes + ?delta)
)
```
512 MiB 硬上限仅 `content_length IS NULL` 生效；T-TOPUP 公式不含 `+delta`；并发重复心跳（含 `delta=0`）仅一笔提交。

**T-FINAL（正常 / 断连 / 闸门停流 / 后置 416 或 304；终态事务 W=7，使用当日完整预算）**：
```
-- 1) B2 实际写入日账本（3 + budget_state[lease_day] 1 + lease UPDATE 两索引列 3 = 7）
INSERT INTO d1_write_ledger (day) VALUES (?write_day) ON CONFLICT(day) DO NOTHING
UPDATE d1_write_ledger
SET rows_estimated = rows_estimated + 7, last_claim_id = ?txn_claim_id
WHERE day = ?write_day
  AND rows_estimated + 7 <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)
  AND (SELECT circuit_open FROM settings WHERE id=1) = 0   -- 熔断时由 T-ZOMBIE 兜底释放

-- 2) B3 预占日字节结算
UPDATE budget_state
SET bytes_reserved = bytes_reserved - ?reserved_remaining, bytes_out = bytes_out + ?final_delta,
    downloads_active = downloads_active - 1, last_claim_id = ?txn_claim_id
WHERE day = ?lease_day
  AND ?final_delta <= ?reserved_remaining
  AND bytes_reserved >= ?reserved_remaining AND downloads_active >= 1
  AND bytes_out + ?final_delta <= (SELECT daily_byte_cap FROM settings WHERE id=1)
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active'
              AND reserved_bytes = ?reserved_remaining)

-- 3) 租约终结 + 断言（d1_write_ledger / budget_state / download_leases 三处 last_claim_id）
```

**T-ZOMBIE（崩溃尾量最坏计提 + 完整释放 R；终态事务 W=6）**：
```
-- 1) B2 实际写入日账本（3 + budget_state[lease_day] 1 + lease UPDATE state 一索引列 2 = 6）
INSERT INTO d1_write_ledger (day) VALUES (?write_day) ON CONFLICT(day) DO NOTHING
UPDATE d1_write_ledger SET rows_estimated = rows_estimated + 6, last_claim_id = ?txn_claim_id
WHERE day = ?write_day AND rows_estimated + 6 <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)

-- 2) B3 预占日结算：完整释放 R，计提 billed = MIN(R, heartbeat_window_byte_cap)
UPDATE budget_state
SET bytes_reserved = bytes_reserved - ?reserved_bytes, bytes_out = bytes_out + ?billed,
    downloads_active = downloads_active - 1, last_claim_id = ?txn_claim_id
WHERE day = ?lease_day
  AND bytes_reserved >= ?reserved_bytes AND downloads_active >= 1
  AND bytes_out + ?billed <= (SELECT daily_byte_cap FROM settings WHERE id=1)
  AND ?billed = MIN(?reserved_bytes, (SELECT heartbeat_window_byte_cap FROM settings WHERE id=1))
  AND ?billed <= ?reserved_bytes
  AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active'
              AND heartbeat_at < ?zombie_cutoff AND reserved_bytes = ?reserved_bytes)
-- 3) 租约标记 expired + 断言（同上三处 last_claim_id）
```

**T-UPGRADE（Range 预期 206 但上游忽略 Range 返回 200，0 响应体字节前完成；W=6）**：
```
-- 1) B2 实际写入日账本（3 + budget_state[lease_day] 1 + lease 2 = 6）
--    守卫：rows_estimated + 6 + SETTLE_W_MAX(7)×active_leases <= d1_daily_write_budget、circuit_open=0、EXISTS(active lease 旧预占与 content_length)
-- 2) B3 预占日扩容：bytes_reserved += grow
-- 3) 租约扩容 + 断言（三表 last_claim_id）；R2 → 取消上游流，不输出响应体
```

**T-B2-RESERVE（Tier C / 清理实际写入日预扣，与后续写同事务）**：
```
1) INSERT INTO d1_write_ledger (day) VALUES (?write_day) ON CONFLICT(day) DO NOTHING
2) UPDATE d1_write_ledger SET rows_estimated = rows_estimated + ?W_plan, last_claim_id = ?claim_id
   WHERE day=?write_day AND rows_estimated + ?W_plan + 7*(SELECT COUNT(*) FROM download_leases WHERE state='active')
         <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)
3) 后续 Tier C / 清理语句 + tx_guard 断言 d1_write_ledger.last_claim_id=?claim_id
```
批次上限与 W_plan 推导见 §5.5；不退款（只高估不低估）。

**管理员独立事务（全部在 T-ENTRY 提交之后的认证后阶段执行，每个事务各自预扣 B2；`/admin/login` 为唯一未认证例外，见下）**：
统一模式：生成唯一 `?claim_id` → `INSERT INTO d1_write_ledger (day) VALUES (?write_day) ON CONFLICT(day) DO NOTHING` + `UPDATE d1_write_ledger SET rows_estimated = rows_estimated + ?W, last_claim_id = ?claim_id WHERE day=?write_day AND rows_estimated + ?W + 7 * (SELECT COUNT(*) FROM download_leases WHERE state='active') <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)` → 业务语句（以 `?claim_id` 守卫或同事务）→ `tx_guard` 断言账本与业务行均带 `?claim_id`。

| 事务 | 业务写入（最坏） | W（含账本 3） |
|---|---|---|
| `T-ADMIN-LOGIN`（登录失败计数/锁定/成功清零） | `admin` UPDATE 1 | **4** |
| `T-ADMIN-PASSWORD`（改密、`password_epoch+1`） | `admin` UPDATE 1 | **4** |
| `T-ADMIN-SETTINGS`（配置更新，含 §5.5 下调守卫） | `settings` UPDATE 1 | **4** |
| `T-ADMIN-REPO`（仓库新增/切换/删除，单事务 1 条） | `repos` INSERT/DELETE 2 或 UPDATE 1 | **5** |
| `T-ADMIN-RELEASE`（清单保存，单事务 1 条） | `release_manifest` INSERT/DELETE 2 或 UPDATE 1 | **5** |
| `T-ADMIN-MAINTENANCE`（暂停/恢复下载） | `settings` UPDATE 1 | **4** |
| 清理任务（手动/机会式） | 见 T-B2-RESERVE，≤403 | **≤403** |

**事务边界保证与 `/admin/login` 唯一例外**：
- 除 `/admin/login` 外，所有 `/admin/*` 请求在 T-ENTRY（W=6）提交后必须通过 `__Host-` Session + CSRF 校验，才进入对应管理员独立事务；未通过认证即 401/403 返回，**零业务表写入**；`POST /admin/releases/import` 只调用 `api.github.com` 返回候选，不写 D1。
- **`POST /admin/login` 的执行阶段（唯一允许在未认证状态下触发管理员业务写入的路径）**：
  1. WAF + Tier B `/admin/login` IP 级限流（§5.6，先于 T-ENTRY，保护其 D1 写入成本）；
  2. T-ENTRY（W=6）提交；
  3. `Origin`/`Sec-Fetch-Site` 与登录表单 CSRF double-submit 校验（令牌由 `GET /admin/login` 下发，此时无需 Session）；
  4. **只读** `SELECT password_hash, password_epoch, login_failed_count, login_locked_until FROM admin WHERE id=1`；若 `login_locked_until > now` → 直接 429 `AUTH_RATE_LIMITED`，**不执行 `T-ADMIN-LOGIN`、零业务写行**（但仍已产生 T-ENTRY W=6 的入口写入，由前置 WAF/Tier B 限速抑制）；
  5. WebCrypto PBKDF2 校验密码（失败/成功均进入 `T-ADMIN-LOGIN` W=4）：**事务 WHERE 同时校验 `password_hash = ?expected_hash AND password_epoch = ?expected_epoch`**（并发改密 CAS），失败计数/锁定或成功清零均只作用于预读的同一密码版本；成功路径以原子校验通过的 `password_epoch` 签发 Session，因此旧密码在改密提交后不可能再获得有效新 Session；
  6. 只有 `T-ADMIN-LOGIN` 提交后才建立 Session；后续 `/admin/*` 请求均走认证后阶段。
因此「未认证请求不得进入管理独立事务」的准确表述为：**除 `/admin/login` 的 `T-ADMIN-LOGIN` 外，未认证请求不得进入任何管理员独立事务**。

### 5.3 缓存命中、HEAD 预检、416 与 304 统一口径

- 必然越界 Range → **T-ACQUIRE 前直接 416**（不计下载，缓存与上游一致）；
- 条件请求命中 304 → **优先 T-ACQUIRE 前判定**（缓存完整 200 或 HEAD 校验器），直接 304，不计下载；
- 后置 304/416（资源变化）→ T-FINAL（`final_delta=0`）释放并计一次下载请求；
- 流程：**T-ENTRY（B1 入站计数，最前执行，早于一切上游/缓存/前置判定）** → 安全前置 → 缓存优先取 `full_length`（跳过 HEAD）或受限内部 HEAD 预检 → `normalizeRange`/304 前置 → T-ACQUIRE → 缓存 `cache.match()` 切片或 GET 流式。

### 5.4 UTC 日归属：B3 按预占日、B2 按实际写入日

| 预算 | 日归属 | 表 | 理由 |
|---|---|---|---|
| **B1 请求 / B3 下载次数与字节 / 并发** | **预占日（下载开始 UTC 日）** | `budget_state[?lease_day]` | 字节预算为「按 UTC 日新增预占」口径；一次下载全程只操作开始日这一行，跨日下载全部计入开始日，无跨日多事务工作流；仪表盘与 `docs/CONFIGURATION.md` 标注「按预占日统计」 |
| **B2 D1 写行** | **实际 UTC 写入日** | `d1_write_ledger[?write_day]` | Cloudflare D1 每日写行额度按**实际写入发生的自然日**消耗；跨日心跳、终态结算的业务写行必须计入当日账本，才能证明任意自然日实际写行不超过内部预算 |

两个日账本在**同一个 `db.batch()` 事务**中分别原子更新，互不干扰：`?lease_day` 在 T-ENTRY 入口固定为请求入口 UTC 日并贯穿整请求（§5.2 午夜边界契约），`?write_day` 为每个事务实际执行的 UTC 日。清理：`budget_state` 只删 `day < today - 90 AND downloads_active = 0 AND NOT EXISTS (active lease for that day)`；`d1_write_ledger` 保留 90 天。

### 5.5 B2 写行成本账本（按实际写入日 + D1 官方含索引口径逐项推导）

**官方依据**：Cloudflare D1 Pricing §6「Indexes will add an additional written row when writes include the indexed column」；Use Indexes「`INTEGER PRIMARY KEY` / ROWID 不需要额外索引」；API 文档「`rows_written`: Number of rows written during the SQL query execution, including indices」。来源：
- https://developers.cloudflare.com/d1/platform/pricing/
- https://developers.cloudflare.com/d1/best-practices/use-indexes/
- https://developers.cloudflare.com/api/d1/methods/query/

**索引清单（由 §2.1 Schema 逐表推导）**：

| 表 | 主键索引 | 其他索引 | INSERT | UPDATE（仅非索引列） | UPDATE（1 索引列） | UPDATE（2 索引列） | DELETE |
|---|---|---|---|---|---|---|---|
| `admin` | 0（INTEGER PK） | 0 | 1 | 1 | — | — | 1 |
| `settings` | 0 | 0 | 1 | 1 | — | — | 1 |
| `repos` | 0 | 1（`UNIQUE(owner,repo)`） | 2 | 1 | — | — | 2 |
| `release_manifest` | 0 | 1（`UNIQUE(owner,repo,channel)`） | 2 | 1 | — | — | 2 |
| `budget_state` | 1（`day TEXT PK`） | 0 | 2 | 1 | — | — | 2 |
| `d1_write_ledger` | 1（`day TEXT PK`） | 0 | 2 | 1 | — | — | 2 |
| `tx_guard` | 0 | 0 | 0（成功时插入 0 行） | — | — | — | — |
| `ip_quota` | 1（`key TEXT PK`） | 0 | 2 | 1 | — | — | 2 |
| `token_quota` | 1（`jti TEXT PK`） | 0 | 2 | 1 | — | — | 2 |
| `download_leases` | 1（`lease_id TEXT PK`） | 2（`heartbeat_at`、`state`） | **4** | 1 | **2** | **3** | **4** |
| `repo_daily_stats` | 1（复合 TEXT PK） | 0 | 2 | 1 | — | — | 2 |
| `access_logs` | 0（INTEGER PK） | 1（`ts`） | 2 | 1 | — | — | 2 |

UPSERT 最坏路径 = INSERT 新行（≥ UPDATE 旧行）。`lease_version`、`last_claim_id` 等非索引列不产生额外写行。

**核心模型（每个事务按实际写入日预扣完整 W，含账本自身）**：
- 每个事务的 `?W` = `d1_write_ledger` INSERT（最坏 2）+ `d1_write_ledger` UPDATE（1）+ 本事务所有业务写行；
- `d1_write_ledger[?write_day].rows_estimated` 单调累计且 `每行 Δ ≥ 该事务实际 meta.rows_written`；
- **终态最坏单租约写行 `SETTLE_W_MAX = 7`**：由 §5.5 账本表 T-FINAL 7 行（账本 3 + budget_state 1 + lease 两索引列 3）决定；T-ZOMBIE 6 行 ≤ 7；
- **非终态事务守卫**：`rows_estimated + ?W + SETTLE_W_MAX × (active_leases + Δnew_leases) <= d1_daily_write_budget`，其中 `active_leases = COUNT(download_leases WHERE state='active')`、`Δnew_leases = 1` 仅用于 T-ACQUIRE（本事务随后创建 1 条 active 租约），其余非终态事务为 0；
- **终态事务守卫**（T-FINAL/T-ZOMBIE）：`rows_estimated + ?W <= d1_daily_write_budget`，可用当日完整预算。

**自然日 B2 守恒证明（I4）**：设任意 UTC 日 D、任意时刻，活跃租约数为 `N`：
1. 每笔非终态事务提交后，`rows_estimated_nonterminal(D) + 7 × (提交后活跃租约数) <= budget`；T-ACQUIRE 因含 `+1`，其提交后的新租约已计入该式；
2. 所有 `N` 个活跃租约若**全部**在 D 日执行终态，每个最坏 7 行，最多再写入 `7 × N <= budget − rows_estimated_nonterminal(D)`；
3. 故 D 日 `rows_estimated(D) <= budget`，且实际写行 `A(D) <= rows_estimated(D) <= budget`。反例核对：若 `N = 3`、`budget = 50,000`，非终态账本最多到 `50,000 − 7×3 = 49,979`，随后 3 个 T-FINAL 写入 `3×7 = 21`，总计恰为 `50,000`，不越界。
即使跨日活跃租约在次日集中终态，其写行计入**次日** `d1_write_ledger`，并已被次日非终态事务预留的 `7×活跃租约数` 余量覆盖，**不会突破次日的内部 B2 预算**；也不需要按预占日预付终态成本。

**跨日初始条件证明（次日第一笔事务就是终态时）**：设新 UTC 日 D 开始瞬间 `d1_write_ledger[D].rows_estimated = 0`，仍有 `N` 个跨日活跃租约。需证明 `7 × N <= budget`：
1. 每个活跃租约创建时，T-ACQUIRE 守卫以**当时生效的 budget** 校验 `rows_estimated + 14 + 7 × (active + 1) <= budget`，故创建那一刻 `7 × (active+1) <= budget`；
2. 此后 `active` 只会因终态减少（或保持），不会无 T-ACQUIRE 而增加；管理员配置下调则通过 `T-ADMIN-SETTINGS` 守卫 `当前日账本 + 4 + 7×active <= new_budget` 保证 `7×active <= new_budget`；
3. 因此在 D 日尚未发生任何非终态事务时，`7 × N <= budget` 成立，连续的 T-FINAL/T-ZOMBIE 每笔最多 `+7` 且同时 `N−1`，累计 `rows_estimated(D) <= 7×N <= budget`。
§10 设专项测试：28 日建立多个跨日活跃租约，29 日**不先发生任何非终态事务**，直接连续执行所有终态，断言全部成功且账本不越界。

| 事务 | 逐项写行（按实际写入日） | 最坏实际 | `d1_write_ledger[?write_day]` 预扣 |
|---|---|---|---|
| T-ENTRY 公开读 / GET 下载入口 / 所有 `/admin/*` 入口 | 账本 2+1 + budget_state INSERT 2 + UPDATE 1 | 6 | **+6** |
| T-ENTRY 用户 HEAD | 6 + ip_quota(head key) 2 + ip_day 2 + ip_hour 2 + token 2 | 14 | **+14** |
| T-ENTRY 授权申请 | 6 + ip_day 2 + ip_hour 2 | 10 | **+10** |
| `T-ADMIN-LOGIN`（**唯一未认证登录例外**） | 账本 3 + `admin` UPDATE 1 | 4 | **+4** |
| `T-ADMIN-PASSWORD` / `T-ADMIN-SETTINGS` / `T-ADMIN-MAINTENANCE`（认证后独立事务） | 账本 3 + `admin` 或 `settings` UPDATE 1 | 4 | **+4** |
| `T-ADMIN-REPO` / `T-ADMIN-RELEASE`（认证后独立事务，单事务 1 条） | 账本 3 + `repos` 或 `release_manifest` INSERT/DELETE 2 或 UPDATE 1 | 5 | **+5** |
| T-ACQUIRE（仅下载预占） | 账本 3 + budget_state[lease_day] UPDATE 1 + lease INSERT 4 + 三条配额 6 | 14 | **+14** |
| T-HEARTBEAT（含 T-TOPUP） | 账本 3 + budget_state[lease_day] UPDATE 1 + lease UPDATE(`heartbeat_at`) 2 | 6 | **+6** |
| T-UPGRADE | 账本 3 + budget_state[lease_day] UPDATE 1 + lease UPDATE(`heartbeat_at`) 2 | 6 | **+6** |
| T-FINAL（终态） | 账本 3 + budget_state[lease_day] UPDATE 1 + lease UPDATE(`heartbeat_at`+`state`) 3 | 7 | **+7**（终态守卫） |
| T-ZOMBIE（终态） | 账本 3 + budget_state[lease_day] UPDATE 1 + lease UPDATE(`state`) 2 | 6 | **+6**（终态守卫） |
| Tier C 聚合刷新 | 账本 3 + ≤1 `repo_daily_stats` UPSERT 2 + ≤2 `access_logs` INSERT 4 | 9 | **+9 / 批** |
| 清理任务 | 账本 3 + ≤100 删除行 × 最坏每行 4 | ≤403 | **+min(403, 3+4×删除行数)** |
| 管理员配置更新（T-ENTRY 之后独立事务） | 账本 3 + settings UPDATE 1 | 4 | **+4** |

**事务归属边界**：T-ENTRY 的 W 只覆盖 T-ENTRY 自身写入；**其后每个独立事务都在自己的事务内按上表向 `d1_write_ledger[?write_day]` 独立预扣完整 W**，不得跨事务复用。

**每次 GET 下载完整账本（假设心跳与终态均发生在同一写入日）**：T-ENTRY `+6` + T-ACQUIRE `+14` + 每次心跳 `+6` + T-FINAL `+7`；跨日时心跳与终态写行自动计入各自实际写入日的账本。

**T-ENTRY 保守预扣的吞吐口径（有意接受）**：公开读/GET 入口统一按 `W=6` 预扣（含当日 `d1_write_ledger` 与 `budget_state` 首次创建的最坏余量），不退款；默认 `d1_daily_write_budget = 50,000` 下纯公开读有效上限约 `50,000 / 6 ≈ 8,333` 次/天，**B1 20,000 是上限而非承诺吞吐**；管理员可调高内部预算或升级 Paid，但须留足余量、不得逼近平台 100,000 写行/天硬上限。

**管理端 Release 写入批次边界**：`POST /admin/releases/import` 只返回候选不写库；`POST /admin/releases` 在认证后由 `T-ADMIN-RELEASE` 独立事务单事务最多写 1 条 `release_manifest`，预扣 `W=5`；多条保存须拆成独立请求，各事务独立预扣 B2。

**T-B2-RESERVE 批次边界**：Tier C 单批 ≤1 仓库聚合 + 2 条日志；清理单批合计 ≤100 删除行；W_plan 由上表直接推导。

**理论下载吞吐与 B3 业务上限的关系（面板明示）**：`daily_download_cap = 5,000` 只是 B3 业务硬上限；按 B2 账本，一次不含心跳的完整 GET 至少 `T-ENTRY 6 + T-ACQUIRE 14 + T-FINAL 7 = 27` 行，默认 `d1_daily_write_budget = 50,000` 下**纯下载理论上限约 `50,000 / 27 ≈ 1,851` 次/天**，计入心跳、Tier C、清理与管理操作后实际更低。管理面板须分列显示「B3 下载次数上限」与「B2 估算可支持次数」，避免误判剩余服务能力。

**失败写批次的上限诚实边界**：写前只读权威检查（§5.2）已把 `circuit_open`、B1/B2 耗尽等常见拒绝变成「零写调用」，失败写批次仅剩检查与写事务之间的并发竞态窗口；WAF/Tier B 按 IP/机房近似限速，**并非全局失败事务数量硬上限**。若非生产 Cloudflare 环境实测证明失败 batch 计入平台 Rows written，须按实测系数进一步降低内部预算或收紧 Tier B/写前检查，并给出可执行的失败写入上界；在此之前**不宣称 B2 对平台日写行额度具有完整保护**。

**跨日活跃租约的动态配置下调守卫（`POST /admin/settings` 完整事务 + `tx_guard`）**：
```
claim_id = randomHex(16)
-- 1) settings 更新先执行：下调守卫显式计入本事务即将发生的账本 +4，避免校验读到旧账本
UPDATE settings
SET ..., updated_at = ?now, last_claim_id = ?claim_id
WHERE id = 1
  AND ?new_d1_daily_write_budget <= 60000   -- FREE_PLAN_D1_WRITE_HARD_CAP
  AND ?new_worker_daily_request_cap <= 80000
  AND COALESCE((SELECT bytes_out + bytes_reserved FROM budget_state WHERE day=?today),0) <= ?new_daily_byte_cap
  AND COALESCE((SELECT rows_estimated FROM d1_write_ledger WHERE day=?write_day),0)
      + 4                                          -- 本事务自身 B2 写行
      + 7 * (SELECT COUNT(*) FROM download_leases WHERE state='active')
      <= ?new_d1_daily_write_budget
  AND NOT EXISTS (
    SELECT 1 FROM budget_state b
    WHERE EXISTS (SELECT 1 FROM download_leases l WHERE l.day = b.day AND l.state = 'active')
      AND b.bytes_out + b.bytes_reserved > ?new_daily_byte_cap
  )
-- 2) B2 实际写入日账本自增（3 + settings UPDATE 1 = 4；此时 settings 已是新预算）
INSERT INTO d1_write_ledger (day) VALUES (?write_day) ON CONFLICT(day) DO NOTHING
UPDATE d1_write_ledger SET rows_estimated = rows_estimated + 4, last_claim_id = ?claim_id
WHERE day = ?write_day
  AND rows_estimated + 4 + 7 * (SELECT COUNT(*) FROM download_leases WHERE state='active')
      <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)
-- 3) 断言：d1_write_ledger 与 settings 均带 ?claim_id
INSERT INTO tx_guard (v) SELECT 1 WHERE NOT (
  EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=?write_day AND last_claim_id=?claim_id)
  AND EXISTS (SELECT 1 FROM settings WHERE id=1 AND last_claim_id=?claim_id AND updated_at=?now)
)
```
提交后恒有 `d1_write_ledger[?write_day].rows_estimated + 7 × active_leases <= new_d1_daily_write_budget`：第 1 步用**自增前**当日账本显式加 `+4` 校验，第 2 步自增同样 `+4`，两者一致、不重复也不遗漏。**只检查当前写入日、不检查全部历史 MAX**：历史日期的账本记录已结束的自然日消耗（保留 90 天仅用于审计），与新预算无关；未来日期账本从 0 开始，其活跃租约终态写行由「未来非终态事务预留 `7×active_leases`」保障（§5.5 证明）。反例核对 1：`当前日=1000, active=0, new_budget=20000`（历史某日 48,000）→ `1000 + 4 + 0 <= 20000`，允许下调；反例核对 2：`当前日=100, active=0, new_budget=102` → `100 + 4 + 0 > 102`，整批回滚，不出现提交后 `104 > 102`。下调 `max_concurrent_downloads` 只阻止新预占，不影响已授权租约的终态结算（终态写行计入实际写入日账本，由当日非终态事务预留的 `7×active_leases` 余量保障）。**并发顺序**：D1 单库串行写；并发心跳/终态先提交则增量化入对应 `d1_write_ledger` 与 `budget_state`，配置事务守卫读到后拒绝破坏性下调；配置先提交则新上限已保证覆盖当前写入日账本与终态余量（历史日不参与）。列入 §10 真实 `workerd` 并发测试。

**实测校准门禁（开发阶段、不部署生产）**：在真实 `workerd`/D1 上对每个事务分别测「UPSERT 插入新行」与「UPSERT 更新旧行」，断言 `meta.rows_written <= 本事务对 d1_write_ledger[?write_day] 的 Δ`；超出则上调 W 后方可发布。

**失败 batch 的平台计量诚实边界（不可假设零计费）**：Cloudflare 官方文档确认 `db.batch()` 任一语句失败会回滚整个事务，但未明确说明**回滚前已执行的写入是否计入平台日写行额度**。因此 §5.5 的 I4 只证明**已提交写行**的内部上界，不宣称「事务回滚 = 平台写行零消耗」。为此采取三层防护：
1. **写前预筛（§5.2）**：WAF/Tier B/单调计数只读检查在发起任何 D1 写事务之前挡住超频、B1 达上限与 B2 耗尽；`circuit_open`/`downloads_paused` 等非单调条件在 T-ENTRY 原子事务内实时判定，使失败写批次成为边界而非常态；
2. **50% 平台余量**：内部 `d1_daily_write_budget = 50,000` 仅为 D1 Free 100,000 写行/天的一半，剩余 50,000 行作为失败批次的平台计量缓冲；
3. **平台计量实测门禁（§10，双环境）**：本地 `workerd`/D1 验证事务回滚与 `meta.rows_written`；**独立的非生产 Cloudflare Worker/D1 测试环境（不部署生产）**验证 Dashboard/Analytics `Rows written` 在连续 N 次失败 batch 前后的差值。测试必须覆盖两类失败路径：① T-ENTRY 拒绝路径；② **`T-ADMIN-SETTINGS` 配置下调失败路径**（该事务先写 `settings` 后写 B2 账本，失败顺序与其余事务相反）。若存在平台计量，按实测系数调低内部预算或加强预筛，**不得把数据库回滚直接等同于平台零计量**；在该测试通过前，不宣称架构冻结。

**Free 计划预算上调硬上限（SQL 强制，非仅操作规范）**：`T-ADMIN-SETTINGS` 对上调也执行硬约束 `?new_d1_daily_write_budget <= 60000`（`FREE_PLAN_D1_WRITE_HARD_CAP = 60,000`，平台 100,000 的 60%，保留 40,000 行作为失败 batch 平台计量与突发缓冲）与 `?new_worker_daily_request_cap <= 80000`（平台 100,000 的 80%）。升级 Paid 计划时须由所有者同步修改该常量并重新核验。

### 5.6 Tier A / B / C、公开入口、7429 与撤销延迟

| 级别 | 用途 | 存储 | 一致性 | 失败策略 |
|---|---|---|---|---|
| Tier A 实时原子 | §5.0–5.5 全部预算转换、配额 | D1 断言事务 | 全局原子 | Fail-closed |
| Tier B 短窗口快速拒绝 | **所有非 `/healthz` 入站路径**（含 `/v1/status`、`/v1/auth/token`、`/v1/update`、`/v1/download/*`、`/gh/*` 与全部 `/admin/*`；仅 `/healthz` 除外）；key=`CF-Connecting-IP`/`jti`；10s/60s 突发 | isolate 内存 LRU（TTL 60s） | 本地近似 | 429；内存满降级仅 Tier A |
| Tier C 延迟聚合 | 按仓库统计、缓存 HIT/MISS、访问日志（T-B2-RESERVE ≤9/批） | isolate 累加器 → ≤30s 落库 | 最终近似 | 丢弃统计，不影响已获准下载 |

- `/healthz` 0 D1、200 degraded，WAF 严格限速（10 请求/分钟/IP，且**豁免 T-ENTRY**）；`/v1/status`、`/v1/update` 60/分钟/IP 且 Tier B 前置；**全部 `/admin/*` 前置 WAF 30 请求/分钟/IP + Tier B 10 请求/分钟/IP、60 请求/小时/IP**（其中 `POST /admin/login` 更严：WAF 10/分钟/IP + Tier B 5/分钟/IP、20/小时/IP），均在 T-ENTRY 之前，确保未认证 `/admin/*` 与 `/v1/status` 请求无法绕过限流消耗共享 B2 预算；全站 WAF 60 请求/分钟/IP/机房（**按 IP/机房计数，不是全站共享上限，见 §2.2 B0 剩余风险**）；管理员账户锁定期间只读检查即 429，不触发 `T-ADMIN-LOGIN`（仅 T-ENTRY W=6）；
- `settings`/`repos` 缓存 10 秒（最大撤销延迟 10 秒）；D1 故障绝不使用缓存白名单放行；
- **7429 / 超时 / 连接中断重试契约**：7429 为 D1 overloaded，官方建议指数退避加抖动；**只读查询**可退避重试 ≤2 次；**写事务（T-ENTRY、T-ACQUIRE、T-HEARTBEAT、T-UPGRADE、T-B2-RESERVE、全部管理员管理事务）在 7429/超时/结果不确定时一律禁止同 `txn_claim_id` 重试**，直接返回 503/429 fail-closed，由调用方作为新请求发起（新 claim、新计数）。理由：Cloudflare 明确写操作可能在客户端超时或 5xx 后仍已提交，而 `last_claim_id` 只是单行「最后一次 claim」，会被后续并发事务覆盖，不能充当跨请求的持久幂等表；禁止写重试即可消除该覆盖窗口。**唯一例外是 T-FINAL 的调用方显式重读重试**：`download_leases.last_claim_id` + `lease_version` 是租约级持久化去重状态，只由该租约的终态/心跳事务写，不会被其他租约覆盖；调用方先读 `state`（`settled`→幂等成功、`expired`→409、`active`→用当前 `reserved_bytes` 与同一 claim 重算参数提交一次），仍失败则由 T-ZOMBIE 兜底。

### 5.7 故障矩阵

| 故障 | `/healthz` | `/v1/status` | `/v1/update` | 授权申请 | 新下载 / Git POST | 已开始流式下载 |
|---|---|---|---|---|---|---|
| D1 超时/过载 | 200 (degraded) | 503 或缓存状态标 degraded | 503 | 503 fail-closed | 503 fail-closed | 双闸门停流，尽力 T-FINAL |
| GitHub 上游异常/非法重定向 | 200 | 200 | 200（缓存清单） | 正常 | 502 安全失败 | 断开并 T-FINAL 原子结算 |
| 内部熔断 `circuit_open` | 200 | 200 | 200（清单可读） | 429/503 | 拒绝新下载 | **T-HEARTBEAT 检查 circuit_open → R2 → 双闸门停流；T-FINAL 同样要求 `circuit_open=0`，故熔断期立即结算被禁止，已停止的下载保留预占与并发名额，由 T-ZOMBIE 在 `lease_heartbeat_ttl_ms`（60s）后以 `MIN(R,W)` 计提并完整释放 R（延迟释放，fail-closed 取舍）** |
| 管理员暂停 `downloads_paused` | 200 | 正常 | 正常 | 正常 | 503 `DOWNLOADS_PAUSED` | 已预占下载继续（心跳不检查此开关） |

### 5.8 数据生命周期与清理

机会式触发（每 100 请求或管理面板手动，≤3 条 DELETE、合计 ≤100 删除行，`ctx.waitUntil`，经 T-B2-RESERVE 向 `d1_write_ledger[?write_day]` 预扣 `3 + 4×删除行数 ≤ 403`）。单 isolate 互斥信号量，多 isolate 由 WHERE 条件幂等；积压行数在仪表盘展示。

| 表 | 保留期限 | 清理方式 |
|---|---|---|
| `ip_quota` | day 25h、hour 2h | `DELETE ... WHERE expires_at < ? LIMIT 100` |
| `token_quota` | 令牌 exp + 5 分钟 | `DELETE ... WHERE expires_at < ? LIMIT 100` |
| `download_leases` | settled/expired 立即；active 靠心跳 TTL 60s | 先逐条 T-ZOMBIE 原子释放，再 `DELETE ... WHERE state != 'active' LIMIT 100` |
| `budget_state` | 90 天且无活跃租约 | 按 §5.4 条件删除 `LIMIT 10` |
| `repo_daily_stats` | 90 天 | `DELETE ... WHERE day < ? LIMIT 50` |
| `access_logs` | 硬上限 2,000 行且 ≤30 天 | 超限时按 id 升序分批 `LIMIT 100` 删除 |

合计删除行上限 100 由清理循环显式控制（各表实际取更小 LIMIT）；`DELETE ... LIMIT` 支持情况列入 §10 验证。

### 5.9 业务不变量与守恒证明（R1 通过 ≠ 业务正确）

- **I1 字节守恒（分阶段保守上界）**：
  - **活跃租约期**：`真实累计出站 ≤ bytes_out + bytes_reserved`（逐 chunk 双闸门保证；且 `bytes_out + bytes_reserved <= daily_byte_cap`，预算不会在传输中被突破）；此时尚未结算的字节由预占覆盖，不要求 `真实累计出站 ≤ bytes_out`；
  - **单个僵尸租约结算后（运行时 + SQL 联合证明）**：设 `U` 为上次确认结算（T-ACQUIRE 或 T-HEARTBEAT）之后、Worker 崩溃之前**实际写出**但尚未结算的字节，`R` 为上次确认结算时的租约剩余预占，`W = heartbeat_window_byte_cap`。**运行时前提**：逐 chunk 双闸门（§5.1）对**所有下载类型（含已知 `content_length` 的下载）同等生效**，闸门 1 保证 `U ≤ W`，闸门 2 保证 `U ≤ R`，故 `U ≤ min(R, W)`；**SQL 层**：T-ZOMBIE 以 `?billed = MIN(?reserved_bytes, heartbeat_window_byte_cap)` 计提 `min(R, W)` 进 `bytes_out`，**并从 `bytes_reserved` 完整扣除全部 `R`**。两层独立且上界相同，故该租约未结算真实出站 ≤ 计提值；且结算后总占用 `(bytes_out + billed) + (bytes_reserved − R) = (bytes_out + bytes_reserved) − (R − billed) ≤ 结算前总占用 ≤ daily_byte_cap`，**全局字节预算不升反降**。**512 MiB 硬上限仅限制未知长度下载的总量，不豁免任何下载的逐 chunk 窗口闸门**；
  - **全部租约终态后**：`真实累计出站 ≤ bytes_out ≤ daily_byte_cap`。
  - 因此内部预算不被低估；不宣称活跃期 `bytes_out` 已等于真实出站，也不宣称崩溃场景精确字节。
- **I2 租约预占一致**：`budget_state[day].bytes_reserved = SUM(download_leases.reserved_bytes WHERE state='active' AND day=该日)`；T-FINAL 释放 `reserved_remaining` 且租约退出 active，T-ZOMBIE **完整释放 `R`** 且租约退出 active，因此两种终态路径均保持 I2（v1.9 的「仅释放 `R − billed`」会残留 `billed` 预占导致 I2 破坏，v1.10 已修正）。
- **I3 并发名额一致**：`budget_state[day].downloads_active = COUNT(download_leases WHERE state='active' AND day=该日)`。
- **I4 B2 自然日写行守恒（测试环境按 `meta.rows_written` 验证）**：对**任意 UTC 日 D**，`d1_write_ledger[D].rows_estimated` 单调累计该日所有事务的完整 W（含账本表自身与索引），且 `每事务 Δ ≥ 实际 meta.rows_written`、`rows_estimated(D) <= d1_daily_write_budget`。非终态事务额外预留 `7×active_leases`（`SETTLE_W_MAX = 7`）终态余量，故跨日活跃租约在任意日终态都不会突破当日内部预算；与 B3 预占日账本 `budget_state` 完全分离，不再混用。
- **I5 心跳零增量幂等**：`last_claim_id`、`accounted_bytes`、`lease_version` 三者共同唯一确定旧状态；`delta = 0` 时并发重复心跳仍仅一笔提交。
- **I6 配额窗口有效**：过期窗口 UPSERT `count=1`，断言以本事务 `last_claim_id` 为准。

---

## 6. 缓存与 Range 设计

### 6.1 核心原则

**正确下载是硬要求，缓存是优化项。** 绝不把整包读入 `arrayBuffer()` / `text()` 后在内存切片（128 MB isolate 限制）。

### 6.2 平台原生 Range 切片机制（已核实）

- `cache.put()` 仅接受 GET 且非 206，返回 `undefined` 无论是否存成功，单对象上限 512 MB；
- `cache.match(request)` 尊重请求 `Range`：缓存中存在带 `Content-Length` 的完整 200 时原生返回 206，Worker 侧零整包缓冲；越界 416；不跨机房、Dashboard 预览无效果；
- Cache API 文档列出 `Range`、`If-Modified-Since`、`If-None-Match`，**未列出 `If-Range` 原生处理**；`If-Range` 由应用层验证后再决定是否传 `Range`；
- 来源：https://developers.cloudflare.com/workers/runtime-apis/cache/

### 6.3 缓存策略与异常状态矩阵

| 资源 | 默认行为 | 缓存键（无 Range/令牌/签名 query） | TTL |
|---|---|---|---|
| Git Smart HTTP | 不缓存（`no-store`） | — | — |
| 动态授权 / 更新检查 / 管理接口 | 不缓存（`no-store`） | — | — |
| Raw 分支 / Commit SHA | 短 / 较长缓存 | 规范化 `owner/repo/raw/ref/path` | 300 s / 86400 s |
| Codeload 分支 / Tag·SHA | 短 / 较长缓存；**不承诺 Range** | 规范化 `owner/repo/archive/ref` | 300 s / 86400 s |
| Release 附件 / APK | **默认关闭**；开启后仅不可变版本化且 ≤`cache_max_bytes` | 规范化 `owner/repo/release/tag/asset` | 86400 s |

写入仅当上游 200、`Content-Length <= cache_max_bytes`、无 `Set-Cookie`/`Location`/签名 query；缓存分支用实际字节计数流，超限仅 `cancel()` 缓存分支；`tee()` + `ctx.waitUntil(cache.put(...))` 捕获全部异常。

| 异常 | 缓存分支 | 客户端分支 |
|---|---|---|
| 实际字节超 `cache_max_bytes` | `cancel()` 缓存读流，放弃写入 | 正常完成 |
| `cache.put` **正常解析为 `undefined`** | 正常行为（API 不提供是否实际存储成功的返回值，不等于失败），不记异常 | 正常完成 |
| `cache.put` **抛出异常 / 413** | 吞掉异常，记诊断，放弃本次缓存写入 | 正常完成 |
| 缓存流提前结束 / 超时 | 结束缓存分支，不写不完整对象 | 正常完成 |
| 客户端取消 / signal abort | 结束缓存分支，T-FINAL 结算 | 停止传输 |

### 6.4 Range 与条件请求

- 单段 `Range`；多段 → 忽略 Range 返回完整 200；
- `If-Range` 应用层处理（RFC 9110 §13.1.5）：先以无 Range 缓存键读 `ETag`/`Last-Modified`；**强 ETag 比较**（弱 ETag `W/"..."` 不是强验证器，条件为 false）；**HTTP-date 验证器必须与当前表示的 `Last-Modified` 字段值精确相等**才为 true（**不套用 `If-Unmodified-Since` 的「不晚于」比较规则**）；验证为 true 才带 Range 调 `cache.match()` 返回 206/416；**为 false 时忽略 Range，传给 `cache.match()` 的请求不带 Range，返回完整 200**（不继续返回部分响应），再按 `If-None-Match`/`If-Modified-Since` 判定 304/完整 200；
- **304 终态**：优先 T-ACQUIRE 前判定直接 304；后置 304 由 T-FINAL(`final_delta=0`) 释放；
- 上游路径：转发 Range 与条件头，`redirect: 'manual'` 逐跳校验；206/416/304 净化透传（416 清空响应体）；200 按 §6.3 尽力写缓存；
- 中断：signal abort / 流 `cancel` → Tier C 汇总并 T-FINAL 原子结算。

### 6.5 开发阶段验证（真实 `workerd`）

原生 206/416 切片与内存峰值；`If-Range` 不匹配时传给 `cache.match()` 不含 `Range`；§6.3 异常矩阵；304 前置与后置终态；30–40 MB 大文件无整包缓冲。

---

## 7. 代理、白名单与上游安全

### 7.1 路径解析、编码与路由无歧义

**诚实边界**：`Request.url` 不能保证保留 request-target 原始字节。安全不依赖「发现 `..`」，而依赖「校验口径与实际上游 URL 完全一致」：

1. 解析路径段 → 每段仅一次 `decodeURIComponent`（失败 403）→ 拒绝解码后仍含残留百分号转义（`/ %[0-9A-Fa-f]{2} /`，如 `%252e%252e` 解码一次得 `%2e%2e`）、`.`/`..`、NUL、控制字符、反斜杠、`%2f`/`%5c` → `encodeURIComponent` 重编码一次 → **只由规范段与固定模板重建上游 URL**；
   - **字面百分号规则（消除歧义）**：文件名中若真实含字面 `%`，外层 URL 须编码为 `%25`；一次解码后若该段仍匹配 `/ %[0-9A-Fa-f]{2} /` 则一律拒绝（视为残留转义），不支持含字面 `%` 的资产文件名，避免二次编码歧义；路径分隔符与控制字符一律拒绝；
2. `owner`/`repo` 仅 `^[A-Za-z0-9._-]+$`，不含 `%`，规范小写，≤100 字符；
3. 含 `/` 的 `tag`/`ref` 用 UTF-8 base64url（`A-Za-z0-9-_`）表示，服务端解码后按 `/` 分段，**每个解码后的内部段再次执行与第 1 步完全相同的完整安全校验**（一次解码、拒绝残留 `%`、`.`/`..`、NUL、控制字符、反斜杠、`%2f`/`%5c`），通过后才 `encodeURIComponent` 重编码并重建上游 URL；base64url 只是编码、不是安全净化，两套路径使用同一校验标准；
4. asset / raw 文件名按单段一次解码重编码，适用第 1 步全部规则；
5. 客户端代理 query 一律拒绝（Git `service=git-upload-pack` 除外）。

### 7.2 统一授权入口

`/gh/*` 与 `/v1/download/*` 必经 **T-ENTRY（B1 入站计数，最先执行）** → `whitelist.ts`：安全前置 → 缓存命中或内部 HEAD 预检 → `normalizeRange`/304 前置判定 → §5.2 T-ACQUIRE → 代理。

### 7.3 上游逐跳重定向校验

`fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) })` ≤5 跳；逐跳校验 https/443/无 userinfo/精确主机白名单（`github.com`、`codeload.github.com`、`raw.githubusercontent.com`、`release-assets.githubusercontent.com`、`objects.githubusercontent.com`）；签名主机仅允许来自已授权 `github.com/{owner}/{repo}/releases/download/...` 的重定向链并携带授权上下文；绝不返回 `Location`，剥离 `Set-Cookie`/`WWW-Authenticate`/签名参数，请求仅放行最小头白名单。

### 7.4 代理路径映射

| 客户端路径 | 上游重建路径 | 方法 | Range |
|---|---|---|---|
| `/gh/{o}/{r}.git/info/refs?service=git-upload-pack` | `https://github.com/{o}/{r}.git/info/refs?service=git-upload-pack` | GET | 不适用 |
| `/gh/{o}/{r}.git/git-upload-pack` | `https://github.com/{o}/{r}.git/git-upload-pack` | POST（pkt-line，流式体 ≤1 MiB） | 不适用 |
| `/v1/download/{o}/{r}/releases/download/{b64u(tag)}/{asset}` | `https://github.com/{o}/{r}/releases/download/{decoded_tag}/{decoded_asset}` | GET/HEAD | 支持 |
| `/gh/{o}/{r}/archive/refs/{heads\|tags}/{b64u(ref)}.{zip\|tar.gz}` | `https://codeload.github.com/{o}/{r}/zip\|tar.gz/refs/{heads\|tags}/{decoded_ref}` | GET/HEAD | 不支持 |
| `/gh/{o}/{r}/raw/{b64u(ref)}/{path...}` | `https://raw.githubusercontent.com/{o}/{r}/{decoded_ref}/{decoded_path}` | GET/HEAD | 支持 |

`git-receive-pack`、含 `receive-pack` 的路径或 `service`、`Upgrade`/101、非白名单方法一律 403。

### 7.5 HEAD 预检、Range 归一化与 GET 一致性

1. **阶段 0（T-ENTRY 最先执行）**：B1 入站 `requests+1`（早于一切上游/缓存/前置判定），安全前置，无上游请求；
2. **阶段 1（内部上游 HEAD 预检，仅 GET 下载需要）**：`HEAD` + `redirect: 'manual'` ≤5 跳、10s、不读体；**不独立增加 B1 `requests` 与 `head_ip_hour_cap`**（§2.3），继承该 GET 的 IP/令牌配额与 ≤5 子请求上限；得 `full_length` 与可选校验器；失败/缺长度 → 502；**用户 HEAD 请求**按 §2.3 独立计 B1 与 `head_ip_hour_cap`，不创建租约；
3. **阶段 2（T-ACQUIRE 之前）**：条件命中 → 直接 304；`normalizeRange` 必然越界 → 直接 416；否则算精确 `reserve_bytes`（`start-end` 截断、`start-`、`-N`、多段按 200）；
4. **阶段 3（T-ACQUIRE）**：失败 429/503，绝不发 GET；
5. **阶段 4（GET 流式一致性）**：206 的 `Content-Range` 完整长度和区间 `(s,e)` 必须与预期完全一致、`ETag`/`Last-Modified` 若双方均有则必须一致，否则 502 并 T-FINAL 释放；200（忽略 Range）在 0 响应体字节前执行 T-UPGRADE，失败 429/503；后置 416/304 由 T-FINAL(`final_delta=0`) 释放；
6. 内部预检 ≤5 次上游子请求、不传响应体。

### 7.6 Git Smart HTTP 未知长度独立流程

1. 安全前置 + 流式请求体 1 MiB 限制；
2. `content_length = NULL`，初始 `reserve = min(unknown_size_reserve, 当日剩余预算)`，T-ACQUIRE；
3. 透传 `Git-Protocol`/`Accept`/`Content-Type` 与 pkt-line，`Cache-Control: no-store`；
4. T-HEARTBEAT 内置 T-TOPUP（SQL 内校验 `content_length IS NULL`、单次 ≤32 MiB、总量 ≤512 MiB、当日字节与 B2），逐 chunk 双闸门；
5. 结束/中断/超限 → T-FINAL；超限 `QUOTA_EXHAUSTED`；不支持 >512 MiB 超大型 Git 克隆。

---

## 8. Web 管理面板、初始化与 AI Agent 接入指南

### 8.1 管理面板

单管理员；仪表盘（按预占日的「今日 UTC」与「累计」、B0 监控提示、B1/B2/B3 剩余与熔断、清理积压）、仓库管理、下载保护设置（下调受 §5.5 跨日守卫）、更新清单管理（§3.3）、访问日志、AI Agent 接入指南（服务端单一来源、最底部一键复制、不含凭据）。

### 8.2 管理员初始化与密钥权威

**唯一权威：D1 `admin.password_hash`；不使用环境变量密码。**
1. 本地 `node scripts/hash-password.mjs` 生成 PBKDF2-SHA256 哈希；
2. Dashboard D1 Console 执行 `INSERT INTO admin ...`；
3. 改密更新 D1 并 `password_epoch + 1`，旧 Session 失效；回滚不改变 D1 密码；
4. Secrets：`TOKEN_SECRET`、`SESSION_SECRET`、`IP_HASH_SECRET`，管理端导入可选 `GITHUB_TOKEN`；
5. PBKDF2 参数：HMAC-SHA256，盐 16 字节，派生 32 字节，迭代默认 100,000（真实 `workerd` 按 Free 10 ms CPU 实测调参），格式 `pbkdf2$<iter>$<salt_b64>$<hash_b64>`，恒定时间比较；
6. `__Host-` Cookie 完整契约：`Name=__Host-...; Path=/; Secure; HttpOnly; SameSite=Strict`，且**绝不设置 `Domain` 属性**（浏览器接受 `__Host-` 前缀的必要条件，缺 `Path=/` 或带 `Domain` 会被拒绝）；HMAC 载荷 `epoch`/`exp`/`csrf`；CSRF double-submit + Origin/Sec-Fetch-Site；登录表单 CSRF 令牌由 `GET /admin/login` 下发、在 `T-ADMIN-LOGIN` 之前校验；锁定期间只读判定即 429、不触发 `T-ADMIN-LOGIN`（但仍已产生 T-ENTRY W=6 的入口写入）；登录失败计数与锁定由 `T-ADMIN-LOGIN` 独立事务写 `admin`（W=4，各自预扣 B2）。

---

## 9. 构建产物与部署接口

- `dist/worker.js`：单文件 ES module，零 npm 运行时依赖，内含管理面板，≤64 MiB、启动 ≤1 s、Free CPU ≤10 ms/请求；
- `migrations/0001_init.sql`（与 `data/schema.sql` 一致，含 `settings` 单行初始化 INSERT）在 Dashboard D1 Console 执行；
- Dashboard 配置：D1 Binding 变量名 `DB`；§8.2 Secrets；Custom Domain `gh.bobvane.top`；Compatibility date ≥ `2026-11-17` 且标准 `TransformStream` 可用；**WAF 速率规则（硬前置）**；
- **WAF 规则参数清单（部署文档逐条核对，Free 计划按 IP/机房计数，非全局共享）**：

| 规则 | 匹配表达式 | Characteristics | 窗口 | Requests per period | Mitigation timeout | 缓存请求计数 |
|---|---|---|---|---|---|---|
| 全站基线 | `http.host eq "gh.bobvane.top"` | `cf.colo.id, ip.src` | 1 min | 60 | 60 s | 是（Cache API 命中仍过 Worker） |
| 健康检查 | `http.request.uri.path eq "/healthz"` | `cf.colo.id, ip.src` | 1 min | 10 | 60 s | 否 |
| 公开状态/更新 | `http.request.uri.path eq "/v1/status" or ... "/v1/update"` | `cf.colo.id, ip.src` | 1 min | 60 | 60 s | 是 |
| 管理入口 | `http.request.uri.path starts_with "/admin/"`（**不含 `/admin/login` 的更严规则覆盖**） | `cf.colo.id, ip.src` | 1 min | 30 | 300 s | 否 |
| 管理员登录 | `http.request.method eq "POST" and http.request.uri.path eq "/admin/login"` | `cf.colo.id, ip.src` | 1 min | 10 | 600 s | 否 |

`/admin/login` 规则匹配优先级高于通用 `/admin/` 规则，避免被意外削弱；
- 更新只替换 `dist/worker.js`，提供版本回滚说明；
- **不配置**：Workers Caching、Rate Limiting binding、Analytics Engine binding；
- **目标环境实测清单**：`TransformStream`、`request.signal`、`DELETE ... LIMIT`、Cache API Range/`If-Range`、**D1 `meta.rows_written` 逐事务校准（§5.5）**、Dashboard 粘贴/保存/Deploy 与启动时间。

---

## 10. 一次性开发前的验证清单（不部署生产）

对每个事务验证 **R1 / R2 / R3** 并断言 §5.9 I1–I6：

1. **B2 自然日写行校准与跨日验证**：真实 `workerd`/D1 对每个事务分别测「UPSERT 新行」与「UPSERT 旧行」，断言 `meta.rows_written <= 本事务对 d1_write_ledger[?write_day] 的 Δ`（含主键/二级索引与账本自身）；**跨日测试：28 日创建租约、29 日心跳与终态，断言 29 日写行全部计入 `d1_write_ledger[2026-12-29]`；跨日首笔终态专项：28 日建立多个活跃租约，29 日不先发生任何非终态事务，直接连续执行 T-FINAL/T-ZOMBIE，断言全部成功且 `rows_estimated(29) <= budget`；终态余量测试：3 个活跃租约时非终态账本最多到 49,979，3 个 T-FINAL 各写 7 行后恰为 50,000 不越界；T-ACQUIRE 守卫断言包含新建租约的 `+1` 份余量**；**UTC 午夜边界测试：T-ENTRY 在 23:59:59 固定 `?lease_day`，T-ACQUIRE 在 00:00:01 执行仍使用同一 `?lease_day`，而 `?write_day` 为新日，断言 `budget_state[旧日]` 与 `d1_write_ledger[新日]` 各自正确更新且租约建立成功**；配置下调边界测试：`当前日=100, active=0, new_budget=102` 必须整批回滚（显式 `+4`）；且历史某日 `48,000`、当前日 `1,000`、下调至 `20,000` 必须允许通过（不使用历史 MAX）；管理员配置更新断言 `meta.rows_written <= 4` 且 `+4`；用户 HEAD W=14；管理端 Release 单事务 1 条；Tier C/清理不超 §5.5 上限；配置下调并发测试覆盖所有 ledger 日与有活跃租约的预占日。
2. **T-ENTRY / B1 准入语义**：每日首请求创建预算行；上游 HEAD 失败 502、前置 416/304 的入站 GET 均已在 T-ENTRY 计入 `requests+1` 与 B2；**T-ENTRY 拒绝路径（B2 耗尽、`circuit_open=1`、B1 达上限、配额不足）断言 `tx_guard` 整批回滚、持久状态零写入、`requests` 不增加**；**失败 batch 平台计量专项测试（双环境）**：① 本地 `workerd`/D1 验证回滚、持久状态与 `meta.rows_written`；② 独立非生产 Cloudflare Worker/D1 测试环境（不部署生产）连续 N 次失败请求，对比 Dashboard/Analytics `Rows written` 前后差值，覆盖 T-ENTRY 拒绝路径、`T-ADMIN-SETTINGS` 配置下调失败路径，以及 `circuit_open=1`、配额不足等重复失败场景；写前预筛命中时断言 0 次 `db.batch()` 写调用；**Tier B 覆盖测试：连续高飞 `/v1/status` 与未认证 `/admin/*` 请求，断言在 T-ENTRY 之前被 429 拦截、零 `d1_write_ledger` 写入**；预筛误拒绝测试：缓存 `active_leases` 偏高或 `circuit_open`/预算上调后，断言单调预筛不误拒绝原子准入可成功的请求；登录入口测试：IP 限流、锁定期间零 `T-ADMIN-LOGIN` 写入、CSRF/Origin 校验阶段；并由 WAF/Dashboard 覆盖 attempts 计数；用户 HEAD 计 B1 与四条配额，内部上游 HEAD 预检不重复计 B1。
3. **T-ACQUIRE 路径**：IP 日/小时与令牌三条带本次 `claim_id`；分别覆盖「配额首次插入 / 已有记录 UPSERT / 过期记录重置」三条路径并断言 `meta.rows_written <= 14`；0 行/崩溃零部分写入；`d1_write_ledger[?write_day]` `+14`。
4. **心跳幂等与字节路径**：`delta=0` 与 `topup>0` 时并发/重放心跳仅一笔提交（`lease_version` + 三字段 CAS）；**并发心跳下断言 `bytes_reserved + bytes_out + topup <= daily_byte_cap` 与 `d1_write_ledger[?write_day]` 每次 `+6` 且不超过预算**；完整字段断言（B2 侧 `rows_estimated`，B3 侧 `bytes_out`，租约侧 `accounted_bytes`/`reserved_bytes`/`total_accounted_bytes`/`lease_version`）；正常/断连/停流 T-FINAL 精确结算且 SQL 强制 `?final_delta <= ?reserved_remaining`；崩溃 T-ZOMBIE 以 SQL 强制 `MIN` 计提 `billed` 且**完整释放 `R`**，断言 I1（总占用不升反降）、I2（`bytes_reserved = SUM(active reserved_bytes)`）与配置下调守卫均成立（含 `R ≤ W` 时 `billed = R`、`bytes_reserved` 减 `R` 的边界）；T-FINAL 重读重试与幂等响应可区分。
5. **熔断与锁定 Delayed 清理**：`circuit_open=1` → T-HEARTBEAT/T-FINAL 均 R2，停流且**立即 T-FINAL 不执行**，断言 T-ZOMBIE 在 60s 后计提 `MIN(R,W)` 并完整释放 R、并发名额与 `bytes_reserved` 恢复（§5.7 明确行为）；`downloads_paused=1` → 已预占继续；锁定期间登录请求断言仅 T-ENTRY W=6、零 `T-ADMIN-LOGIN` 写入
6. **T-TOPUP / T-UPGRADE / Git**：512 MiB 仅未知长度；公式不含 `+delta`；T-UPGRADE 在 0 响应体字节前完成；Git POST 流式 1 MiB。**T-UPGRADE 并发测试**：心跳先提交→扩容后提交；扩容先提交→旧心跳提交失败；两个扩容并发；扩容与 T-FINAL 并发。
7. **Range / 304 / 416**：全 Range 形式；前置 416/304 不计下载；后置由 T-FINAL(`final_delta=0`) 释放；206 区间与校验器一致性。
8. **缓存与异常矩阵**：真实 `workerd` 原生切片、`If-Range` 剥离 `Range`、异常矩阵、30–40 MB 无整包缓冲。
9. **元数据与管理**：`release_manifest` 必填 sha256；PBKDF2 CPU 实测；唯一权威、Session 失效、CSRF、AI Agent 指南复制；**未认证 `/admin/*` 请求断言仅执行 T-ENTRY(W=6)、零业务表写入；认证后的 `T-ADMIN-LOGIN`/`PASSWORD`/`SETTINGS`/`REPO`/`RELEASE`/`MAINTENANCE` 各自断言 `meta.rows_written <= W`(4/4/4/5/5/4) 并独立预扣 B2**；写前预筛边界测试：`49,979 + 7 + 7×2 = 50,000` 时预筛不得提前拒绝；Free 计划上调硬上限测试：`new_d1_daily_write_budget > 60000` 或 `new_worker_daily_request_cap > 80000` 必须 R2 回滚。
10. **路径与代理**：合法资源通过；编码绕过拒绝；Git POST 边界；HEAD 不计 B3。

11. **B4 读行校准（容量规划目标，非每日硬熔断）**：逐事务统计 `meta.rows_read` 并与该事务的读行校准上界比较，用于识别高读行查询、校准查询成本与压力测试；`d1_daily_read_budget = 4,000,000` 是**每日容量规划目标（D1 Free 5,000,000 读行的 80%）**，**不是系统内部可强制执行的每日硬预算**——单事务 `meta.rows_read` 上界不能证明全天累计读行不超过 400 万，且读行计量发生在查询执行之后，不能当作事前保护。CF-OUG 不引入读行预占与结算机制；实际每日平台读行额度依赖 Cloudflare Dashboard 用量监控。测试同时覆盖：7429/超时写事务断言零同 claim 重试，T-FINAL 调用方重读重试在 `last_claim_id` 被其他事务覆盖时仍不重复结算；**登录与改密并发断言旧密码在改密提交后不能签发新 Session**（`password_hash` + `password_epoch` CAS）；**base64url 解码后含 `../`、反斜杠、控制字符、残留 `%` 的 tag/ref 断言 403**，强 ETag/弱 ETag 与 HTTP-date 精确相等的 If-Range 行为符合 §6.4。

## 11. 明确不做的扩张

不新增用户体系、设备注册、多租户、私有仓库、任意 URL 代理、Git LFS、Submodule 自动代理、复杂微服务；不因缓存优化牺牲下载可靠性；不把生产凭据写入公开仓库；本轮不进行生产部署。
