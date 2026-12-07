/**
 * Vite 库模式构建：产出 CJS bundle，由 build.mjs 包装成 DSH 的 lazy-CJS 工厂。
 *
 * - classic JSX 转换：避免 `react/jsx-runtime` 说明符
 * - react / react-dom 走宿主模块表（external），不打包第二份 React
 */
import { defineConfig } from 'vite'

export default defineConfig({
  esbuild: { jsx: 'transform' },
  // 库模式不会替换 process.env.NODE_ENV；浏览器里没有 process，
  // 残留的引用会在模块加载时抛 ReferenceError，导致插件静默失效。
  // 除 NODE_ENV 外，个别 rc-* 依赖还留着裸 `process.env`（形如
  // `typeof process < "u" && process.env` 的死代码），一并替换成对象字面量：
  // 两种替换顺序（先长键/先短键）结果都正确。
  define: {
    'process.env.NODE_ENV': '"production"',
    'process.env': '({ NODE_ENV: "production" })',
  },
  build: {
    lib: {
      entry: 'src/client/index.tsx',
      formats: ['cjs'],
      fileName: () => 'client.bundle',
    },
    rollupOptions: {
      external: ['react', 'react-dom', 'react-dom/client'],
    },
    minify: 'oxc',
    target: 'chrome110',
    outDir: 'dist/vite',
    emptyOutDir: true,
    sourcemap: false,
    reportCompressedSize: true,
  },
})
