import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// 백엔드(`server/`) 위치. 로컬 개발에서 vite dev server 가 /api/* 호출을 이 주소로 proxy 한다.
// 프로덕션에선 nginx 가 같은 origin 의 /api/* 를 처리하므로 이 설정과 무관하다.
const BACKEND_URL = process.env.ERD_BACKEND_URL || 'http://localhost:3001'

/**
 * `main.tsx` sends the first requests and then imports the app. The page asks for
 * the app itself, so that its download does not wait until `main.tsx` has run.
 */
function preloadApp(): Plugin {
  return {
    name: 'preload-app',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, { bundle = {} }) {
        const app = Object.values(bundle).find((file) =>
          file.type === 'chunk' && file.facadeModuleId?.endsWith('/src/start.tsx'))
        if (app?.type !== 'chunk') throw new Error('The chunk of src/start.tsx is missing')
        return [app.fileName, ...app.imports].filter((file) => !html.includes(file)).map((file) => ({
          tag: 'link',
          attrs: { rel: 'modulepreload', crossorigin: true, href: `/${file}` },
          injectTo: 'head',
        }))
      },
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), preloadApp()],
  build: {
    // The nginx example sets `font-src 'self'`, which blocks fonts inlined as data: URLs.
    assetsInlineLimit: (filePath) => (filePath.endsWith('.woff2') ? false : undefined),
  },
  server: {
    proxy: {
      '/api': {
        target: BACKEND_URL,
        changeOrigin: true,
      },
    },
  },
})
