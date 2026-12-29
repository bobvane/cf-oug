# CF-OUG Cloudflare 部署教程（v2.1 KV 版）

按本教程操作，**不需要安装 Node.js、npm、Wrangler 或命令行工具，不需要创建数据库，不需要执行 SQL**。只需要浏览器、GitHub 和 Cloudflare Dashboard。部署完成后，仓库白名单直接在网页管理面板中维护。

> **为什么用 KV 而不是 D1？** 我们只需持久化一个很小的仓库名单，KV 的键值读写足够，无需建表、SQL 迁移或事务；部署只多一步「创建 KV Namespace 并绑定」，普通用户不用接触数据库概念。KV 只保存白名单，不承担精确配额计量。

---

## 1. Fork 仓库

1. 打开原仓库：https://github.com/bobvane/cf-oug
2. 点击右上角 **Fork**，选择自己的 GitHub 账号，等待创建完成。
3. 进入你 Fork 后的仓库，打开根目录下的 **`dist/worker.js`**，点击 **Raw**（原始文件）按钮，全选复制全部内容备用。

> `dist/worker.js` 是已编译好的单文件 Worker（约 31 KiB、零外部依赖），可直接粘贴到 Cloudflare Dashboard 运行。

---

## 2. 创建 Cloudflare Worker

1. 打开 https://dash.cloudflare.com/ 并登录。
2. 左侧进入 **Workers & Pages** → **Create** → **Create Worker**。
3. 填写 Worker 名称，例如 `cf-oug`，点击 **Deploy** 创建默认模板。
4. 进入该 Worker 详情页，点击 **Edit code**。
5. 全选删除默认 "Hello World" 代码，粘贴第 1 步复制的 `dist/worker.js` 全部内容。
6. 点击 **Save and Deploy**。看到部署成功即完成代码上线。

> 菜单文案以当前 Cloudflare Dashboard 实际界面为准。

---

## 3. 创建 KV Namespace 并绑定 `REPO_KV`

仓库白名单保存在 KV 中，绑定名称**必须**是 `REPO_KV`。

1. 在 Cloudflare Dashboard 左侧进入 **Workers & Pages** → **KV**（或 **Storage → KV**）。
2. 点击 **Create a namespace**（创建命名空间），名称填写例如 `cf-oug-repos`，点击创建。
3. 创建成功后，回到你的 Worker → **Settings** → **Variables & Secrets** → **Bindings**（绑定）区域。
4. 点击 **Add binding** → 选择 **KV namespace**。
5. **Variable name** 填写：`REPO_KV`（大小写完全一致）。
6. **KV namespace** 下拉框选择刚创建的 `cf-oug-repos`。
7. 点击 **Save and Deploy**。
8. **如何确认生效**：Bindings 列表中显示 `REPO_KV` → `cf-oug-repos`。未绑定时管理页会提示 `REPO_KV 未绑定；已默认拒绝所有仓库`。

---

## 4. 配置 Secrets 与可选 Variables

进入 Worker → **Settings** → **Variables & Secrets**，添加下列配置项。

### 必填 Secrets

| 名称 | 填写内容 |
|---|---|
| `TOKEN_SECRET` | 一段至少 32 位的随机字符串，用于签发短期令牌 |
| `ADMIN_USERNAME` | 管理员登录用户名（Variable，默认 `admin`）；Basic Auth 用户名必须与此一致 |
| `ADMIN_PASSWORD_HASH` | 管理员密码哈希，用于 `/admin` 登录；生成方法见下方 |

生成 `TOKEN_SECRET`（在密码管理器生成，或在有 Node.js 的电脑上执行）：

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

生成管理员密码哈希（把 `<你的强密码>` 换成自己的密码，至少 12 位）：

```bash
node -e "const c=require('node:crypto');const p=process.argv[1];const it=100000;const s=c.randomBytes(16);const k=c.pbkdf2Sync(p,s,it,32,'sha256');console.log('pbkdf2$'+it+'$'+s.toString('base64url')+'$'+k.toString('base64url'))" '<你的强密码>'
```

把输出整行 `pbkdf2$...` 填入 Secret `ADMIN_PASSWORD_HASH`。**不要把真实密钥或密码写进 GitHub 仓库或聊天记录。**

### 可选 Variables

| 名称 | 默认值 | 说明 |
|---|---|---|
| `RATE_LIMIT_PER_MIN` | `60` | 单 IP 每分钟请求上限 |
| `RATE_LIMIT_PER_HOUR` | `600` | 单 IP 每小时请求上限 |
| `DOWNLOAD_DAILY_BYTE_BUDGET` | `5368709120` | 每日字节预算（5 GiB） |
| `GITHUB_TOKEN` | 空 | 可选 Secret，GitHub PAT（公开仓库只读权限即可），提高上游请求余量 |

填完点击 **Save and Deploy**（如界面要求）。

> 旧版的 `ALLOWED_REPOS` 已移除，不需要也不再生效；仓库白名单完全由 KV 管理。

---

## 5. 打开 Web 管理页面添加仓库

1. 浏览器打开 `https://<你的地址>/admin`。
2. **浏览器会弹出原生登录框**（不是页面内的登录表单）：用户名填写 `ADMIN_USERNAME`（未设置则填 `admin`），密码填写第 4 步 `<你的强密码>`。用户名或密码不正确都会返回 401。
3. 进入管理页面后，在输入框中粘贴完整 GitHub 仓库地址：
   ```
   https://github.com/bobvane/hongguo-tv
   ```
4. 点击 **添加**。页面提示添加成功，列表中出现 `https://github.com/bobvane/hongguo-tv`。
5. 如需移除，点击该行右侧的 **删除** 按钮，列表即时刷新；KV 中的白名单同步更新。
6. 重复添加同一仓库会提示「已存在，未重复添加」；非 GitHub 地址、带查询参数/片段/额外路径的地址会被拒绝。

> 管理写操作需要管理员认证与同源请求；公开下载接口不能修改白名单。KV 读取失败时页面会显示明确错误，下载请求默认拒绝，不会放宽权限。

---

## 6. 绑定域名（可选）

1. 确认你的域名（如 `bobvane.top`）已添加到 Cloudflare 且状态为 **Active**。
2. Worker → **Settings** → **Domains & Routes** → **Custom domains** → **Add custom domain**，填写例如 `gh.bobvane.top`。
3. 按提示确认 DNS 记录并等待 Active。
4. 不绑定也可以先用 Cloudflare 自动分配的 `*.workers.dev` 地址测试。

建议同时在 Cloudflare **Security → WAF → Rate limiting rules** 添加一条针对 `http.host eq "<你的域名>"`、Characteristics `cf.colo.id, ip.src`、1 分钟 60 次、动作 Block 的规则作为前置保护（以你的计划实际可用字段为准）。

---

## 7. 验证是否可用

浏览器打开：

```
https://<你的地址>/healthz
```

看到 `ok` 即 Worker 正常。打开 `/v1/status` 应看到协议版本与当前限制 JSON。

测试令牌申请（换成你在管理页面添加的仓库）：

```bash
curl -s -X POST https://<你的地址>/v1/auth/token \
  -H 'content-type: application/json' \
  -d '{"scope":"repo:bobvane/hongguo-tv"}'
```

应返回 `{"token":"...","expires_in":900,"scope":"repo:bobvane/hongguo-tv"}`。若返回 403，说明该仓库不在 KV 白名单或尚未同步（最多 5 秒）。

---

## 8. 客户端如何下载

1. 先申请资产范围令牌：`{"scope":"asset:owner/repo/<原始tag>/<asset>"}`（注意 `scope` 中的 `tag` 用**原始版本号**，例如 `v0.9.7`，不编码；只有下载地址路径中的 `{b64u(tag)}` 才用 base64url 编码，如 `djAuOS43`）。Raw / Codeload / 只读 Git 则申请 `{"scope":"repo:owner/repo"}`。
2. 带 `Authorization: Bearer <token>` 请求：
   `/gh/{owner}/{repo}/releases/download/{b64u(tag)}/{asset}`
3. 支持 `Range: bytes=0-99` 断点续传（206/416）；Codeload ZIP/TAR.GZ 不支持 Range。

---

## 9. 日常维护、一致性与常见问题

- **查看版本与升级提示**：管理页标题显示当前版本（如 `v0.1.8`），每次打开页面会读取原仓库 `https://github.com/bobvane/cf-oug/releases/latest`（60 秒短缓存）；若原仓库发布了更高的 Release tag，版本号旁会出现**红点**，点击可跳转到对应 Release。项目后续每个版本须在原仓库发布对应 Release；Fork 用户如需检查自己的仓库，可设置 Variable `VERSION_REPO`。
- **增删仓库**：只需打开 `/admin` 页面操作，无需进入 Cloudflare 修改 Variables。
- **改管理员密码**：重新执行第 4 步的一行命令生成哈希，更新 Secret `ADMIN_PASSWORD_HASH`。
- **改登录用户名**：在 Worker Variable 中设置 `ADMIN_USERNAME`（例如 `bobvane`），保存部署后登录弹窗必须使用该用户名；不设置则默认为 `admin`。
- **更新代码**：Fork 仓库同步上游后，复制新的 `dist/worker.js` 到 Dashboard 编辑器替换并部署；回滚粘贴旧版产物即可。
- **KV 缓存与一致性**：为保证性能，白名单在 isolate 内缓存 5 秒；管理员添加/删除成功后会立即同步当前 isolate 缓存，其他 isolate 最多 5 秒收敛。缓存只在读取成功时更新，KV 失败不会放宽权限。
- **查用量**：Cloudflare Dashboard → Workers & Pages → 你的 Worker → Metrics；KV → 你的 Namespace → Metrics。内部限流与字节预算只是当前 isolate 的近似值，不能保证先于平台免费额度耗尽触发。
- **401**：`/admin` 未通过 Basic Auth，或下载缺少 Bearer 令牌。
- **403**：仓库不在 KV 白名单、KV 读取失败、令牌 scope 不匹配或路径非法。
- **429**：触发单 IP 频率限制或每日字节预算（近似）。
- **502**：上游 GitHub 不可用、重定向主机不在白名单或上游 HEAD 缺少 `Content-Length`。
- **503**：`REPO_KV` 未绑定、KV 读写失败、`TOKEN_SECRET` 或 `ADMIN_PASSWORD_HASH` 未配置。

> 本项目为个人低流量用途，流量增长超出 Cloudflare Free 额度时建议直接迁移到 VPS。
