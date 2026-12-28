# CF-OUG Cloudflare 部署教程（极简版）

按本教程操作，**不需要安装 Node.js、npm、Wrangler 或命令行工具，不需要创建数据库，不需要执行 SQL**。只需要浏览器、GitHub 和 Cloudflare Dashboard。

---

## 1. Fork 仓库

1. 打开原仓库：https://github.com/bobvane/cf-oug
2. 点击右上角 **Fork**，选择自己的 GitHub 账号，等待创建完成。
3. 进入你 Fork 后的仓库，打开根目录下的 **`dist/worker.js`**，点击 **Raw**（原始文件）按钮，全选复制全部内容备用。

> 为什么要复制 `dist/worker.js` 而不是源码？它是已编译好的单文件 Worker（约 22 KiB、零外部依赖），可直接粘贴到 Cloudflare Dashboard 运行。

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

## 3. 配置 Variables / Secrets

进入 Worker → **Settings** → **Variables & Secrets**，添加下列配置项。填完点击 **Save and Deploy**（如界面要求）。

### 必填

| 名称 | 类型 | 填写内容 |
|---|---|---|
| `ALLOWED_REPOS` | Variable | 允许加速的公开仓库，逗号或空格分隔，例如 `bobvane/hongguo-tv, bobvane/cf-oug` |
| `TOKEN_SECRET` | Secret | 一段至少 32 位的随机字符串，用于签发短期令牌 |

生成 `TOKEN_SECRET`：可在密码管理器中生成随机密码，或在任意有 Node.js 的电脑上执行：

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

把输出填入 `TOKEN_SECRET`（**不要写进仓库或聊天记录**）。

### 可选

| 名称 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `ADMIN_PASSWORD_HASH` | Secret | 空 | 设置后启用 `/admin` 只读状态页的 Basic Auth |
| `RATE_LIMIT_PER_MIN` | Variable | `60` | 单 IP 每分钟请求上限 |
| `RATE_LIMIT_PER_HOUR` | Variable | `600` | 单 IP 每小时请求上限 |
| `DOWNLOAD_DAILY_BYTE_BUDGET` | Variable | `5368709120` | 每日字节预算（5 GiB） |
| `GITHUB_TOKEN` | Secret | 空 | 可选 GitHub PAT，仅提高上游请求余量；只有公开仓库只读权限即可 |

### 生成管理员密码哈希（仅在需要 `/admin` 时）

在任意有 Node.js 的电脑上运行，把 `<你的强密码>` 换成自己的密码：

```bash
node -e "const c=require('node:crypto');const p=process.argv[1];const it=100000;const s=c.randomBytes(16);const k=c.pbkdf2Sync(p,s,it,32,'sha256');console.log('pbkdf2$'+it+'$'+s.toString('base64url')+'$'+k.toString('base64url'))" '<你的强密码>'
```

把输出整行 `pbkdf2$...` 填入 Secret `ADMIN_PASSWORD_HASH`。登录 `/admin` 时用户名任意，密码就是 `<你的强密码>`。不设置这个 Secret 时 `/admin` 会返回 503，不影响下载功能。

---

## 4. 绑定域名（可选）

1. 确认你的域名（如 `bobvane.top`）已添加到 Cloudflare 且状态为 **Active**。
2. Worker → **Settings** → **Domains & Routes** → **Custom domains** → **Add custom domain**，填写例如 `gh.bobvane.top`。
3. 按提示确认 DNS 记录并等待 Active。
4. 不绑定也可以先用 Cloudflare 自动分配的 `*.workers.dev` 地址测试。

建议同时在 Cloudflare **Security → WAF → Rate limiting rules** 添加一条针对 `http.host eq "<你的域名>"`、Characteristics `cf.colo.id, ip.src`、1 分钟 60 次、动作 Block 的规则作为前置保护（以你的计划实际可用字段为准）。

---

## 5. 验证是否可用

浏览器打开：

```
https://<你的地址>/healthz
```

看到 `ok` 即 Worker 正常。

打开：

```
https://<你的地址>/v1/status
```

应看到 JSON，其中 `repos` 是你填写的白名单。

测试令牌申请（把地址换成你的）：

```bash
curl -s -X POST https://<你的地址>/v1/auth/token \
  -H 'content-type: application/json' \
  -d '{"scope":"repo:bobvane/cf-oug"}'
```

应返回 `{"token":"...","expires_in":900,"scope":"repo:bobvane/cf-oug"}`。

设置过 `ADMIN_PASSWORD_HASH` 后，浏览器打开 `https://<你的地址>/admin`，输入任意用户名与管理员密码，应看到只读状态页。

---

## 6. 客户端如何下载

1. 先申请资产范围令牌：`{"scope":"asset:owner/repo/<base64url(tag)>/<asset>"}`（注意 `scope` 中的 `tag` 需用 base64url 编码，与 `downloadUrl` 一致）。
2. 带 `Authorization: Bearer <token>` 请求：
   `/gh/{owner}/{repo}/releases/download/{b64u(tag)}/{asset}`
3. 支持 `Range: bytes=0-99` 断点续传（206/416）；Codeload ZIP/TAR.GZ 不支持 Range。

---

## 7. 日常维护与常见问题

- **改白名单**：修改 Variable `ALLOWED_REPOS` 并保存部署，无需数据库操作。
- **改密码**：重新执行上面的 Node 一行命令生成哈希，更新 Secret `ADMIN_PASSWORD_HASH`。
- **更新代码**：Fork 仓库同步上游后，复制新的 `dist/worker.js` 到 Dashboard 编辑器替换并部署；回滚时粘贴旧版产物即可。
- **查用量**：Cloudflare Dashboard → Workers & Pages → 你的 Worker → Metrics；注意无数据库时内部限流与字节预算只是当前 isolate 的近似值，不能保证先于平台免费额度耗尽触发。
- **401 / 403**：令牌缺失、过期或 scope 不匹配；或仓库不在白名单。
- **429**：触发单 IP 频率限制或每日字节预算（近似）。
- **502**：上游 GitHub 不可用、重定向主机不在白名单或上游 HEAD 缺少 `Content-Length`。
- **503**：`TOKEN_SECRET` 未配置，或未配置 `ADMIN_PASSWORD_HASH` 就访问 `/admin`。

> 本项目为个人低流量用途，流量增长超出 Cloudflare Free 额度时建议直接迁移到 VPS。
