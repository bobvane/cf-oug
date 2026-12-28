// 构建单文件零依赖 ES module Worker（dist/worker.js）
import { build } from 'esbuild';
import { mkdirSync, statSync } from 'node:fs';

mkdirSync('dist', { recursive: true });
await build({
  entryPoints: ['src/index.js'],
  outfile: 'dist/worker.js',
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: ['es2022'],
  minify: false,
  legalComments: 'none',
  sourcemap: false,
  logLevel: 'info',
});
const size = statSync('dist/worker.js').size;
console.log(`dist/worker.js: ${size} bytes (${(size / 1024 / 1024).toFixed(3)} MiB, limit 64 MiB)`);
if (size > 64 * 1024 * 1024) throw new Error('Worker exceeds 64 MiB limit');
