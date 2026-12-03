import { createHash } from 'node:crypto';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [{
    name: 'newspull-offline-shell',
    apply: 'build',
    generateBundle(_, bundle) {
      const assets = Object.keys(bundle).filter((path) => path.startsWith('assets/'));
      const revision = createHash('sha256').update(assets.sort().join(',')).digest('hex').slice(0, 12);
      const urls = ['/app.webmanifest', '/theme-init.js', '/icon-192.png', '/icon-512.png', ...assets.map((path) => '/' + path)];

      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: `
const CACHE = 'newspull-reader-${revision}';
const SHELL = ${JSON.stringify(urls)};

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(names
    .filter((name) => name.startsWith('newspull-') && name !== CACHE)
    .map((name) => caches.delete(name)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (SHELL.includes(url.pathname)) {
    event.respondWith(caches.match(url.pathname).then((cached) => cached ?? fetch(event.request)));
  }
});
`,
      });
    },
  }],
});
