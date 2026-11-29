import { resolve } from 'node:path'
import preact from '@preact/preset-vite'
import { defineConfig } from 'vite'

// 3つの画面（お客さま用LIFF・スタッフ画面・管理画面）を dist-web に出力し、Workers Static Assets で配信する。
export default defineConfig({
  root: resolve(__dirname, 'web'),
  base: '/',
  plugins: [preact()],
  build: {
    outDir: resolve(__dirname, 'dist-web'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        liff: resolve(__dirname, 'web/liff/index.html'),
        staff: resolve(__dirname, 'web/staff/index.html'),
        admin: resolve(__dirname, 'web/admin/index.html'),
      },
    },
  },
})
