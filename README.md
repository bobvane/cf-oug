# CF-OUG — 个人 GitHub 下载加速 Worker

CF-OUG 运行在 **Cloudflare Workers + Cloudflare KV** 上，把管理员授权的公开 GitHub 仓库的 Release 附件、Raw 文件、Codeload 压缩包和只读 Git 克隆统一放在自己的域名下，提供 Range 断点续传、短期令牌与基本防滥用能力。

部署完成后，仓库白名单直接在 Web 管理页面 `/admin` 里填写 GitHub 仓库地址即可增删，全程不需要碰数据库或命令行。适合个人低流量使用；如果 TV App 后来受欢迎、免费额度不够，直接迁移到 VPS，不再扩建本项目。

## 主要功能

- **Web 管理页面 `/admin`**：奶白鸡蛋壳配色的双栏工作台，浏览器原生 Basic Auth 登录；标题显示当前版本并检查原仓库 Releases（有升级显示红点）；左栏添加仓库、AI Agent 接入提示词（一键复制）、当前限制配置，右栏允许加速的仓库列表与删除
- **KV 持久化白名单**：Cloudflare KV 单 key 保存 `owner/repo` 数组，读写失败默认拒绝，短缓存 5 秒
- **四类下载**：Release 附件 / APK、Raw 文件、Codeload ZIP/TAR.GZ、只读 Git 克隆（禁止 push）
- **断点续传**：单段 Range（206/416）、条件请求、流式转发，不整包缓冲
- **安全边界**：精确上游主机白名单、逐跳重定向校验、路径穿越防护、15 分钟 HMAC 短期令牌、单 IP 频率与每日字节近似限流
- **运行信息**：`/healthz` 健康检查、`/v1/status` 状态、统一 JSON 错误响应

## 快速部署（约 5 分钟）

详细步骤见 **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**。概要：

1. **Fork** 本仓库到自己的 GitHub 账号。
2. Cloudflare Dashboard → **Workers & Pages** → **Create Worker**，创建后进入 **Edit code**。
3. 复制本仓库 **`dist/worker.js`**（约 44 KiB，已编译、零依赖）全部内容粘贴到在线编辑器，点击 **Save and Deploy**。
4. 创建 **KV Namespace**（如 `cf-oug-repos`），回到 Worker → **Settings** → **Variables & Secrets** → **Bindings** 添加 KV 绑定，变量名必须为 **`REPO_KV`**。
5. 配置 Secrets / Variables：
   - `TOKEN_SECRET`（Secret）：至少 32 位随机字符串
   - `ADMIN_PASSWORD_HASH`（Secret）：管理员密码哈希，生成命令见部署教程
   - `ADMIN_USERNAME`（Variable，可选）：管理页面登录用户名，默认 `admin`
   - 限流与字节预算均有默认值，可不填
6. 打开 `https://<你的地址>/admin`，浏览器弹出原生登录框，填写 `ADMIN_USERNAME`（默认 `admin`）与管理员密码；在输入框填写 `https://github.com/owner/repo` 添加白名单即可开始使用。

**不需要**安装 Node.js/npm/Wrangler、创建数据库表或执行任何初始化命令。

## 客户端接口

| 接口 | 说明 |
|---|---|
| `GET /healthz` | 返回 `ok` |
| `GET /v1/status` | 返回协议版本与当前限制 |
| `POST /v1/auth/token` | `{"scope":"asset:owner/repo/<原始tag>/<asset>"}` 或 `{"scope":"repo:owner/repo"}`，按 KV 白名单校验后返回 15 分钟令牌 |
| `GET/HEAD /gh/{o}/{r}/releases/download/{b64u(tag)}/{asset}` | Release 附件下载，需匹配的 `asset:` 令牌 |
| `GET/HEAD /gh/{o}/{r}/raw/{b64u(ref)}/{path}` | Raw 文件，需 `repo:` 令牌 |
| `GET/HEAD /gh/{o}/{r}/archive/refs/{heads\|tags}/{b64u(ref)}.{zip\|tar.gz}` | Codeload 压缩包（不支持 Range），需 `repo:` 令牌 |
| `GET/POST /gh/{o}/{r}.git/...` | 只读 Git（`git-upload-pack`），禁止 push，需 `repo:` 令牌 |
| `GET /admin` | Basic Auth 仓库管理页面（双栏工作台，版本读取 Releases，有升级显示红点） |

`b64u(tag)` 是 UTF-8 base64url 编码（无填充），例如 `v0.9.7` → `djAuOS43`。注意：**令牌 scope 中用原始版本号**（如 `v0.9.7`），只有下载路径里用编码后的 `djAuOS43`；`repo:` 令牌不能用于 Release 附件下载。

## 版本规则

从 `v0.1.0` 开始，**逢 9 进 1 位**（`0.1.0 → … → 0.1.9 → 0.2.0 → … → 0.9.9 → 1.0.0`）。每次发版同步更新 `src/config.js` 的 `APP_VERSION`、`package.json`、`dist/worker.js`，并在 `bobvane/cf-oug` 创建对应 Release tag 与 Release 说明；管理页面据此显示版本与升级红点。

## 诚实边界

- KV 只保存仓库白名单，不承担精确计量或事务；KV 读取失败时下载默认拒绝，不放宽权限。
- 白名单短缓存 5 秒：管理员增删后立即同步当前 isolate 缓存，其他 isolate 最多 5 秒收敛。
- **限流与字节预算只在当前 Worker isolate 内存中近似生效**，无法跨 isolate 全局精确计量，也不能保证先于 Cloudflare Free 账户额度耗尽触发。请保留 Cloudflare Dashboard 用量监控，并建议配置一条 WAF 速率规则作为前置防护。
- 动态令牌用于提高滥用成本，不证明客户端是官方 App；`/v1/auth/token` 不校验终端用户身份，请只授权自己的仓库，不要公开传播服务域名。
- 请留意 Cloudflare 服务条款与 Workers Free 计划限制（详见 `docs/ARCHITECTURE.md`）。

## 本地开发与构建

```bash
npm ci
npm test          # 11 项测试（真实 workerd + KV + MockAgent 上游）
npm run build     # 重新生成 dist/worker.js
```

## 文档

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 当前架构与接口契约
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — 面向普通用户的 Cloudflare 部署教程
- [docs/PLAN.md](docs/PLAN.md) — 项目范围、非目标与版本规划
