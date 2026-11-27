import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  base: '/meishi-app/',
  // The lazily-loaded OpenCV.js chunk (opencvEntry-*.js) is ~15.6 MB by design (wasm embedded), so the
  // limit (kB) is raised just above it. Trade-off: this also silences the warning for other chunks, so
  // check app chunk sizes in the build output (all < 300 kB today) when reviewing bundle changes.
  build: { chunkSizeWarningLimit: 16 * 1024 },
  plugins: [
    vue(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['logo.svg'],
      manifest: {
        name: 'Meishi', short_name: 'Meishi', start_url: '/meishi-app/', scope: '/meishi-app/',
        display: 'standalone', background_color: '#F4F5F7', theme_color: '#2F5BD3',
        icons: [
          { src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png' },
          { src: 'maskable-icon-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
        ]
      },
      workbox: { navigateFallback: '/meishi-app/index.html', globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2}'],
        // OpenCV.js chunk (~15.6 MB, ~4 MB gzip) is NOT precached: it would force every install to
        // download it up front. It is cached on first use of the Capture screen (CacheFirst; file name
        // is content-hashed) and works offline afterwards. Without it, manual cropping still works.
        globIgnores: ['**/opencvEntry-*.js'],
        runtimeCaching: [
          {
            urlPattern: /\/assets\/opencvEntry-[\w-]+\.js$/, handler: 'CacheFirst',
            options: { cacheName: 'opencv', cacheableResponse: { statuses: [200] }, expiration: { maxEntries: 2 } }
          },
          { urlPattern: /^https:\/\/fonts\.googleapis\.com\//, handler: 'StaleWhileRevalidate', options: { cacheName: 'google-fonts-css' } },
          {
            urlPattern: /^https:\/\/fonts\.gstatic\.com\//, handler: 'CacheFirst',
            options: {
              cacheName: 'google-fonts-files',
              cacheableResponse: { statuses: [0, 200] },
              expiration: { maxEntries: 30, maxAgeSeconds: 60 * 60 * 24 * 365 }
            }
          }
        ]
      }
    })
  ],
  test: { environment: 'jsdom', setupFiles: ['fake-indexeddb/auto'] }
})
