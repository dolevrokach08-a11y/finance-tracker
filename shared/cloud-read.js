// Read one Firestore document without the streaming channel.
//
// The full Firestore SDK answers getDoc() over its Listen stream, and gives up on it
// when a reply is slow. Measured on 2026-12-24 in Dolev's Chrome over weak Wi-Fi (about
// 200KB/s): users/{uid}/finance/data failed on the stream in 6 of 7 tries, under long
// polling and the SDK's default transport alike, and hung the small reads queued behind
// it. Over one plain HTTPS request the same document arrived every time, usually in
// under 2s and once in 9s - hence the generous limit below.
//
// Firestore Lite is Firebase's own client for exactly that: getDoc() is a single request,
// authenticated by the same signed-in app, and always answered by the server. So it goes
// first, and the streaming SDK is only the fallback.
//
// Reads only. Writes and transactions stay on the full SDK in firebase-config.js.

const LITE_URL = 'https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore-lite.js';

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' timeout')), ms); })
  ]).finally(() => clearTimeout(timer));
}

function demoModeActive() {
  try { return sessionStorage.getItem('demoMode') === 'true'; } catch { return false; }
}

// fb is the firebase-config.js module. Returns read(...path) -> a document snapshot.
// Rejects when both routes fail: a failed read must never look like an empty account.
export function createCloudReader(fb, options = {}) {
  const {
    loadLite = () => import(LITE_URL),
    isDemo = demoModeActive,
    liteTimeoutMs = 20000,
    sdkTimeoutMs = 5000
  } = options;

  return async function read(...path) {
    const viaSdk = () => withTimeout(fb.getDoc(fb.doc(fb.db, ...path)), sdkTimeoutMs, 'Firestore');
    // firebase-config.js owns the demo barrier; Lite would go around it.
    if (isDemo()) return viaSdk();
    try {
      return await withTimeout((async () => {
        const lite = await loadLite();
        return lite.getDoc(lite.doc(lite.getFirestore(fb.auth.app), ...path));
      })(), liteTimeoutMs, 'Firestore Lite');
    } catch (error) {
      console.warn('Direct cloud read failed, trying the streaming SDK:', error && error.message);
      return viaSdk();
    }
  };
}
