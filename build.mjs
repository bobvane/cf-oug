import { build } from 'esbuild';
import { statSync } from 'node:fs';

await build({
  entryPoints: ['src/index.js'],
  outfile: 'dist/worker.js',
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: ['es2022'],
  minify: false,
  legalComments: 'none',
  logLevel: 'info',
});
const size = statSync('dist/worker.js').size;
console.log(`dist/worker.js: ${size} bytes (${(size / 1024).toFixed(1)} KiB)`);
