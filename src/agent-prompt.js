// 展示在 /admin 面板的 AI Agent / 开发者接入提示词（只讲代码接入，不含后台白名单管理）

const B64U_SAMPLE = 'v0.9.7 → djAuOS43';

export function agentPrompt(base, exampleRepo = 'owner/repo') {
  const b = (base || 'https://<你的CF-OUG域名>').replace(/\/+$/, '');
  return `请把本项目的 GitHub 更新与下载接入 CF-OUG 加速网关。

【网关】
- BASE = ${b}
- 前提：目标仓库已由管理员在网关加入白名单（你无需处理白名单，也不要在客户端内置任何永久密钥/管理员密码）。
- 网关不提供 /v1/update 清单接口；版本号 tag 与资产文件名仍由项目原有更新逻辑给出。

【把 GitHub 下载地址改写成加速地址（核心）】
原始地址示例：
  https://github.com/${exampleRepo}/releases/download/v0.9.7/<asset文件名>
加速地址格式：
  BASE/gh/{owner}/{repo}/releases/download/{b64u(tag)}/{asset}
其中 b64u(tag) = tag 的 UTF-8 base64url 编码（无 '=' 填充），例如 ${B64U_SAMPLE}。
所以上面的实际加速地址为：
  ${b}/gh/${exampleRepo}/releases/download/djAuOS43/<asset文件名>
注意：不要把原始 https://github.com/... 地址留在客户端当加速地址，否则不会走网关。

【短期令牌（15 分钟，程序自动申请/缓存/续期）】
- 申请：POST ${b}/v1/auth/token
  Content-Type: application/json
- 下载 Release 附件（APK）必须用与该资产精确匹配的 asset 范围令牌：
  Body: {"scope":"asset:${exampleRepo}/v0.9.7/<asset文件名>"}
  （scope 中的 tag 用原始版本号，如 v0.9.7，不要编码；文件名必须与实际下载的一致）
- Raw / Codeload / 只读 Git 使用 repo 范围令牌：
  Body: {"scope":"repo:${exampleRepo}"}
- 注意：repo 范围令牌不能用于 Release 附件下载（会返回 403 AUTH_INVALID_SCOPE），这是最小权限设计；
  请按目标类型申请对应范围，不要假定一个令牌覆盖所有下载。
- 返回：{"token":"...","expires_in":900,"scope":"..."}
- 所有下载请求头带：Authorization: Bearer <token>
- 令牌 scope 中用原始 tag（如 v0.9.7），URL 路径中用编码后的 b64u(tag)（如 djAuOS43），不要混淆。
- 令牌到期前刷新，401 时强制刷新并重试一次。

【其他下载路径】
- Raw 文件：GET/HEAD ${b}/gh/{owner}/{repo}/raw/{b64u(ref)}/{path}
- Codeload 压缩包：GET/HEAD ${b}/gh/{owner}/{repo}/archive/refs/{heads|tags}/{b64u(ref)}.{zip|tar.gz}（不支持 Range）
- 只读 Git：git clone ${b}/gh/{owner}/{repo}.git（需 repo 范围令牌，通过 http.extraHeader 传 Authorization；禁止 push）
- 公开接口：GET ${b}/healthz → "ok"；GET ${b}/v1/status → {"protocol_version":"v1","ok":true,"limits":{...}}

【下载与容错】
- Release / Raw 支持单段 Range（206/416）、If-Range、If-None-Match/If-Modified-Since；透传 Range 支持断点续传，不整包缓冲。
- 网关处理上游重定向并隐藏签名参数；客户端不要自己跟随原始 GitHub 302。
- 错误格式 {"error":{"code":"...","message":"..."}}：
  401→刷新令牌重试；416→Range 越界，改完整下载；429→指数退避最多 3 次；502/503→退避重试，可保留直连 GitHub 作为可选兜底。
- 下载完成后仍按项目原有逻辑校验 SHA-256 / 签名，不要因走网关而跳过。

【实现要求与验收】
1. 实现 b64u() 与 TokenManager（按目标类型申请 asset: 或 repo: 范围令牌），修改项目中的 GitHub 下载 URL 拼接逻辑。
2. 报告修改了哪些文件、b64u 与令牌实现位置。
3. 验证：申请令牌 → 带 Bearer 请求 ${b}/gh/${exampleRepo}/releases/download/djAuOS43/<asset文件名> → 带 Range 返回 206 → 校验 SHA-256。`;
}
