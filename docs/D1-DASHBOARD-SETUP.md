# CF-OUG：D1 数据库 Dashboard 五步初始化说明书

这份说明书面向**完全不熟悉数据库和命令行的普通用户**。你只需要一个浏览器：打开 GitHub 和 Cloudflare Dashboard，**不需要安装 Node.js、npm、Wrangler 或任何软件，也不需要打开终端**。

> 为什么分成五步？把完整的 `migrations/0001_init.sql` 一次性粘贴到 Cloudflare Dashboard 的 D1 SQL Console，有时会出现 `No SQL statements detected`。拆成五个较小的纯 SQL 文件后，每次只粘贴一个文件的内容，就能稳定执行。
>
> 五个文件按顺序执行后的最终数据库结构，与原始 `migrations/0001_init.sql` **完全一致**；项目自带自动化一致性测试持续核对这一点。原始迁移文件保持原样，既可用于自动化迁移，也可作核对基准。

---

## 一、创建 D1 数据库

1. 用浏览器打开并登录 **Cloudflare Dashboard**：https://dash.cloudflare.com/
2. 在左侧菜单进入 **Workers & Pages** → **D1**（部分界面显示为「D1 SQL Database」）。
3. 点击 **Create database**（创建数据库）。
4. 在数据库名称中填写一个易识别的名字，例如 `cf-oug`（测试环境建议用 `cf-oug-test`，避免与生产库混淆）。
5. 点击创建。创建成功后，数据库会出现在 D1 列表中，状态为可用。
6. 点击刚创建的数据库名称，进入**数据库详情页面**。

> 菜单名称与按钮文案以你当前 Cloudflare Dashboard 实际界面为准；如果界面更新，功能位置通常仍在「Workers & Pages → D1」下。

---

## 二、找到 SQL Console

在刚创建的数据库详情页面中，点击 **Console**（SQL 控制台）标签页，进入 SQL 执行界面。

**SQL Console 是什么？** 它是 Cloudflare 网页上用来对 D1 数据库执行 SQL 语句的地方：把 SQL 粘贴到输入框，点击执行按钮，就能创建表、插入初始数据。整个过程都在浏览器里完成，**不需要安装 Node.js、npm、Wrangler 或任何命令行工具**。

从现在开始，请**严格按第 1 步到第 5 步的顺序**执行，不要跳步，不要调换顺序。

---

## 三、严格按顺序执行五个 SQL 文件

每一步的操作方式相同：

1. 打开下方给出的 GitHub 对应 SQL 文件链接（推荐直接打开 Raw 原始文件链接，页面上只有纯 SQL）。
2. 复制文件中的**全部 SQL 内容**。
3. **只复制 SQL 本身**：不要复制 Markdown 代码围栏（```），不要复制文件名、说明文字或网页按钮文字。
4. 返回 Cloudflare D1 SQL Console，粘贴到 SQL 输入框。
5. 点击执行按钮（Run / Execute）。
6. 等待执行完成，确认**没有报错**。
7. 确认成功后，才允许进入下一步。

---

### 第 1 步：执行 `01_core_tables.sql`

本步创建 3 张核心业务表：`admin`、`repos`、`settings`。

- Raw 原始文件（推荐复制）：https://raw.githubusercontent.com/bobvane/cf-oug/main/migrations/dashboard/01_core_tables.sql
- GitHub 文件页面：https://github.com/bobvane/cf-oug/blob/main/migrations/dashboard/01_core_tables.sql

文件内容（应与 Raw 链接一致）：

```sql
CREATE TABLE IF NOT EXISTS admin (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,
  password_epoch INTEGER NOT NULL DEFAULT 1,
  login_failed_count INTEGER NOT NULL DEFAULT 0,
  login_locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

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

CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  protocol_version TEXT NOT NULL,
  api_version TEXT NOT NULL,
  downloads_paused INTEGER NOT NULL DEFAULT 0,
  circuit_open INTEGER NOT NULL DEFAULT 0,
  circuit_reason TEXT,
  worker_daily_request_cap INTEGER NOT NULL DEFAULT 20000,
  daily_download_cap INTEGER NOT NULL DEFAULT 5000,
  daily_byte_cap INTEGER NOT NULL DEFAULT 5368709120,
  d1_daily_write_budget INTEGER NOT NULL DEFAULT 50000,
  d1_daily_read_budget INTEGER NOT NULL DEFAULT 4000000,
  heartbeat_window_byte_cap INTEGER NOT NULL DEFAULT 262144,
  unknown_size_reserve INTEGER NOT NULL DEFAULT 33554432,
  unknown_size_hard_cap INTEGER NOT NULL DEFAULT 536870912,
  git_post_body_max_bytes INTEGER NOT NULL DEFAULT 1048576,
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
  last_claim_id TEXT
);
```

✅ 执行成功且无报错后，进入第 2 步。

---

### 第 2 步：执行 `02_quota_tables.sql`

本步创建 5 张预算、配额与事务保护表：`budget_state`、`d1_write_ledger`、`tx_guard`、`ip_quota`、`token_quota`。

- Raw 原始文件（推荐复制）：https://raw.githubusercontent.com/bobvane/cf-oug/main/migrations/dashboard/02_quota_tables.sql
- GitHub 文件页面：https://github.com/bobvane/cf-oug/blob/main/migrations/dashboard/02_quota_tables.sql

文件内容（应与 Raw 链接一致）：

```sql
CREATE TABLE IF NOT EXISTS budget_state (
  day TEXT PRIMARY KEY,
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

CREATE TABLE IF NOT EXISTS d1_write_ledger (
  day TEXT PRIMARY KEY,
  rows_estimated INTEGER NOT NULL DEFAULT 0,
  last_claim_id TEXT
);

CREATE TABLE IF NOT EXISTS tx_guard (
  v INTEGER NOT NULL CHECK (v = 0)
);

CREATE TABLE IF NOT EXISTS ip_quota (
  key TEXT PRIMARY KEY,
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
```

✅ 执行成功且无报错后，进入第 3 步。

---

### 第 3 步：执行 `03_download_leases.sql`

本步创建 1 张下载租约表 `download_leases` 及 2 个显式索引 `idx_leases_heartbeat`、`idx_leases_state`。

- Raw 原始文件（推荐复制）：https://raw.githubusercontent.com/bobvane/cf-oug/main/migrations/dashboard/03_download_leases.sql
- GitHub 文件页面：https://github.com/bobvane/cf-oug/blob/main/migrations/dashboard/03_download_leases.sql

文件内容（应与 Raw 链接一致）：

```sql
CREATE TABLE IF NOT EXISTS download_leases (
  lease_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  ip TEXT NOT NULL,
  scope TEXT NOT NULL,
  reserved_bytes INTEGER NOT NULL,
  accounted_bytes INTEGER NOT NULL DEFAULT 0,
  total_accounted_bytes INTEGER NOT NULL DEFAULT 0,
  content_length INTEGER,
  state TEXT NOT NULL DEFAULT 'active',
  lease_version INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  last_claim_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_leases_heartbeat ON download_leases(heartbeat_at);

CREATE INDEX IF NOT EXISTS idx_leases_state ON download_leases(state);
```

✅ 执行成功且无报错后，进入第 4 步。

---

### 第 4 步：执行 `04_release_logs.sql`

本步创建 3 张发布清单、统计与访问日志表 `release_manifest`、`repo_daily_stats`、`access_logs` 及 1 个显式索引 `idx_access_logs_ts`。

- Raw 原始文件（推荐复制）：https://raw.githubusercontent.com/bobvane/cf-oug/main/migrations/dashboard/04_release_logs.sql
- GitHub 文件页面：https://github.com/bobvane/cf-oug/blob/main/migrations/dashboard/04_release_logs.sql

文件内容（应与 Raw 链接一致）：

```sql
CREATE TABLE IF NOT EXISTS release_manifest (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'stable',
  version TEXT NOT NULL,
  version_code INTEGER NOT NULL,
  tag TEXT NOT NULL,
  asset_name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  mandatory INTEGER NOT NULL DEFAULT 0,
  release_notes TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner, repo, channel)
);

CREATE TABLE IF NOT EXISTS repo_daily_stats (
  day TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, owner, repo)
);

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

✅ 执行成功且无报错后，进入第 5 步。

---

### 第 5 步：执行 `05_initial_settings.sql`

本步写入 `settings` 表的系统默认配置记录（只插入一次，重复执行不会产生重复数据）。

- Raw 原始文件（推荐复制）：https://raw.githubusercontent.com/bobvane/cf-oug/main/migrations/dashboard/05_initial_settings.sql
- GitHub 文件页面：https://github.com/bobvane/cf-oug/blob/main/migrations/dashboard/05_initial_settings.sql

文件内容（应与 Raw 链接一致）：

```sql
INSERT INTO settings (
  id, protocol_version, api_version, updated_at
) VALUES (
  1, 'v1', '2026-12-28', 1766900000
) ON CONFLICT(id) DO NOTHING;
```

✅ 执行成功且无报错后，进入「四、失败处理」确认，再执行「五、最终验证」。

---

## 四、失败处理

**任意一步执行失败，立即停止，不要继续下一步。**

- ❌ 不要跳过失败步骤继续执行后面的 SQL。
- ❌ 不要盲目重复执行可能已产生副作用的 SQL；先看清错误信息。
- ✅ 把完整错误信息（包括步骤编号、报错原文、截图）反馈给项目维护者。
- ✅ 在确认失败原因并解决之前，**不得执行后续步骤**。

常见失败原因：粘贴时带入了 Markdown 代码围栏（```）或说明文字、漏复制了分号或括号、粘贴到了错误的数据库、网络中断。所有建表语句都使用 `CREATE TABLE IF NOT EXISTS`，建索引使用 `CREATE INDEX IF NOT EXISTS`，初始配置使用 `ON CONFLICT(id) DO NOTHING`，因此按说明书操作时不会因为重复执行同一条语句而破坏结构；但仍建议在失败时先停下来确认原因。

---

## 五、最终验证

五步全部成功后，在 D1 SQL Console 依次执行下面两条验证 SQL。

### 验证 1：检查业务表和显式索引

```sql
SELECT name, type
FROM sqlite_master
WHERE type IN ('table', 'index')
  AND name NOT LIKE 'sqlite_%'
ORDER BY type, name;
```

**预期结果：共 15 行 = 3 个显式索引 + 12 张业务表。**

3 个显式索引（由本项目 SQL 显式创建，按名称排序）：

| 索引名称 | 所在表 |
|---|---|
| `idx_access_logs_ts` | `access_logs` |
| `idx_leases_heartbeat` | `download_leases` |
| `idx_leases_state` | `download_leases` |

12 张业务表（按名称排序）：

| 表名 | 用途 |
|---|---|
| `access_logs` | 访问日志 |
| `admin` | 单管理员密码与登录锁定 |
| `budget_state` | 按预占日的请求/下载/字节预算 |
| `d1_write_ledger` | 按实际写入日的 D1 写行记账 |
| `download_leases` | 活跃与终态下载租约 |
| `ip_quota` | IP 日/小时/HEAD 请求配额 |
| `release_manifest` | 更新清单（唯一权威） |
| `repo_daily_stats` | 仓库日统计 |
| `repos` | 仓库白名单 |
| `settings` | 系统默认配置（单行） |
| `token_quota` | 令牌日配额 |
| `tx_guard` | 事务约束断言保护表 |

> **重要说明**：Cloudflare 可能在结果中显示 `_cf_KV`、`_cf_METADATA` 等平台内部表，这些**不是 CF-OUG 业务表**，不应将其误认为初始化失败。另外，SQLite 为主键/唯一约束自动生成的 `sqlite_autoindex_*` 索引**不计入**项目显式创建的 3 个索引；上面的验证 SQL 已通过 `name NOT LIKE 'sqlite_%'` 排除它们。

### 验证 2：检查系统初始化数据

```sql
SELECT * FROM settings;
```

**预期结果：恰好 1 行**，`id = 1`，关键字段与预期值如下：

| 字段 | 预期值 | 含义 |
|---|---|---|
| `id` | `1` | 固定单行 |
| `protocol_version` | `v1` | 客户端协议版本 |
| `api_version` | `2026-12-28` | API 版本 |
| `updated_at` | `1766900000` | 初始化时间戳 |
| `downloads_paused` | `0` | 下载未暂停 |
| `circuit_open` | `0` | 熔断未开启 |
| `worker_daily_request_cap` | `20000` | 内部准入请求预算（初始建议） |
| `daily_download_cap` | `5000` | 每日下载次数预算（初始建议） |
| `daily_byte_cap` | `5368709120` | 每日下载字节预算 5 GiB（初始建议） |
| `d1_daily_write_budget` | `50000` | 每日 D1 写行预算（初始建议） |
| `d1_daily_read_budget` | `4000000` | 读行容量规划目标（非每日硬熔断） |
| `heartbeat_window_byte_cap` | `262144` | 心跳窗口 256 KiB |
| `unknown_size_reserve` | `33554432` | 未知长度初始预占 32 MiB |
| `unknown_size_hard_cap` | `536870912` | 未知长度总量上限 512 MiB |
| `git_post_body_max_bytes` | `1048576` | Git POST 体上限 1 MiB |
| `warn_ratio` | `0.7` | 预警比例 |
| `per_ip_hour_cap` / `per_ip_day_cap` | `120` / `600` | 单 IP 小时/日下载配额 |
| `head_ip_hour_cap` | `60` | 用户 HEAD 小时配额 |
| `per_token_day_cap` | `40` | 单令牌日配额 |
| `max_concurrent_downloads` | `3` | 最大并发下载 |
| `auth_ip_hour_cap` / `auth_ip_day_cap` | `20` / `100` | 授权申请 IP 限流 |
| `whitelist_cache_ttl_ms` / `settings_cache_ttl_ms` | `10000` / `10000` | 白名单/设置缓存 TTL |
| `heartbeat_interval_ms` / `lease_heartbeat_ttl_ms` | `15000` / `60000` | 心跳间隔与租约 TTL |
| `cache_release_attachments` | `0` | Release 附件缓存默认关闭 |
| `cache_max_bytes` | `33554432` | 缓存单对象上限 32 MiB |

其他字段（`circuit_reason`、`last_claim_id`）初始为 `NULL`，属正常。

---

## 六、初始化完成后做什么

数据库初始化成功后，请继续阅读 **[docs/DEPLOYMENT.md](DEPLOYMENT.md)**：

1. 第三部分：创建 Worker 并粘贴 `dist/worker.js`
2. 第四部分：配置 D1 Binding（变量名必须为 `DB`）
3. 第五部分：配置 Secrets 与初始化管理员密码（管理员密码哈希需要用一次本地脚本，这是唯一需要命令行的步骤；若暂时无法生成，可先完成 Worker 与数据库连通验证）
4. 第六部分及以后：域名/WAF、首次验证、维护与常见问题

> 再次提醒：本项目尚未完成独立非生产 Cloudflare 平台计量门禁验证，请先用于独立测试环境，不要直接用于生产。

---

## 七、Dashboard 五步初始化真实环境验收记录

> **验收性质说明**：本节记录的是项目所有者在**真实 Cloudflare Dashboard** 中完成的图形界面实测结果；它与本地自动化测试（Miniflare/`workerd` 下的 `tests/migrations.test.js`）相互独立、互为补充。本地测试验证的是五份 SQL 与原始迁移文件的等效性；本节验证的是真实 Cloudflare D1 SQL Console 能按说明书顺利执行并得到预期结构。

- **实测日期**：2026-12-28
- **测试数据库**：独立测试数据库 `cf-oug-dashboard-test`（**非生产数据库**）
- **操作方式**：Cloudflare Dashboard 网页图形界面，在 D1 数据库 **SQL Console** 中执行
- **未使用的工具**：未使用 Node.js、npm、Wrangler 或本地数据库命令行

### 1. 五份 SQL 文件逐一执行成功

按本说明书顺序，逐一打开 GitHub 对应文件、复制纯 SQL、粘贴到 SQL Console 并执行：

| 顺序 | 文件 | 实测结果 |
|---|---|---|
| 1 | `migrations/dashboard/01_core_tables.sql` | 执行成功，无报错 |
| 2 | `migrations/dashboard/02_quota_tables.sql` | 执行成功，无报错 |
| 3 | `migrations/dashboard/03_download_leases.sql` | 执行成功，无报错 |
| 4 | `migrations/dashboard/04_release_logs.sql` | 执行成功，无报错 |
| 5 | `migrations/dashboard/05_initial_settings.sql` | 执行成功，无报错 |

### 2. 数据库结构验证成功

执行本说明书第五部分的验证 SQL：

```sql
SELECT name, type
FROM sqlite_master
WHERE type IN ('table', 'index')
  AND name NOT LIKE 'sqlite_%'
ORDER BY type, name;
```

实测结果：

- **12 张业务表全部存在**（与第五部分清单一致）。
- **3 个显式索引全部存在**：`idx_access_logs_ts`、`idx_leases_heartbeat`、`idx_leases_state`。
- Cloudflare 内部表 `_cf_KV` 存在，**不计入项目业务表**。
- 未发现业务表或显式索引遗漏。

### 3. Settings 初始化数据验证成功

执行：

```sql
SELECT * FROM settings;
```

确认存在 **1 条**正确的系统初始化记录，关键默认值实测如下：

| 配置 | 实测值 |
|---|---:|
| `worker_daily_request_cap` | `20000` |
| `daily_download_cap` | `5000` |
| `daily_byte_cap` | `5368709120` |
| `d1_daily_write_budget` | `50000` |
| `d1_daily_read_budget` | `4000000` |
| `downloads_paused` | `0` |
| `circuit_open` | `0` |

其他字段也返回了预期默认值，与本说明书第五部分一致。

### 4. 环境安全边界与验收范围

- 本次实测**只使用独立测试数据库 `cf-oug-dashboard-test`**；没有部署 Worker，没有连接生产数据库，没有绑定生产域名，没有修改生产配置，也没有删除测试数据库。
- **本记录仅证明「D1 Dashboard 五步初始化」在真实 Cloudflare 环境可用**，不代表 CF-OUG 已通过整体生产上线验收。
- 以下门禁**仍未完成**，不得据本记录宣称已通过：失败 batch 在 Cloudflare 平台的实际 Rows written 计量、40,000 行缓冲假设、PBKDF2 100,000 次迭代在 Free 计划 CPU 限制下的可用性、初始请求/写行/字节预算复核，以及 Worker 部署与真实流量验证。
