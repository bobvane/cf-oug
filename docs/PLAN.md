# CF-OUG 开发计划（v2 极简版）

## 目标

一次性重建为个人低流量 GitHub 下载加速 Worker：简单部署、简单配置、简单维护、必要安全保护、最少代码与依赖。

## 约束

- 不使用 D1 或任何数据库；配置全部来自 Worker Variables / Secrets。
- 单 Worker、零运行时依赖，Dashboard 粘贴 `dist/worker.js` 即可部署。
- 用户无需执行 SQL、初始化管理员记录或复杂构建命令。
- 不部署生产环境，不修改 Cloudflare 生产配置。

## 实施范围（一次性完成）

1. 清空旧项目内容，保留原本地目录与原 GitHub 仓库。
2. 编写极简架构与代码：白名单、短期令牌、路径校验、重定向与 Range、近似限流与字节预算、健康检查、`/admin` 只读状态页、清晰错误响应。
3. 编写自动化测试（真实 `workerd` + MockAgent 上游），覆盖核心路径与拒绝路径。
4. 统一构建 `dist/worker.js`，运行完整测试并核对产物。
5. 编写 README 与 Cloudflare 部署教程，确保 Fork → 创建 Worker → 部署 → 配置少量变量 → 使用即可完成。
6. 提交并推送到原仓库 `bobvane/cf-oug` 的 `main` 分支。

## 非关键选择

- 动态授权保留 15 分钟 HMAC 令牌（公开客户端不内置永久密钥），不引入设备注册或复杂指纹。
- 管理员认证用 HTTP Basic Auth + 可选 `ADMIN_PASSWORD_HASH`，无 Session/Cookie/CSRF；`/admin` 仅只读，避免状态变更型 CSRF 风险。
- 限流与字节预算为 isolate 内近似值，并明确写入架构与 README。
