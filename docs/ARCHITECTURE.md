# CF-OUG 架构（v0.1.9）

## 定位

个人低流量 GitHub 下载加速网关：在 Cloudflare Workers 上，把自己授权的公开 GitHub 仓库的 Release 附件、Raw 文件、Codeload 压缩包与只读 Git 克隆收拢到自己的域名下，支持单段 Range、短期令牌与基本防滥用。流量增长超出 Cloudflare Free 额度时直接迁移到 VPS，不再扩建本项目。

## 系统组成

| 组件 | 职责 |
|---|---|
| 单个 Cloudflare Worker（ES module） | 全部业务逻辑；构建产物 `dist/worker.js` 约 44 KiB，零运行时依赖，可直接在 Dashboard 粘贴 |
| Cloudflare KV Namespace（Binding `REPO_KV`） | 唯一持久化数据：仓库白名单 |
| Worker Variables / Secrets | 管理员认证、令牌签名、限流阈值、版本检查仓库等配置 |
| `/admin` Web 管理页面 | 浏览器原生 Basic Auth 登录，添加/删除白名单仓库、查看当前配置与 AI Agent 接入提示词 |

源码模块（9 个）：`src/index.js`（路由与下载入口）、`src/config.js`（配置）、`src/auth.js`（令牌与管理员认证）、`src/repos.js`（KV 白名单）、`src/limit.js`（进程内限流）、`src/proxy.js`（上游请求与路径校验）、`src/admin.js`（管理页）、`src/agent-prompt.js`（接入提示词生成）、`src/version.js`（Release 版本检查）、`src/response.js`（统一响应）。

## KV 仓库白名单

- **唯一权威来源**：KV Binding `REPO_KV`，固定 key `allowed_repos`（`src/repos.js` 的 `REPO_KV_KEY`）。
- **Value**：规范化 `owner/repo` 字符串的 JSON 数组，例如 `["bobvane/cf-oug","bobvane/hongguo-tv"]`（小写、去重、排序）。
- **输入规范**：管理页只接受 `https://github.com/{owner}/{repo}`（可选末尾 `/`）；拒绝非 GitHub 主机、HTTP、查询参数、片段、额外路径、点段、空格、百分号与非法字符。
- **失败安全**：KV 未绑定、读取异常或 stored JSON 格式非法时，所有下载与管理操作默认拒绝并返回清晰错误，绝不放宽白名单、绝不静默覆盖原有配置；写入失败返回 503 并清除本地缓存。
- **短缓存**：`REPO_CACHE_TTL_MS = 5000`（5 秒），只缓存成功读取结果；管理员增删成功时立即同步当前 isolate 缓存，其他 isolate 最多 5 秒收敛。

## 配置

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `REPO_KV` | KV Binding | 是 | 绑定保存白名单的 KV Namespace |
| `TOKEN_SECRET` | Secret | 是 | ≥32 字节随机串，签发 HMAC-SHA256 短期令牌 |
| `ADMIN_PASSWORD_HASH` | Secret | 是（管理页） | 管理员密码 PBKDF2-SHA256 哈希；未设置时 `/admin` 返回 503 |
| `ADMIN_USERNAME` | Variable | 否 | 管理员登录用户名，默认 `admin`；Basic Auth 用户名须与之完全一致 |
| `RATE_LIMIT_PER_MIN` | Variable | 否 | 单 IP 每分钟上限，默认 `60` |
| `RATE_LIMIT_PER_HOUR` | Variable | 否 | 单 IP 每小时上限，默认 `600` |
| `DOWNLOAD_DAILY_BYTE_BUDGET` | Variable | 否 | 每日字节预算，默认 `5368709120`（5 GiB） |
| `VERSION_REPO` | Variable | 否 | 版本检查读取的 GitHub 仓库，默认 `bobvane/cf-oug` |
| `GITHUB_TOKEN` | Secret | 否 | 可选 GitHub PAT，提高上游请求余量 |

管理员密码哈希格式：`pbkdf2$<迭代次数>$<base64url(salt)>$<base64url(32字节密钥)>`，由部署教程中的单行命令生成。

## 接口与令牌范围

- `GET /healthz`：`ok`，不鉴权、不限流。
- `GET /v1/status`：公开只读 JSON（协议版本、当前限制），不暴露白名单。
- `POST /v1/auth/token`：先按 KV 白名单校验 scope 中的仓库，再签发 **15 分钟** HMAC 短期令牌；单 IP 20 次/小时。
  - **Release 附件下载**：必须使用与资产精确匹配的 `{"scope":"asset:owner/repo/<原始tag>/<asset>"}`。
  - **Raw / Codeload / 只读 Git**：使用 `{"scope":"repo:owner/repo"}`。
  - scope 中的 tag 用**原始版本号**（如 `v0.9.7`），只有下载 URL 路径中的 `{b64u(tag)}` 用 UTF-8 base64url 无填充编码（如 `djAuOS43`）。`repo:` 范围令牌不能下载 Release 附件（403 `AUTH_INVALID_SCOPE`），这是最小权限设计。
- `GET /admin`：浏览器原生 Basic Auth；双栏工作台（左栏：添加仓库 / AI Agent 接入提示词 / 当前限制配置；右栏：允许加速的仓库列表 + 滚动；窄屏自动单栏），奶白鸡蛋壳配色、整体居中。POST 写操作同时校验同源（`Origin` / `Sec-Fetch-Site`）。
  - `POST /admin/repos`：添加仓库（表单或 JSON）。
  - `POST /admin/repos/delete`：删除仓库（表单或 JSON）。
  - `GET /admin/repos`：JSON 列出当前白名单。
  - 标题显示当前版本 `v<APP_VERSION>`；每次打开页面读取 `VERSION_REPO` 的 `releases/latest`（60 秒短缓存），若存在更高 Release tag，版本号旁显示红点并可点击跳转。

## 下载代理

统一入口 `/gh/...`，覆盖：
- Release 附件：`GET/HEAD /gh/{owner}/{repo}/releases/download/{b64u(tag)}/{asset}`
- Raw 文件：`GET/HEAD /gh/{owner}/{repo}/raw/{b64u(ref)}/{path}`
- Codeload 压缩包：`GET/HEAD /gh/{owner}/{repo}/archive/refs/{heads|tags}/{b64u(ref)}.{zip|tar.gz}`（不支持 Range）
- 只读 Git：`/gh/{owner}/{repo}.git/...`（`git-upload-pack`，禁止 push）

安全与传输规则：
1. 所有下载入口统一经 `store.has(owner, repo)` 读取 KV 白名单，异常默认拒绝。
2. Bearer 令牌校验：`asset:` 精确匹配，或 `repo:` 匹配 Raw/Codeload/Git 的预期 scope。
3. 路径段一次解码，拒绝 `.`/`..`/残留 `%XX`/控制字符/反斜杠；base64url 解码后逐段复用同一校验。
4. 单 IP 频率与每日字节近似限流；上游 HEAD 预检用于前置 416 与字节预占。
5. 精确 HTTPS 上游主机白名单（`src/config.js` 的 `UPSTREAM_HOSTS`），`redirect: 'manual'` 最多 5 跳，签名资产主机仅允许来自已授权 Release 下载链；隐藏 `Location` 与签名参数。
6. 单段 Range 透传、206 校验 `Content-Range`、416；流式转发，不整包缓冲。
7. 统一 JSON 错误响应（400/401/403/404/416/429/502/503）。

## 版本规则

从 `v0.1.0` 开始，逢 9 进 1 位：`0.1.0 → … → 0.1.9 → 0.2.0 → … → 0.9.9 → 1.0.0`。每次发版同步更新 `src/config.js` 的 `APP_VERSION`、`package.json` 版本、`dist/worker.js`，并在 `bobvane/cf-oug` 创建对应 Release tag 与 Release 说明；管理页据此显示版本与升级红点。

## 已知边界

- **限流与字节预算是进程内近似值**：计数只存在于当前 Worker isolate 内存，无法跨 isolate 全局精确计量，也不能保证先于 Cloudflare Free 账户额度（目前 100,000 请求/天/账户，超限返回 Error 1027）耗尽触发。请保留 Cloudflare Dashboard 用量监控，并建议配置 WAF 速率规则作为前置保护。
- **KV 一致性**：白名单短缓存 5 秒，管理员操作后立即同步当前 isolate，其他 isolate 最多 5 秒收敛。
- **令牌边界**：短期 HMAC 令牌用于提高滥用成本，不证明客户端是官方 App；公开客户端无法隐藏永久密钥；`/v1/auth/token` 不校验终端用户身份，请只授权自己的仓库并不要公开传播域名。
- **平台政策**：Cloudflare 服务条款禁止以 Services 提供 VPN 或类似代理服务，并对不当负担与内容责任有要求；本项目为个人低流量、严格仓库白名单的下载中转，仍应控制白名单范围、流量与传播范围，并留意 Workers Free 计划限制。
