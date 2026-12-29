# CF-OUG 项目范围与规划

## 当前范围

一个单文件 Cloudflare Worker + 一个 Cloudflare KV Namespace 组成的个人 GitHub 下载加速网关，面向低流量自用场景。

- **持久化**：仅仓库白名单（`REPO_KV` → `allowed_repos` → 规范化 `owner/repo` JSON 数组）。
- **管理**：`/admin` Web 页面（浏览器原生 Basic Auth、`ADMIN_USERNAME` + `ADMIN_PASSWORD_HASH`），可增删仓库、查看当前限制配置、复制 AI Agent 接入提示词、查看版本与升级红点。
- **下载**：Release 附件、Raw、Codeload 压缩包、只读 Git；统一 KV 白名单校验、15 分钟短期令牌、Range 206/416、流式转发。
- **保护**：单 IP 频率与每日字节近似限流、精确上游主机白名单、路径穿越防护、同源写检查、失败默认拒绝。
- **交付**：`dist/worker.js` 单文件，零运行时依赖，可直接粘贴 Cloudflare Dashboard 部署。

## 非目标

- 不为未来大规模流量提前设计企业级架构；流量超出 Cloudflare Free 额度时直接迁移到 VPS。
- 不做精确跨 isolate 的全局配额计量；内部限流仅作为保守近似保护，仍以 Cloudflare Dashboard 用量监控为准。
- 不引入页面内登录表单、会话表、多层权限体系或复杂配置迁移。
- 不提供任意 GitHub URL 代理，只放行管理员明确加入白名单的仓库。

## 版本规划

- 从 `v0.1.0` 起，**逢 9 进 1 位**（`0.1.0 → … → 0.1.9 → 0.2.0 → … → 0.9.9 → 1.0.0`）。
- 每次发布同步更新 `src/config.js` 的 `APP_VERSION`、`package.json`、`dist/worker.js`，并在 `bobvane/cf-oug` 创建对应 Release tag 与 Release 说明。
- 管理页通过 `VERSION_REPO`（默认 `bobvane/cf-oug`）的 `releases/latest` 检查升级并显示红点。

## 质量基线

- 自动化测试使用真实 `workerd` + Miniflare KV + MockAgent 上游，覆盖白名单默认拒绝、增删仓库、未授权拒绝、非法地址、重复添加、KV 读写失败、令牌范围、Range/重定向/路径安全、版本检查与页面结构（共 11 项）。
- 每次发版执行 `npm run build` 与 `npm test`，并核对 `dist/worker.js` 与源码一致。
