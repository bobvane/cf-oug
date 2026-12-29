# CF-OUG Cloudflare 部署教程

按本教程操作，**只需浏览器、GitHub 与 Cloudflare Dashboard**，不需要安装 Node.js、npm、Wrangler，不需要命令行工具，也不需要创建任何数据库表。部署完成后，允许加速的仓库直接在网页管理面板中增删。

---

## 1. Fork 仓库

1. 打开原仓库：https://github.com/bobvane/cf-oug
2. 点击右上角 **Fork**，选择自己的 GitHub 账号，等待创建完成。
3. 进入你 Fork 后的仓库，打开根目录下的 **`dist/worker.js`**，点击 **Raw**，全选复制全部内容备用。

> `dist/worker.js` 是已编译好的单文件 Worker（约 44 KiB、零外部依赖），可直接粘贴到 Cloudflare Dashboard 运行。

---

## 2. 创建 Cloudflare Worker

1. 打开 https://dash.cloudflare.com/ 并登录。
2. 左侧进入 **Workers & Pages** → **Create** → **Create Worker**。
3. 填写 Worker 名称（例如 `cf-oug`），点击 **Deploy** 创建默认模板。
4. 进入该 Worker 详情页，点击 **Edit code**。
5. 全选删除默认 "Hello World" 代码，粘贴第 1 步复制的 `dist/worker.js` 全部内容。
6. 点击 **Save and Deploy**。看到部署成功即代码上线。

> 菜单文案以当前 Cloudflare Dashboard 实际界面为准。

---

## 3. 创建 KV Namespace 并绑定 `REPO_KV`

仓库白名单保存在 KV 中，绑定名称**必须**是 `REPO_KV`。

1. 在 Cloudflare Dashboard 左侧进入 **Workers & Pages** → **KV**（或 **Storage → KV**）。
2. 点击 **Create a namespace**，名称填写例如 `cf-oug-repos`，点击创建。
3. 回到你的 Worker → **Settings** → **Variables & Secrets** → **Bindings**。
4. 点击 **Add binding** → 选择 **KV namespace**。
5. **Variable name** 填写：`REPO_KV`（大小写完全一致）。
6. **KV namespace** 下拉框选择刚创建的 `cf-oug-repos`。
7. 点击 **Save and Deploy**。
8. **确认生效**：Bindings 列表中显示 `REPO_KV` → `cf-oug-repos`。未绑定时管理页会提示 `REPO_KV 未绑定；已默认拒绝所有仓库`。

---

## 4. 配置 Secrets 与 Variables

进入 Worker → **Settings** → **Variables & Secrets**，添加下列配置项。

### 必填

| 名称 | 类型 | 填写内容 |
|---|---|---|
| `TOKEN_SECRET` | Secret | 至少 32 位随机字符串，用于签发短期令牌 |
| `ADMIN_PASSWORD_HASH` | Secret | 管理员密码哈希，用于 `/admin` 登录；生成方法见下方 |
| `ADMIN_USERNAME` | Variable | 管理员登录用户名，默认 `admin`；不填则用默认值 |

生成 `TOKEN_SECRET`（密码管理器生成，或在有 Node.js 的电脑上执行）：

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

生成管理员密码哈希（把 `<你的强密码>` 换成自己的密码，至少 12 位）：

```bash
node -e "const c=require('node:crypto');const p=process.argv[1];const it=100000;const s=c.randomBytes(16);const k=c.pbkdf2Sync(p,s,it,32,'sha256');console.log('pbkdf2$'+it+'$'+s.toString('base64url')+'$'+k.toString('base64url'))" '<你的强密码>'
```

把输出整行 `pbkdf2$...` 填入 Secret `ADMIN_PASSWORD_HASH`。**不要把真实密钥或密码写进 GitHub 仓库或聊天记录。**

### 可选

| 名称 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `RATE_LIMIT_PER_MIN` | Variable | `60` | 单 IP 每分钟请求上限 |
| `RATE_LIMIT_PER_HOUR` | Variable | `600` | 单 IP 每小时请求上限 |
| `DOWNLOAD_DAILY_BYTE_BUDGET` | Variable | `5368709120` | 每日字节预算（5 GiB） |
| `VERSION_REPO` | Variable | `bobvane/cf-oug` | 管理页面版本升级检查读取的仓库 |
| `GITHUB_TOKEN` | Secret | 空 | 可选 GitHub PAT（公开仓库只读权限），提高上游请求余量 |

填完点击 **Save and Deploy**（如界面要求）。

---

## 5. 打开 Web 管理页面添加仓库

1. 浏览器打开 `https://<你的地址>/admin`。
2. **浏览器弹出原生登录框**（不是页面内的登录表单）：用户名填写 `ADMIN_USERNAME`（未设置则填 `admin`），密码填写第 4 步 `<你的强密码>`。用户名或密码不正确都会返回 401。
3. 在输入框中粘贴完整 GitHub 仓库地址，例如：
   ```
   https://github.com/bobvane/hongguo-tv
   ```
4. 点击 **添加**。页面提示添加成功，右侧「允许加速的仓库」列表中出现 `https://github.com/bobvane/hongguo-tv`。
5. 如需移除，点击该行右侧的 **删除**，列表即时刷新，KV 白名单同步更新。
6. 重复添加会提示「已存在，未重复添加」；非 GitHub 地址、带查询参数/片段/额外路径的地址会被拒绝。

> 管理写操作需要管理员认证与同源请求；公开下载接口不能修改白名单。KV 读取失败时页面显示明确错误，下载请求默认拒绝，不会放宽权限。

管理页左栏还提供「AI Agent 接入提示词」，已自动代入当前域名与白名单仓库，点「复制提示词」即可发给 AI Agent（Claude Code / Codex 等），让它把项目里的 GitHub 下载链接改成加速地址。

---

## 6. 绑定自定义域名（推荐）

Cloudflare 分配的 `*.workers.dev` 地址在部分网络环境可能解析到污染 IP 而无法直连。**如果 NAS / 电视等无代理设备需要直连，请绑定自定义域名**：

1. 确认你的域名（如 `bobvane.top`）已添加到 Cloudflare 且状态为 **Active**。
2. Worker → **Settings** → **Domains & Routes** → **Custom domains** → **Add custom domain**，填写例如 `gh.bobvane.top`。
3. 按提示确认 DNS 记录并等待 Active。
4. 不绑定也可以先用 `*.workers.dev` 地址在有代理的环境测试。

建议同时在 Cloudflare **Security → WAF → Rate limiting rules** 添加一条前置速率规则（针对你的域名、按 `cf.colo.id, ip.src`、1 分钟 60 次、动作 Block，以当前计划实际可用字段为准）。

---

## 7. 验证服务

浏览器打开：

```
https://<你的地址>/healthz
```

看到 `ok` 即 Worker 正常；打开 `/v1/status` 应看到协议版本与当前限制 JSON。

测试令牌申请（换成你在管理页面添加的仓库）：

```bash
curl -s -X POST https://<你的地址>/v1/auth/token \
  -H 'content-type: application/json' \
  -d '{"scope":"repo:bobvane/hongguo-tv"}'
```

应返回 `{"token":"...","expires_in":900,"scope":"repo:bobvane/hongguo-tv"}`。若返回 403，说明该仓库不在 KV 白名单或尚未同步（最多 5 秒）。

---

## 8. 客户端如何下载

以 `https://github.com/bobvane/hongguo-tv/releases/download/v0.9.7/hongguo-tv-v0.9.7.apk` 为例：

1. **申请资产令牌**（Release 附件必须用精确的 `asset:` 范围；scope 中 tag 用**原始版本号**，不编码）：
   ```bash
   curl -s -X POST https://<你的地址>/v1/auth/token \
     -H 'content-type: application/json' \
     -d '{"scope":"asset:bobvane/hongguo-tv/v0.9.7/hongguo-tv-v0.9.7.apk"}'
   ```
2. **拼下载地址**：把 tag `v0.9.7` 做 UTF-8 base64url 编码得 `djAuOS43`，加速地址为：
   ```
   https://<你的地址>/gh/bobvane/hongguo-tv/releases/download/djAuOS43/hongguo-tv-v0.9.7.apk
   ```
   请求头带 `Authorization: Bearer <上一步得到的令牌>`。
3. Raw 文件、Codeload 压缩包、只读 Git 则申请 `{"scope":"repo:bobvane/hongguo-tv"}` 令牌。
4. Release / Raw 支持 `Range: bytes=0-99` 断点续传（206/416）；Codeload ZIP/TAR.GZ 不支持 Range。
5. 客户端下载完成后仍应校验 SHA-256 / 签名，不要因走网关而跳过。

> 只需把整段接入说明复制给 AI Agent 即可自动完成上述改造，见管理页「AI Agent 接入提示词」。

---

## 9. 日常维护与常见问题

- **增删仓库**：只需打开 `/admin`，无需进入 Cloudflare 修改 Variables。
- **改管理员密码**：重新执行第 4 步的哈希命令，更新 Secret `ADMIN_PASSWORD_HASH`。
- **改登录用户名**：设置 Variable `ADMIN_USERNAME`（例如 `bobvane`），保存部署后登录弹窗必须使用该用户名；不设置则默认为 `admin`。
- **更新代码**：Fork 仓库同步上游后，复制新的 `dist/worker.js` 到 Dashboard 编辑器替换并部署；回滚粘贴旧版产物即可。
- **版本与升级红点**：管理页标题显示当前版本（如 `v0.1.9`），每次打开读取 `bobvane/cf-oug/releases/latest`（60 秒短缓存）；有更高 Release 时版本号旁显示红点并可点击跳转。
- **KV 缓存与一致性**：白名单在 isolate 内缓存 5 秒；管理员增删成功后立即同步当前 isolate，其他 isolate 最多 5 秒收敛；KV 失败不会放宽权限。
- **查用量**：Cloudflare Dashboard → Workers & Pages → 你的 Worker → Metrics；KV → 你的 Namespace → Metrics。内部限流与字节预算只是当前 isolate 的近似值，不能保证先于平台免费额度耗尽触发。

| 错误码 | 常见原因 |
|---|---|
| `401` | `/admin` 未通过 Basic Auth，或下载缺少/过期 Bearer 令牌 |
| `403` | 仓库不在 KV 白名单、KV 读取失败、令牌 scope 不匹配或路径非法 |
| `404` | 访问了未定义的路径（管理页在 `/admin`，根路径 `/` 无页面） |
| `416` | Range 越界 |
| `429` | 触发单 IP 频率限制或每日字节预算（近似） |
| `502` | 上游 GitHub 不可用、重定向主机不在白名单或上游 HEAD 缺少 `Content-Length` |
| `503` | `REPO_KV` 未绑定、KV 读写失败、`TOKEN_SECRET` 或 `ADMIN_PASSWORD_HASH` 未配置 |

> 本项目为个人低流量用途；流量增长超出 Cloudflare Free 额度时建议直接迁移到 VPS。请留意 Cloudflare 服务条款与 Workers Free 计划限制（详见 `docs/ARCHITECTURE.md`）。
