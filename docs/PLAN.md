# CF-OUG 开发计划（PLAN.md）

> 唯一基准文档。版本 v1.1（含只读可行性审查结论，待所有者确认后定稿）。
> 所有者-provided 完整需求见本文件；实现细节在架构设计确定后落到 `docs/ARCHITECTURE.md`。

## 项目定位

CF-OUG = Cloudflare Open Update Gateway（Cloudflare 开源软件更新加速网关）。面向个人开发者与小型开源项目，用 Cloudflare Workers 免费资源为中国大陆用户提供 GitHub 更新检查、Release 下载与相关资源访问通道；体积增长后可迁移到 VPS 或商业 CDN，客户端更新逻辑无需改造。

- 运行平台：Cloudflare Workers；数据存储：Cloudflare D1（最终选型由架构设计确认）
- 生产域名：`gh.bobvane.top`
- 仓库建议名：`cf-oug`（目标仓库 `https://github.com/bobvane/cf-oug`）
- 部署方式：Cloudflare Dashboard 在线编辑器粘贴完整构建产物，不依赖 Git 自动部署
- 开发模式：**一次性完整实现**——先做整体架构设计，然后实现全部功能，最后统一类型检查、Lint、单元测试、集成测试、生产构建与修复；开发期间允许必要的局部检查，但不拆成多阶段交付、不每模块停下等批准。

## 所有者三项特别说明（硬约束）

1. **一次性开发 ≠ 降低测试要求**：全部自动化测试仍须覆盖计划第十三节所有用例，禁止删测试、跳过检查或降低门槛让构建通过。
2. **动态授权不可过度设计**：公开开源客户端无法可靠隐藏永久密钥；目标是提高滥用门槛、控制请求与保护资源，不承诺「只有官方 App 才能访问」，不引入设备注册/复杂指纹体系。
3. **免费额度保护有现实边界**：内部熔断阈值必须比平台限制更保守，但无法保证在 Cloudflare 账户额度耗尽前获得实时预警；必须保留 Cloudflare 自身用量监控，并在文档中明确这一边界。

## 功能范围

- 仓库白名单：`owner/repository` 格式，仅公开仓库，管理员增删启停，统一授权检查，禁止任意 URL 代理与各类绕过。
- GitHub 代理：只读 Git Smart HTTP（Clone/Fetch/Pull，禁 Push / git-receive-pack）、Release 信息与附件/APK 下载、Codeload（ZIP/TAR.GZ）、Raw 文件；流式转发、重定向上游域名校验、Range 206/416、断点续传。
- 动态授权：无账号，短期令牌，服务端验证有效期与范围，过期自动重申，授权接口限流；不在公开源码/APK 放永久密钥。
- 资源保护：按 IP、按令牌、按并发、按日请求/流量限额，管理员可调阈值与全局暂停/恢复下载；警戒状态与熔断；区分请求数、下载次数、实际传输字节、Range 分段与中断、缓存命中/未命中；内部预算与 Cloudflare 平台额度不混同。
- 缓存：按资源类型差异化，正确性优先（Git 不缓存、Raw/分支短缓存、SHA/Tag 长缓存、动态与管理不缓存）。
- Web 管理面板（中文优先）：密码登录 + 安全 Session/Cookie + CSRF + 登录限流；仪表盘（明确时间范围）；仓库管理；下载保护设置；访问日志（不记录令牌/密码/Cookie）；页面最底部「AI Agent 接入指南」（服务端统一维护规范、一键复制、协议/API 版本、兼容性说明，不含任何凭据）。
- 客户端统一接入协议：授权申请/刷新、更新检查、文件下载、服务状态、统一错误码、协议版本；更新字段 version/versionCode/downloadUrl/sha256/mandatory/releaseNotes；SHA-256 可信校验与 Android 系统签名校验不绕过；客户端只依赖公开协议，不依赖 D1/Worker 内部实现。
- 明确不做：用户注册登录、多租户 SaaS、设备指纹/注册、会员收费、私有仓库、任意 URL 代理、GitHub 网页镜像、Git LFS、Submodule 自动代理、自建 CDN/DNS、微服务拆分。

## 交付文档（必须与实现一致）

`README.md`、`docs/ARCHITECTURE.md`、`docs/API.md`、`docs/AUTHENTICATION.md`、`docs/CACHE.md`、`docs/SECURITY.md`、`docs/DEPLOYMENT.md`、`docs/CONFIGURATION.md`、`docs/ADMIN-GUIDE.md`、`docs/CLIENT-INTEGRATION.md`、`docs/MIGRATION.md`、`CHANGELOG.md`。

## 只读可行性审查结论（v1.1，2026-12-28）

已由三个只读审查 Agent 对照 Cloudflare 官方文档与 GitHub 实测完成，结论：**核心功能全部可行，无需推翻架构；但以下 8 项必须调整口径，否则与平台硬限制冲突**。

### 已核实可行

| 项 | 依据 |
|---|---|
| 单文件 Dashboard 粘贴部署 | Dashboard Quick Edit / Edit code 支持粘贴 ES module；D1 Binding、Secrets、Custom Domain 均可在 Dashboard 配置。产物须零 npm 依赖、≤64 MiB、启动 ≤1 s；管理面板 HTML/CSS/JS 内嵌。https://developers.cloudflare.com/workers/platform/limits/ 、https://developers.cloudflare.com/d1/get-started/ 、https://developers.cloudflare.com/workers/configuration/secrets/ |
| 大文件流式转发 | Response body 无强制上限；`return new Response(response.body, response)` 直接透传，无 wall-clock 硬限制（客户端保持连接即可），内存 128 MB/isolate；禁止 `arrayBuffer()`/`text()` 整包缓冲。https://developers.cloudflare.com/workers/runtime-apis/streams/ |
| Git Smart HTTP 只读代理 | `GET /{owner}/{repo}.git/info/refs?service=git-upload-pack` + `POST /{owner}/{repo}.git/git-upload-pack`，无状态 HTTP，无需 WebSocket；透传 `Git-Protocol`、`Accept`、`Content-Type`；显式拒绝 `git-receive-pack` 与 Upgrade。https://git-scm.com/docs/gitprotocol-http |
| HMAC 短期令牌 | WebCrypto 原生 HMAC-SHA256 / SHA-256，零 D1 写入验签；安全边界＝提高滥用门槛，不证明官方客户端。https://developers.cloudflare.com/workers/runtime-apis/web-crypto/ |
| PBKDF2 密码哈希与 Session | WebCrypto 支持 PBKDF2（**不支持 scrypt**）；`__Host-` Cookie + HMAC/AES-GCM + CSRF + 登录限流；密钥全部走 Secret。 |

### 必须调整的设计口径（8 项）

1. **免费版容量硬天花板**：Workers Free 100,000 请求/天（账户共享，UTC 00:00 重置，超额 1027）、10 ms CPU/请求、50 外部子请求/请求、50 Cache API 调用/请求（与 fetch 共享）；D1 Free 5,000,000 读行/天、100,000 写行/天、单库 500 MB、单库单线程、无交互式事务、过载 7429。→ 内部预算必须显著低于平台额度；`docs/ARCHITECTURE.md` v1.24 定初始预算为 20,000 准入请求/天、50,000 D1 写行估算/天（按 D1 官方含主键/二级索引口径逐事务推导，含 `d1_write_ledger` 自身；按实际写入日归属，非终态事务预留 `7×(活跃租约数 + 本次新建租约数)`（`SETTLE_W_MAX = 7`，取 T-FINAL 最坏 7 行）终态余量；纯公开读保守预扣约 8,333 次/天有效上限）、5 GiB 出站字节/天（按预占日；**均为初始保守建议，非已验证的安全阈值**，须按上线实测复核），区分「平台请求额度 / 内部总请求预算 / D1 写行估算 / 业务下载额度」四类口径，使用约束断言事务状态机（T-ENTRY 入站总请求闸 + 逐 chunk 双闸门 + 心跳三重组旧状态 CAS + SQL 内追加预占 + B2 实际写入日账本 + 僵尸尾量最坏计提与完整释放 + 跨日活跃租约配置下调守卫 + 每日首请求行初始化）；流量增长后升级 Workers Paid（$5/月起）。
2. **无实时账户额度 API**：Worker 运行时无法读取剩余免费额度；Dashboard/GraphQL 有聚合延迟与自适应采样。→ 与所有者说明第 3 条一致：内部预算预扣 + 保守熔断 + Cloudflare Dashboard 用量监控，文档明示「无法保证先于平台 1027 / D1 日限额触发」；安全路由 fail-closed。
3. **缓存改为 Cache API 手动方案**：纯 Dashboard 粘贴无法启用 Workers Caching（需 Wrangler 4.69+ `cache.enabled`，Dashboard UI 尚未开放）；Cache API 只缓存完整 200、不缓存 206、不跨机房复制、无全局 purge、命中仍执行 Worker 并计请求数，Dashboard 预览无缓存效果。→ 仅缓存完整 200 响应并 `cache.match` 用 Range 切片返回 206；Git / 动态 / 管理接口 `no-store`；缓存命中与未命中按本机房 `cache.match()` 结果统计。
4. **Range 覆盖边界**：Release 附件与 Raw 支持 206/416；**Codeload ZIP/TAR.GZ 上游不支持 Range**（忽略 Range 返回 200 全量），无法在 Worker 内合成切片。→ Codeload 不承诺断点续传，在文档标注。
5. **重定向逐跳校验与授权上下文**：GitHub 下载 302 指向 `release-assets.githubusercontent.com` 等签名 URL（含 `sig`/`jwt`），路径不含 owner/repo，静态主机白名单无法证明资源归属。→ `redirect: 'manual'` 限跳跟随，逐跳校验 https/443/精确主机白名单/无 userinfo；仅允许从已授权 `github.com/{owner}/{repo}/releases/download/...` 发起的重定向链进入签名主机，且绝不向客户端暴露 Location 与签名参数。上游精确主机收敛为 `github.com`、`codeload.github.com`、`raw.githubusercontent.com`、`release-assets.githubusercontent.com`、`objects.githubusercontent.com`（按需），禁用通配符。
6. **白名单解析防绕过**：GitHub 对 owner/repo 大小写不敏感，URL 解析会先归一 `..`/`%2e%2e`/反斜杠。→ 拒绝点段、% 编码、反斜杠、Unicode 点、NUL 与任意客户端 query；规范小写后由校验过的 owner/repo 与固定后缀重建上游路径；Git 端点只允许唯一 `service=git-upload-pack`。
7. **统计与日志口径降级**：Worker 只能统计写入出站响应流的字节（近似值，不等于客户端 TCP 实收或 Cloudflare 计费字节）；中断时 `request.signal`/`cancel` + `ctx.waitUntil(≤30s)` 尽力落库，进程崩溃/超时会丢尾数。逐请求明细写 D1 会迅速耗尽 100,000 写行/天与 500 MB。→ D1 只存白名单、配置、日/小时聚合计数与带 `expires_at` 的并发租约；访问日志采用限量环形缓冲（记录错误/限流/拒绝 + 抽样成功），在文档写明口径与差异。
8. **平台前置条件**：`gh.bobvane.top` 所在域须有已接入 Cloudflare 的 active zone 才能绑定 Custom Domain；同 zone Route >50 会阻塞 Dashboard Quick Editor 预览。

参考文档汇总：https://developers.cloudflare.com/workers/platform/limits/ 、https://developers.cloudflare.com/workers/platform/pricing/ 、https://developers.cloudflare.com/d1/platform/limits/ 、https://developers.cloudflare.com/d1/platform/pricing/ 、https://developers.cloudflare.com/workers/runtime-apis/cache/ 、https://developers.cloudflare.com/workers/cache/configuration/ 、https://developers.cloudflare.com/workers/runtime-apis/streams/ 、https://developers.cloudflare.com/workers/runtime-apis/web-crypto/ 、https://developers.cloudflare.com/workers/configuration/routing/custom-domains/ 、https://git-scm.com/docs/gitprotocol-http

## 当前阶段与门禁

- [x] 立项：目录骨架、`docs/PREMISE.md`
- [x] **只读可行性审查**：结论见上（8 项收窄全部获所有者接受）
- [x] **整体架构设计 v1.25（架构冻结候选）**：`docs/ARCHITECTURE.md`，落实 v1.0–v1.23 二十四审查共 140 项意见（B4 明确为每日容量规划目标与单事务校准指标、非每日硬熔断；`cache.put` 正常解析 undefined 与抛错区分；If-Range 日期语义；`T-ADMIN-LOGIN` 单独标注；写前只读权威检查、7429/超时写事务禁止同 claim 重试、登录 `password_epoch` CAS、B4 读行校准、base64url 解码后同标准校验、理论吞吐量/WAF 参数/If-Range 强校验/字面百分号规则、Tier B 前置覆盖全部非 /healthz 入口、WAF 计数口径修正、__Host- Cookie 完整属性、跨日次日首笔终态初始条件证明与专项测试、T-ENTRY 路径配额条件分支与逐路径 W 对账、B0 不可保证剩余风险、统一 WAF→Tier B→T-ENTRY 顺序、熔断期 T-FINAL 不执行由 T-ZOMBIE 延迟释放、登录锁定仍计 T-ENTRY W=6、`/admin/login` 唯一未认证事务例外与 CSRF/Origin 阶段、预筛仅用单调数据、登录 IP 限流、平台计量双环境门禁含配置下调失败路径、Free 计划预算上调硬上限、T-ENTRY 收敛为纯入口事务与管理写独立事务 W 契约、写前预筛 `>` 对齐原子准入、失败 batch 平台计量诚实边界、B1 准入请求数定义、全部到达请求归 B0/WAF/Dashboard、配置下调守卫仅校验当前写入日账本、显式计入本事务 +4 且先于账本自增、`?lease_day` 在 T-ENTRY 固定贯穿整请求、`SETTLE_W_MAX = 7` 终态余量与 T-ACQUIRE 新建租约 +1、§2.3 用户 HEAD W=14、B2 按实际写入日独立账本与 B3 预占日分离、T-ZOMBIE 完整释放 R 并计提 billed、I1/I2/全局字节预算与配置守卫重新核对、head_ip_quota 命名澄清、T-UPGRADE 并发测试、T-HEARTBEAT 字节预算与 B2 +6 SQL 预扣、完整字段断言与 CAS、管理端 Release 单事务 1 条、D1 官方含索引写行口径的 B2 账本与保守吞吐口径、僵尸尾量运行时+SQL 联合证明、跨日活跃租约配置下调完整事务、三重组旧状态心跳 CAS、T-FINAL SQL 单租约字节约束、B1 与内部 HEAD 预检口径、T-TOPUP 公式、T-B2-RESERVE 批次上限、逐 chunk 双闸门、每日首请求行初始化、过期配额重置、Range 全形式与 T-UPGRADE 完整断言、304/416 统一口径、Git 独立流程、更新元数据供应链、四类预算分离、路径与路由无歧义、缓存条件请求、管理员初始化）
- [x] 所有者检查架构 v1.25 后批准进入一次性开发
- [x] 一次性完整实现 + 统一测试 + 生产构建 + Dashboard 产物
- [x] 本地验收与文档一致性核查
- [x] 经所有者批准后创建 GitHub 仓库并推送（生产部署由所有者自行操作；§5.5/§10 独立非生产 Cloudflare 平台计量门禁尚未完成）

## 验收标准

按所有者计划第十四节：功能完整、核心功能有测试、自动化测试全通过、生产构建成功、Dashboard 产物生成、D1 初始化与升级脚本完整、管理面板可用、白名单/动态授权/防滥用熔断正确、大文件与 Range 正确、AI Agent 指南可复制、文档与代码一致、无生产凭据入库、无已知高危安全问题。
