// 本地生成 PBKDF2-SHA256 管理员密码哈希（Dashboard D1 Console 初始化用）
import { hashPassword } from '../src/lib/crypto.js';

const password = process.argv[2];
if (!password || password.length < 12) {
  console.error('Usage: node scripts/hash-password.mjs "<password >= 12 chars>"');
  process.exit(1);
}
console.log(await hashPassword(password));
