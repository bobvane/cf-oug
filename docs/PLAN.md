# CF-OUG 开发计划（v2.1：KV 仓库管理）

## 目标

在极简版 CF-OUG 基础上增加 Web 管理面板的 GitHub 仓库白名单管理：用户部署后打开 `/admin`，填写完整 GitHub 仓库地址即可添加/删除白名单，无需再改 Cloudflare Variables。

## 约束

- 不恢复 D1、SQL、数据库迁移或事务预占；不引入第三方运行时依赖。
- 单 Worker，构建产物 `dist/worker.js` 可直接粘贴 Dashboard。
- 使用 Cloudflare KV 仅保存仓库白名单（单 key `allowed_repos`），不作计量或事务用途。
- 不部署生产环境，不修改 Cloudflare 生产配置。

## 实施范围

1. 新增 `src/repos.js`：KV 读写、URL 规范化与严格校验、5 秒短缓存 + 写后失效、失败默认拒绝。
2. 新增 `src/admin.js`：`/admin` 页面（列表、添加表单、删除按钮）、原生 Basic Auth、同源检查、清晰错误提示。
3. 修改 `src/index.js` 与 `src/config.js`：移除 `ALLOWED_REPOS`，所有下载入口与令牌签发统一读取 KV 白名单。
4. 更新测试：覆盖空列表拒绝、添加/删除、未授权拒绝、非法地址、重复添加、KV 读写失败、所有下载类型一致性与缓存一致性。
5. 更新 README、架构、计划与部署教程：创建 KV Namespace、绑定 `REPO_KV`、配置管理员密码、通过 Web 页面管理仓库。
6. 构建、全量测试、提交并推送原仓库 `main`。

## 非关键选择

- 管理员认证保留浏览器原生 Basic Auth（弹窗输入 `ADMIN_USERNAME` 指定的用户名，默认 `admin`，密码对应 `ADMIN_PASSWORD_HASH`），不引入页面内登录表单、Session、Cookie 或 CSRF Token；写操作仅做轻量同源检查。
- 管理页面采用奶白鸡蛋壳配色（`#F4EFE6` 背景、深色文字），便于阅读。
- KV 读取短缓存 5 秒，管理写操作立即同步当前 isolate 缓存；跨 isolate 最多 5 秒收敛，失败不放宽权限。
