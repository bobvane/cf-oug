# CF-OUG — Cloudflare 开源软件更新加速网关

CF-OUG（Cloudflare Open Update Gateway）是一个运行在 **Cloudflare Workers + D1** 上的只读更新与下载加速网关。它只允许管理员明确授权的 GitHub 公开仓库通过，为客户端提供统一的更新检查、Release 附件下载、Raw 文件、Codeload 压缩包以及只读 Git 克隆通道。

面向个人开发者与小型开源项目：可以把 GitHub 更新源统一收到自己的域名下，用 Cloudflare 免费额度承担访问与限流保护，客户端升级时只需更换更新地址，不必改动业务逻辑。

## 主要功能

- **统一客户端协议**：`/v1/status` 查看服务状态；`/v1/auth/token` 申请短期范围令牌；`/v1/update` 返回版本、`downloadUrl`、`sha256` 等更新信息。
- **仓库白名单**：只允许管理员在面板中启用的 `owner/repo`，不提供任意 GitHub URL 代理，禁止 Git 推送（`git-receive-pack`）。
- **下载与断点续传**：Release 附件 / APK、Raw 文件支持单段 `Range`（206/416）、`If-Range`（强 ETag 或与 `Last-Modified` 精确相等）、`If-None-Match` / `If-Modified-Since`（304）；Codeload ZIP/TAR.GZ 不承诺断点续传。
- **只读 Git 加速**：支持 `git-upload-pack` 克隆/拉取；未知长度流式传输，初始预占 32 MiB，按心跳追加。
- **动态授权与滥用门槛**：HMAC 签名的短期令牌（5–15 分钟）配合 IP/令牌/并发/日额度限流；公开客户端无法隐藏永久密钥，因此这套机制用于提高滥用成本、保护免费额度，**不是官方客户端身份认证**。
- **缓存与预算保护**：仅缓存完整 200 响应，Range 由 Cache API 切片；D1 写行按实际 UTC 写入日独立记账、下载字节按预占日记账，达到保守阈值时 fail-closed 拒绝新下载。
- **Web 管理面板**：密码登录、`__Host-` 安全 Cookie、CSRF 校验；仪表盘、仓库白名单、下载保护设置、更新清单、访问日志、维护操作、一键复制「AI Agent 接入指南」。

## 运行环境与费用

- **Cloudflare 账号**：Workers Free 与 D1 Free 即可用于测试与验证；不需要购买 Workers Paid 或额外存储。
- **域名与 DNS**：需要拥有一个已在 Cloudflare 接入（Active Zone）的域名，并为服务绑定 Custom Domain（本项目预定域名为 `gh.bobvane.top`）。域名本身的注册费用与 Cloudflare 无关。
- **Free 计划主要限制**：Workers Free 100,000 请求/天（账户共享，UTC 00:00 重置）、约 10 ms CPU/请求、50 次外部子请求/请求；D1 Free 5,000,000 读行/天、100,000 写行/天、单库 500 MB；无实时账户额度 API。
- 初始内部预算（20,000 准入请求/天、50,000 D1 写行估算/天、5 GiB 出站字节/天）均为**初始保守建议，不是已验证的安全阈值**，需要在真实环境复核。

## 当前状态（请先阅读）

- 已完成一次性开发，本地统一编译与完整测试通过（35/35，使用真实 `workerd` / D1 / Cache API）。
- 冻结架构：`docs/ARCHITECTURE.md` v1.25（提交 `6f752ba`）。
- **尚未完成独立非生产 Cloudflare 平台计量门禁验证**：失败 batch 在 Cloudflare 平台上是否消耗 Rows written、40,000 行缓冲假设是否成立、PBKDF2 100,000 次迭代在 Free 计划 CPU 限制下是否可用，均需在独立非生产 Worker/D1 环境实测。
- **因此本项目目前属于待验证版本，不应直接用于生产环境，也不应宣称已经具备生产环境额度保护能力。**

## 部署与验证教程

- **首次部署 D1 数据库（推荐，纯网页五步操作）**：**[docs/D1-DASHBOARD-SETUP.md](docs/D1-DASHBOARD-SETUP.md)** —— 不需要安装 Node.js、npm、Wrangler 或命令行，只需打开 GitHub 与 Cloudflare Dashboard，依次执行 5 个独立纯 SQL 文件。
- **完整逐步部署教程**：**[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** —— 包含准备、D1、Worker、Binding、Secrets、域名与 WAF、首次验证、日常维护、常见问题。

## 本地开发与构建

需要 Node.js 24（或兼容版本）：

```bash
npm ci
npm test          # 35 项测试
npm run build     # 生成 dist/worker.js（Dashboard 粘贴用单文件产物）
npm run hash-password -- '<至少 12 位的强密码>'   # 生成管理员密码哈希
```

## 更新、维护与常见问题

- 架构与预算口径：`docs/ARCHITECTURE.md`、`docs/PLAN.md`、`docs/PREMISE.md`
- 部署、初始化、更新与故障处理：`docs/DEPLOYMENT.md`
- 客户端接入规范：管理面板底部「AI Agent 接入指南」，或源码 `src/protocol/agent-guide.js`
- 项目不提供用户注册、多租户、私有仓库、任意 URL 代理、Git LFS 或微服务拆分（见架构 §11）。

## 声明

本仓库仅保存项目代码与文档，不包含任何真实密钥、管理员密码或生产数据库内容。生产部署与域名绑定由项目所有者自行操作。
