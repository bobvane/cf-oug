// AI Agent 接入指南（服务端单一来源，§8.1）

export const AGENT_GUIDE = `# CF-OUG AI Agent 接入指南 (v1)

## 基础信息
- 协议版本：v1
- 生产域名：gh.bobvane.top
- 仅提供白名单内 GitHub 公开仓库的只读更新/下载加速
- 不接受任意 GitHub URL；禁止 Git push（git-receive-pack）

## 客户端流程
1. GET /v1/status 获取服务状态（公开）
2. POST /v1/auth/token，JSON {"scope":"update"} 申请短期 update 令牌
3. GET /v1/update?owner=<o>&repo=<r>&channel=stable，Header: Authorization: Bearer <token>
   - 返回 version / versionCode / downloadUrl / sha256 / mandatory / releaseNotes
   - 安装前必须校验 sha256（64 hex）
4. 下载：用 downloadUrl 中的 owner/repo/base64url(tag)/asset 申请 scope=asset:<owner>/<repo>/<tag>/<asset> 的短期令牌
   - GET <downloadUrl> 支持单段 Range（206/416）、If-Range（强 ETag 或精确 Last-Modified）、If-None-Match/If-Modified-Since（304）
5. Git 只读：GET /gh/{owner}/{repo}.git/info/refs?service=git-upload-pack 与 POST /gh/{owner}/{repo}.git/git-upload-pack，scope=repo:<owner>/<repo>

## 边界说明
- 动态授权用于提高滥用成本，不证明官方客户端身份；请勿在客户端内置永久密钥
- 令牌短期有效（5–15 分钟）；超出配额会返回 429/503，按 retry_after 退避重试
- Codeload ZIP/TAR.GZ 不支持 Range；Release 附件缓存默认关闭
`;
