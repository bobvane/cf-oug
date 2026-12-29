# CF-OUG 架构（v2.1：KV 持久化仓库白名单）

## 定位

个人低流量 GitHub 下载加速 Worker。流量增长超出 Cloudflare Free 额度时直接迁移到 VPS，不再扩建本项目。

## 设计决策

| 项目 | 决策 |
|---|---|
| 数据库 | **无 D1、无 SQL、无迁移、无写入账本、无事务预占** |
| 仓库白名单 | **Cloudflare KV（Binding `REPO_KV`）唯一权威**；单 key `allowed_repos`，Value 为规范化 `owner/repo` 字符串 JSON 数组 |
| 配置来源 | 其余配置来自 Worker Variables / Secrets（`TOKEN_SECRET`、`ADMIN_PASSWORD_HASH`、限流阈值等） |
| 管理界面 | `/admin` Web 页面，可查看/添加/删除仓库；浏览器原生 Basic Auth，无 Session / Cookie / CSRF Token |
| 代码形态 | 单 Worker，ES module，零运行时依赖，构建产物 `dist/worker.js` 约 31 KiB |
| 文件结构 | `src/` 8 个文件（`index`、`config`、`auth`、`limit`、`proxy`、`repos`、`admin`、`response`） |

## 为什么用 KV 而不是 D1

- 需求只是持久化一个很小的仓库名列表，KV 的键值读写足够，无需 SQL、建表、迁移或事务。
- 部署只需创建一个 KV Namespace 并绑定，普通用户不用接触数据库概念。
- KV 不承担精确配额计量或事务，预算/限流仍是 isolate 内近似值（见下文）。

## KV 数据结构与安全边界

- Key：`allowed_repos`（`src/repos.js` 中 `REPO_KV_KEY`）。
- Value：`["bobvane/cf-oug","bobvane/hongguo-tv"]`（小写规范化、去重、排序）。
- 输入仅接受 `https://github.com/{owner}/{repo}`（可选末尾 `/`），拒绝非 GitHub 主机、HTTP、查询参数、片段、额外路径、点段与非法字符。
- 读取失败、格式无效或 `REPO_KV` 未绑定时**默认拒绝所有下载**，不放宽白名单，不静默覆盖原有配置。
- 写入失败向管理员返回明确错误（503），缓存失效，不改变已有白名单。
- 短缓存：5 秒（`REPO_CACHE_TTL_MS`），仅缓存成功读取结果；管理员增删成功时**立即同步更新当前 isolate 缓存**；其他 isolate 最多 5 秒收敛。缓存永不因错误而放宽权限。

## 配置（Variables / Secrets）

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `REPO_KV` | KV Binding | 是 | 绑定 KV Namespace，保存仓库白名单 |
| `TOKEN_SECRET` | Secret | 是 | ≥32 字节随机串，签发 HMAC 短期令牌 |
| `ADMIN_USERNAME` | Variable | 否 | 管理员登录用户名，默认 `admin` |
| `VERSION_REPO` | Variable | 否 | 版本检查读取的 GitHub 仓库，默认 `bobvane/cf-oug` |
| `ADMIN_PASSWORD_HASH` | Secret | 是（管理页面） | 管理员 Basic Auth 的 PBKDF2 哈希；未设置则 `/admin` 返回 503 |
| `RATE_LIMIT_PER_MIN` | Variable | 否 | 单 IP 每分钟上限，默认 60 |
| `RATE_LIMIT_PER_HOUR` | Variable | 否 | 单 IP 每小时上限，默认 600 |
| `DOWNLOAD_DAILY_BYTE_BUDGET` | Variable | 否 | 每日字节预算，默认 5368709120（5 GiB） |
| `GITHUB_TOKEN` | Secret | 否 | 可选 GitHub PAT，提高上游限流余量 |

`ALLOWED_REPOS` 已彻底移除，KV 是仓库白名单唯一来源。

## 接口与流程

- `GET /healthz`：`ok`，不鉴权、不限流。
- `GET /v1/status`：公开只读 JSON（协议版本、当前限制），不暴露白名单。
- `POST /v1/auth/token`：`{"scope":"repo:owner/repo"}` 或 `{"scope":"asset:owner/repo/tag/asset"}`，按 KV 白名单校验后签发 15 分钟 HMAC-SHA256 令牌；单 IP 20 次/小时。
- `GET /admin`：浏览器原生 Basic Auth；展示仓库列表、添加表单、删除按钮与当前限制配置（配置值与 KV 白名单数量，不展示无全局意义的 isolate 内存计数）；POST 写操作同时校验同源（`Origin` / `Sec-Fetch-Site`）。页面采用奶白鸡蛋壳配色的双栏工作台（左栏添加仓库 / AI Agent 接入提示词 / 当前限制配置，右栏允许加速的仓库列表并带滚动，窄屏自动单栏），整体居中；标题显示当前版本 `v<APP_VERSION>`，每次打开页面读取原仓库 `releases/latest`（60 秒短缓存），若有更高版本则在版本号旁显示红色圆点并可点击跳转 Release；后续每个版本须在 `bobvane/cf-oug` 发布对应 Release tag；版本从 `v0.1.0` 开始，逢 9 进 1 位（`0.1.9 → 0.2.0`，`0.9.9 → 1.0.0`）。
  - `POST /admin/repos`：添加仓库（表单或 JSON）。
  - `POST /admin/repos/delete`：删除仓库（表单或 JSON）。
  - `GET /admin/repos`：JSON 列出当前白名单。
- `/gh/...` 代理：Release 附件、Raw、Codeload（ZIP/TAR.GZ）、只读 Git（`git-upload-pack`）。
  - 所有下载入口统一经 `store.has(owner, repo)` 读取 KV 白名单，异常默认拒绝。
  - 路径段一次解码 + 拒绝 `.`/`..`/残留 `%XX`/控制字符/反斜杠；base64url 解码后逐段复用同一校验。
  - 单 IP 频率与每日字节近似限流；上游 HEAD 预检用于前置 416 与字节预占。
  - 精确 HTTPS 主机白名单，`redirect: 'manual'` 最多 5 跳，签名资产主机仅允许来自已授权 Release 下载链；隐藏 `Location` 与签名参数。
  - 单段 Range 透传、206 校验 `Content-Range`、416；流式转发不整包缓冲。
  - 统一 JSON 错误响应（400/401/403/404/416/429/502/503）。

## 诚实边界

无数据库指无 SQL/事务数据库；KV 仅存白名单。限流计数与字节预算只在当前 Worker isolate 内存中近似生效，无法跨 isolate 全局精确计量，也不能保证先于 Cloudflare Free 账户额度耗尽触发。请保留 Cloudflare Dashboard 用量监控，并建议配置一条 WAF 速率规则作为前置防护。

动态令牌用于提高滥用成本，不证明客户端是官方 App。管理员 `/admin` 采用浏览器原生 Basic Auth（浏览器弹窗输入 `ADMIN_USERNAME` 指定的用户名与管理员密码，默认用户名 `admin`），没有页面内登录表单，也没有复杂 Session/Cookie/CSRF 系统；页面为奶白鸡蛋壳配色。

## 明确不做

D1、SQL、迁移、预算账本/事务预占、复杂 Session/Cookie/CSRF、多层权限、更新清单数据库、缓存统计、Tier B/C、高并发优化。
