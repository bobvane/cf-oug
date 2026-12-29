# CF-OUG — 极简个人 GitHub 下载加速 Worker

CF-OUG 是一个跑在 **Cloudflare Workers** 上的个人 GitHub 下载加速网关：把允许的仓库 Release 附件、Raw 文件、Codeload 压缩包和只读 Git 克隆统一放在自己的域名下，支持 Range 断点续传和基本防滥用。

**没有 D1、没有 SQL、没有数据库迁移**。仓库白名单持久化在一个 Cloudflare KV Namespace 中，部署后直接打开 Web 管理页面填写 GitHub 仓库地址即可添加或删除，不需要再修改 Cloudflare Variables。适合个人低流量使用；如果 TV App 后来受欢迎、免费额度不够，直接迁移到 VPS，不再扩建本项目。

## 功能

- **Web 管理页面 `/admin`**：奶白鸡蛋壳配色、整体居中；浏览器原生 Basic Auth 登录，标题显示当前版本并每次打开检查原仓库 Releases（有新版本显示红点）；填写 `https://github.com/owner/repo` 添加或一键删除白名单
- Cloudflare KV 持久化仓库白名单（唯一权威，读写失败默认拒绝）
- Release 附件 / APK、Raw 文件、Codeload ZIP/TAR.GZ、只读 Git 克隆
- 单段 Range（206/416）、条件请求与流式转发（不整包缓冲）
- 逐跳重定向校验与精确上游主机白名单，隐藏签名参数
- 短期 HMAC 令牌（15 分钟）+ 单 IP 频率限制 + 每日字节预算（近似）
- `/healthz` 健康检查、`/v1/status` 状态、统一 JSON 错误响应

## 快速部署（约 5 分钟）

详细步骤见 **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**。概要：

1. **Fork** 本仓库到自己的 GitHub 账号。
2. 打开 Cloudflare Dashboard → **Workers & Pages** → **Create Worker**，创建后进入 **Edit code**。
3. 打开本仓库的 **`dist/worker.js`**（约 31 KiB，已编译、零依赖），复制全部内容粘贴到在线编辑器，点击 **Save and Deploy**。
4. 创建 **KV Namespace**（例如 `cf-oug-repos`），回到 Worker → **Settings** → **Variables & Secrets** → **Bindings** 添加 KV 绑定，变量名必须为 **`REPO_KV`**。
5. 在 Variables / Secrets 中配置：
   - `TOKEN_SECRET`（Secret）：至少 32 位随机字符串
   - `ADMIN_USERNAME`（Variable，可选）：管理页面登录用户名，默认 `admin`
   - `ADMIN_PASSWORD_HASH`（Secret）：管理员密码哈希，生成命令见部署教程
   - 其余 `RATE_LIMIT_PER_MIN`、`RATE_LIMIT_PER_HOUR`、`DOWNLOAD_DAILY_BYTE_BUDGET` 均有默认值，可不填
6. 打开 `https://<你的地址>/admin`（浏览器原生 Basic Auth 弹窗，用户名填 `ADMIN_USERNAME`，默认 `admin`，密码为管理员密码），填写 `https://github.com/owner/repo` 添加白名单即可开始使用。

**不需要**创建 D1 数据库、执行 SQL、初始化管理员表或安装 Node.js/npm/Wrangler。

## 客户端接口

| 接口 | 说明 |
|---|---|
| `GET /healthz` | 返回 `ok` |
| `GET /v1/status` | 返回协议版本、当前限制 |
| `POST /v1/auth/token` | `{"scope":"repo:owner/repo"}` 或 `{"scope":"asset:owner/repo/tag/asset"}`，按 KV 白名单校验后返回 15 分钟令牌 |
| `GET/HEAD /gh/{o}/{r}/releases/download/{b64u(tag)}/{asset}` | Release 附件下载，需 Bearer 令牌 |
| `GET/HEAD /gh/{o}/{r}/raw/{b64u(ref)}/{path}` | Raw 文件 |
| `GET/HEAD /gh/{o}/{r}/archive/refs/{heads\|tags}/{b64u(ref)}.{zip\|tar.gz}` | Codeload 压缩包（不支持 Range） |
| `GET/POST /gh/{o}/{r}.git/...` | 只读 Git（`git-upload-pack`），禁止 push |
| `GET /admin` | Basic Auth 仓库管理页面（奶白鸡蛋壳居中布局；版本读取 Releases，有升级显示红点；用户名由 `ADMIN_USERNAME` 指定） |

`b64u(tag)` 是 UTF-8 base64url 编码（无填充），例如 `v1.0.0` → `djEuMC4w`。

## 版本规则

从 `v0.1.0` 开始，**逢 9 进 1 位**（`0.1.0 → 0.1.1 → … → 0.1.9 → 0.2.0 → … → 0.9.9 → 1.0.0`）。每次发布都在原仓库 `bobvane/cf-oug` 创建对应 Release tag，并同步更新 `src/config.js` 的 `APP_VERSION`、`package.json` 与 `dist/worker.js`；管理页面据此显示版本与升级红点。

## 诚实边界

- KV 只保存仓库白名单，不承担精确计量或事务；KV 读取失败时下载默认拒绝，不放宽权限。
- 白名单短缓存 5 秒：管理员增删后立即同步当前 isolate 缓存，其他 isolate 最多 5 秒收敛。
- **限流与字节预算只在当前 Worker isolate 内存中近似生效**，无法跨 isolate 全局精确计量，也不能保证先于 Cloudflare Free 账户额度耗尽触发。请保留 Cloudflare Dashboard 用量监控，并建议配置一条 WAF 速率规则作为前置防护。
- 动态令牌用于提高滥用成本，不证明客户端是官方 App；公开客户端无法隐藏永久密钥。

## 本地开发与构建

```bash
npm ci
npm test          # 8 项测试（真实 workerd + KV + MockAgent 上游）
npm run build     # 重新生成 dist/worker.js
```
