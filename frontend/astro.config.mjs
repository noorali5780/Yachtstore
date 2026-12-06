import { defineConfig } from 'astro/config';

// https://astro.build/config
export default defineConfig({
  output: 'static',
  build: {
    format: 'directory',
    concurrency: 1
  },
  outDir: '/srv/app-data/yatchbeast/frontend-preview/dist'
});
