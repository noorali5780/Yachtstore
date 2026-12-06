import { defineConfig } from 'astro/config';

// https://astro.build/config
export default defineConfig({
  output: 'static',
  build: {
    format: 'directory',
    concurrency: 1
  },
  outDir: process.env.ASTRO_OUT_DIR || './dist'
});
