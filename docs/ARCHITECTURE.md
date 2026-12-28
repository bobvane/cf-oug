# CF-OUG 架构（v2 极简版）

## 定位

个人低流量 GitHub 下载加速 Worker。流量增长超出 Cloudflare Free 额度时直接迁移到 VPS，不再扩建本项目。

## 设计决策

| 项目 | 决策 |
|---|---|
| 数据库 | **无 D1、无 SQL、无迁移、无写入账本、无事务预占** |
| 配置来源 | Cloudflare Worker Variables / Secrets（见下表） |
| 管理界面 | 仅 `/admin` 只读状态页，HTTP Basic Auth，无 Session / Cookie / CSRF |
| 代码形态 | 单 Worker，ES module，零运行时依赖，构建产物 `dist/worker.js` 约 22 KiB |
| 文件结构 | `src/` 6 个文件（`index`、`config`、`auth`、`limit`、`proxy`、`response`） |

## 配置（Variables / Secrets）

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `ALLOWED_REPOS` | Variable | 是 | 逗号/空格分隔的 `owner/repo` 白名单 |
| `TOKEN_SECRET` | Secret | 是 | ≥32 字节随机串，签发 HMAC 短期令牌 |
| `ADMIN_PASSWORD_HASH` | Secret | 否 | 管理员 Basic Auth 的 PBKDF2 哈希；未设置则 `/admin` 返回 503 |
| `RATE_LIMIT_PER_MIN` | Variable | 否 | 单 IP 每分钟请求上限，默认 60 |
| `RATE_LIMIT_PER_HOUR` | Variable | 否 | 单 IP 每小时请求上限，默认 600 |
| `DOWNLOAD_DAILY_BYTE_BUDGET` | Variable | 否 | 每日字节预算，默认 5368709120（5 GiB） |
| `GITHUB_TOKEN` | Secret | 否 | 可选 GitHub PAT，仅用于提高上游限流余量 |

## 接口与流程

- `GET /healthz`：纯文本 `ok`，不鉴权、不限流。
- `GET /v1/status`：公开只读 JSON（协议版本、白名单、当前限制）。
- `POST /v1/auth/token`：`{"scope":"repo:owner/repo"}` 或 `{"scope":"asset:owner/repo/tag/asset"}`，校验白名单后签发 15 分钟 HMAC-SHA256 令牌；单 IP 20 次/小时。
- `GET /admin`：Basic Auth + `ADMIN_PASSWORD_HASH`，只读状态页（白名单、限制、当前 isolate 近似计数）。
- `/gh/...` 代理：Release 附件、Raw、Codeload（ZIP/TAR.GZ）、只读 Git（`git-upload-pack`）。
  - 校验：路径段一次解码 + 拒绝 `.`/`..`/残留 `%XX`/控制字符/反斜杠；base64url 解码后逐段复用同一校验；`owner/repo` 严格正则并小写归一；白名单检查；Bearer 令牌与 scope 匹配。
  - 限流：单 IP 每分钟/每小时近似计数；每日字节预算按上游 HEAD `Content-Length` 预占；Git 未知长度预占 32 MiB。
  - 上游：精确 HTTPS 主机白名单，`redirect: 'manual'` 最多 5 跳，签名资产主机仅允许来自已授权 Release 下载链；隐藏 `Location` 与签名参数；不转发客户端 `Authorization`。
  - Range：透传单段 `Range`，206 校验 `Content-Range`，越界返回 416；流式转发不整包缓冲。
  - 错误：统一 JSON `{"error":{"code","message"}}`（400/401/403/404/416/429/502/503）。

## 诚实边界

无数据库意味着**无法做到跨 isolate 全局精确计量**：限流计数与字节预算只存在于当前 Worker isolate 内存中，重启、多 isolate 或分布式来源下均为近似值。Cloudflare Free 账户额度（Workers 100,000 请求/天、D1 不相关）仍需通过 Dashboard 监控，并建议在边缘配置一条 WAF 速率规则作为前置防护。本 Worker 不能保证在平台额度耗尽前先触发内部限制。

## 明确取消的旧功能

D1 与全部 SQL 迁移、五步 Dashboard 初始化、写入账本/事务预占/租约/心跳/僵尸结算、复杂配额表、管理员 Session/Cookie/CSRF/password_epoch、更新清单数据库、完整管理后台、Tier B/C、缓存命中统计。
