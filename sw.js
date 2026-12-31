// Bump this version on every deploy to invalidate the cache.
// It must match the ?v= on the CSS and JS links in index.html: Cloudflare caches
// those files but not the HTML, so unversioned URLs can pair new HTML with old JS.
const CACHE_VERSION = 7;
const CACHE_NAME = `habitual-v${CACHE_VERSION}`;
const STATIC_ASSETS = [
    '/',
    '/index.html',
    `/css/fonts.css?v=${CACHE_VERSION}`,
    `/css/style.css?v=${CACHE_VERSION}`,
    `/js/quotes.js?v=${CACHE_VERSION}`,
    `/js/storage.js?v=${CACHE_VERSION}`,
    `/js/sync.js?v=${CACHE_VERSION}`,
    `/js/training-data.js?v=${CACHE_VERSION}`,
    `/js/training.js?v=${CACHE_VERSION}`,
    `/js/app.js?v=${CACHE_VERSION}`,
    '/manifest.json',
    '/assets/favicon-light.svg',
    '/assets/favicon-dark.svg',
    '/assets/icon-light-192.png',
    '/assets/icon-light-512.png',
    '/assets/fonts/manrope-latin-ext.woff2',
    '/assets/fonts/manrope-latin.woff2',
    '/assets/fonts/plus-jakarta-sans-italic-latin-ext.woff2',
    '/assets/fonts/plus-jakarta-sans-italic-latin.woff2',
    '/assets/fonts/plus-jakarta-sans-latin-ext.woff2',
    '/assets/fonts/plus-jakarta-sans-latin.woff2',
    `/assets/fonts/material-symbols-outlined.woff2?v=${CACHE_VERSION}`,
];

self.addEventListener('install', (e) => {
    e.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(STATIC_ASSETS.map((url) => new Request(url, { cache: 'reload' }))))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (e) => {
    e.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(
                keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
            ))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (e) => {
    const url = new URL(e.request.url);

    // Network-first for sync API calls
    if (url.hostname.includes('workers.dev')) {
        e.respondWith(fetch(e.request));
        return;
    }

    // Cache-first for static assets
    e.respondWith(
        caches.match(e.request)
            .then((cached) => cached || fetch(e.request))
    );
});
