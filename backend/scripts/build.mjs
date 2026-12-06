import fs from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

async function collectTsFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      files.push(full);
    }
  }
  return files;
}

await fs.rm('dist', { recursive: true, force: true });

const entryPoints = [
  ...(await collectTsFiles('src')),
  ...(await collectTsFiles('prisma')),
  ...(await collectTsFiles('scripts'))
];

await build({
  entryPoints,
  outdir: 'dist',
  outbase: '.',
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  bundle: false,
  logLevel: 'info'
});
