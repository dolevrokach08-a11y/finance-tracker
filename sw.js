// Service Worker for ALLMON PWA
//
// Bump SHELL_CACHE on every deploy that ships changed HTML/JS — the activate
// handler purges the old cache, guaranteeing the new shell replaces any stale
// cached firebase-config.js / *.html (the "change doesn't show up live" gotcha).
//
// VENDOR_CACHE is versioned separately and deliberately survives shell bumps.
// Everything in it is fetched from a URL that names its own version (pinned CDN
// paths, /vendor/<lib>-<version>.js, /firebasejs/10.7.1/...), so a cache hit can
// never be stale — a different version is a different URL. Without this split,
// every deploy would also throw away the third-party bytes and the cache-first
// win would evaporate exactly when the user reloads to get the new code.
const SHELL_CACHE = 'finance-tracker-v76';
const VENDOR_CACHE = 'finance-tracker-vendor-v1';
const KEEP = [SHELL_CACHE, VENDOR_CACHE];

// Everything this app is allowed to delete. The activate handler used to purge
// every cache name it did not recognise, which is every cache on the origin —
// including ones this worker never created. On github.io the origin is shared
// with every other project published under the same user, so "not mine" was
// being read as "safe to delete". Scope the purge to our own prefix and leave
// the rest of the origin alone; an unknown name is now someone else's, not
// garbage.
const CACHE_PREFIX = 'finance-tracker-';
function isOurCache(name) {
  return typeof name === 'string' && name.startsWith(CACHE_PREFIX);
}

// Scope-relative, not absolute. Absolute '/finance-tracker/...' paths 404 under
// `npx vite` at the repo root, and because cache.addAll is atomic that made the
// whole precache silently empty in local dev.
const SCOPE = new URL('./', self.registration.scope).pathname;
const PRECACHE = [
  '',
  'app.html',
  'app/shell.css',
  'app/main.js',
  'app/core/store.js',
  'app/core/router.js',
  'app/core/firebase-session.js',
  'app/modules/home/home.html',
  'app/modules/home/home.css',
  'app/modules/home/home.js',
  'app/modules/home/metrics.js',
  'index.html',
  'login.html',
  'mortgage.html',
  'tax-optimizer.html',
  'shared/theme.css',
  'shared/brand.css',
  'shared-theme.css',
  'shared/user-storage.js',
  'shared/data.js',
  'shared/splits.js',
  'shared/group-allocation.js',
  'shared/load-script.js',
  'shared/nav.js',
  'shared/cloud-read.js',
  // Bank of Israel's published average rates. Precached because the penalty screen
  // derives both of its rate inputs from it; without it the screen falls back to
  // asking for them by hand.
  'data/boi-mortgage-rates.json',
  'manifest.json',
  'icons/favicon-32.png',
  'icons/allmon-mark.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-192.png',
  'icons/icon-maskable-512.png'
].map(p => SCOPE + p);
// portfolio.html (842KB) and finance.html (648KB) are deliberately NOT precached:
// pulling 1.5MB of HTML during install competes for bandwidth with the page the
// user is actually looking at. The runtime handler caches them on first visit.

// Requests that must reach the network untouched. Firestore's long-poll channel
// and the auth endpoints break if a SW mediates them, and the CF Worker proxies
// live prices — caching any of these would serve stale money data.
const NEVER_INTERCEPT = [
  'firestore.googleapis.com',
  'firebaseinstallations.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'workers.dev',
  // api.anthropic.com used to be listed here, from when the page called it
  // directly. Nothing in this app does any more — the Worker holds the key —
  // and a cross-origin host that is not in CACHEABLE_HOSTS already falls
  // through untouched, so the entry described a request that cannot happen.
  'finance.yahoo.com'
];

// Cross-origin hosts whose URLs carry a version, so cache-first is safe.
// Everything else now lives under vendor/ on our own origin. jsdelivr stays for
// tesseract.js, which is loaded on demand and deliberately not self-hosted.
const CACHEABLE_HOSTS = [
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'www.gstatic.com',   // firebasejs/10.7.1/* — version is in the path
  'cdn.jsdelivr.net'   // tesseract.js only
];

// Install - cache the shell
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(cache =>
      // Individual adds, not addAll: addAll is atomic, so one 404 discards
      // every other entry and the failure is invisible.
      //
      // cache: 'reload' is essential, not tidiness. cache.add() goes through the
      // browser's HTTP cache, and GitHub Pages serves assets with max-age=600 —
      // so a freshly-installed worker would happily precache the version from up
      // to ten minutes BEFORE the deploy, then serve it as if it were current.
      // That is a stale deploy with a brand new cache name on it, which is the
      // one failure this whole versioning scheme exists to prevent. Observed:
      // shared/theme.css was live on the server with new rules while the browser
      // kept using the previous copy out of the v38 precache.
      Promise.allSettled(PRECACHE.map(url =>
        fetch(new Request(url, { cache: 'reload' }))
          .then(res => res.ok ? cache.put(url, res) : Promise.reject(new Error(res.status + ' ' + url)))
      )).then(results => {
        const failed = results.filter(r => r.status === 'rejected').length;
        console.log('📦 Cached app shell', results.length - failed, '/', results.length, 'into', SHELL_CACHE);
        results.forEach((r, i) => { if (r.status === 'rejected') console.warn('  ✗', PRECACHE[i], String(r.reason)); });
      })
    // skipWaiting() belongs INSIDE the waitUntil chain, not beside it. Called
    // synchronously alongside it, the new worker was still installing when it
    // ran and the request was dropped — it sat in `waiting` forever while the
    // previous worker kept serving, which meant `activate` never ran and old
    // caches were never purged. Observed live: v36 installed with 14 entries
    // while v35 stayed active with 25. That silently defeats the whole
    // bump-the-cache-name deploy discipline.
    ).then(() => self.skipWaiting())
  );
});

// Activate - clean caches we no longer keep
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(names => Promise.all(
      names.map(name => {
        if (isOurCache(name) && !KEEP.includes(name)) {
          console.log('🗑️ Deleting old cache:', name);
          return caches.delete(name);
        }
      })
    ))
  );
  self.clients.claim();
});

function cacheFirst(request, cacheName) {
  return caches.match(request).then(hit => {
    if (hit) return hit;
    return fetch(request).then(response => {
      // Opaque responses (status 0) are what cross-origin scripts and fonts
      // without CORS look like. The old handler's `status === 200 &&
      // type === 'basic'` test rejected exactly those, which is why no CDN
      // asset was ever cached. Store them; just never inspect them.
      if (response && (response.ok || response.type === 'opaque')) {
        const copy = response.clone();
        caches.open(cacheName).then(cache => cache.put(request, copy));
      }
      return response;
    });
  });
}

function staleWhileRevalidate(request) {
  return caches.match(request).then(hit => {
    // Same reason as the precache above: revalidating through the HTTP cache can
    // "refresh" an entry with a copy that is itself up to ten minutes stale.
    // 'no-cache' still sends a conditional request, so an unchanged file costs a
    // 304 rather than a full download.
    const revalidate = hit ? new Request(request, { cache: 'no-cache' }) : request;
    const network = fetch(revalidate).then(response => {
      if (response && response.ok && response.type === 'basic') {
        const copy = response.clone();
        caches.open(SHELL_CACHE).then(cache => cache.put(request, copy));
      }
      return response;
    }).catch(() => hit);
    return hit || network;
  });
}

function networkFirstWithTimeout(request, ms) {
  return new Promise(resolve => {
    let settled = false;
    const done = res => { if (!settled) { settled = true; resolve(res); } };

    const timer = setTimeout(() => {
      caches.match(request).then(hit => { if (hit) done(hit); });
    }, ms);

    fetch(request).then(response => {
      clearTimeout(timer);
      if (response && response.ok && response.type === 'basic') {
        const copy = response.clone();
        caches.open(SHELL_CACHE).then(cache => cache.put(request, copy));
      }
      done(response);
    }).catch(() => {
      clearTimeout(timer);
      caches.match(request).then(hit => done(hit || Response.error()));
    });
  });
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return; // never mediate writes

  const url = new URL(request.url);
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return;
  if (NEVER_INTERCEPT.some(host => url.hostname.includes(host))) return;

  // HTML navigations stay network-first on purpose. All of this app's logic
  // lives inline inside the HTML, so serving a stale document means serving
  // stale application code. The timeout only decides how long we wait before
  // falling back to the cached copy, which is what makes offline work.
  if (request.mode === 'navigate') {
    event.respondWith(networkFirstWithTimeout(request, 2500));
    return;
  }

  if (url.origin === self.location.origin) {
    if (url.pathname.endsWith('/data/boi-exchange-rates.json')) {
      // Refreshed twice a week. Serving the cached copy first would price a recent
      // purchase at last visit's rate; offline still gets the cached one.
      event.respondWith(networkFirstWithTimeout(request, 6000));
    } else if (url.pathname.includes('/vendor/')) {
      event.respondWith(cacheFirst(request, VENDOR_CACHE));
    } else {
      event.respondWith(staleWhileRevalidate(request));
    }
    return;
  }

  if (CACHEABLE_HOSTS.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) {
    event.respondWith(cacheFirst(request, VENDOR_CACHE));
  }
  // anything else cross-origin: fall through to the network untouched
});
