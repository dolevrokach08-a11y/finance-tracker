import {
    isDemoMode,
    exitDemoMode,
    ensureDemoStorageSandbox,
    getDemoUser,
    generateDemoFinanceData,
    generateDemoPortfolioData,
    generateDemoMortgageData,
} from '../../demo-data.js';
import { SyncBus } from '../../shared/sync-bus.js';
import { createCloudReader } from '../../shared/cloud-read.js';

const DATASETS = [
    { id: 'portfolio', collection: 'portfolio', localKey: 'portfolio', metaKey: 'portfolio_sync_meta' },
    { id: 'finance', collection: 'finance', localKey: 'financeTrackerData', metaKey: 'financeTrackerData_meta' },
    { id: 'mortgage', collection: 'mortgage', localKey: 'mortgageData', metaKey: 'mortgage_sync_meta' },
];

function readJSON(key, fallback = null) {
    try {
        const raw = localStorage.getItem(key);
        return raw == null ? fallback : JSON.parse(raw);
    } catch {
        return fallback;
    }
}

// A cloud document carries the writer stamp alongside the account data. Only
// the data belongs in localStorage — leaving the stamp in means the next save
// pushes sync bookkeeping back up as if it were part of the portfolio.
function cloudPayload(cloud) {
    const copy = { ...(cloud || {}) };
    const stampFields = (typeof globalThis !== 'undefined' && globalThis.FTDevice?.STAMP_FIELDS) || ['lastWriterId', 'lastWriterLabel'];
    stampFields.forEach(field => { delete copy[field]; });
    return copy;
}

function readLocalData(demo = false) {
    if (demo) {
        // Read the seeded sandbox first. The generators randomise several amounts
        // on every call, so generating here made this screen disagree with the
        // legacy pages, which read what seedDemoStorage() wrote once.
        return {
            finance: readJSON('financeTrackerData', null) || generateDemoFinanceData(),
            portfolio: readJSON('portfolio', null) || generateDemoPortfolioData(),
            mortgage: readJSON('mortgageState', null) || generateDemoMortgageData(),
            cachedTwr: null,
            // The demo sandbox is isolated localStorage, so a summary written
            // there by finance.html describes the demo data — same contract as
            // the real path, and it keeps the two demo screens agreeing.
            cachedFinance: readJSON('finance_cachedSummary', null),
        };
    }
    const finance = readJSON('financeTrackerData', demo ? generateDemoFinanceData() : null);
    const portfolio = readJSON('portfolio', demo ? generateDemoPortfolioData() : null);
    const mortgage = readJSON('mortgageData', readJSON('mortgage', null));
    const cachedTwr = readJSON('portfolio_cachedTWR', null);
    const cachedFinance = readJSON('finance_cachedSummary', null);
    return { finance, portfolio, mortgage, cachedTwr, cachedFinance };
}

// The legacy pages stamp every cloud write with the writing browser's id, so
// that conflict checks can ask "did a DIFFERENT device write this?" rather than
// "did the timestamp move?" — the second question is also true for this
// browser's own writes from a second tab or from tax-optimizer.html. This
// module was asking the timestamp question and had no idea the stamp existed.
function device() {
    return typeof globalThis !== 'undefined' ? globalThis.FTDevice : null;
}

function canReplaceLocal(dataset, cloud) {
    const meta = readJSON(dataset.metaKey, null);
    // Local edits that never reached the cloud always win; nothing below may
    // overwrite them.
    if (meta?.hasUnsyncedChanges) return false;

    const cloudModified = cloud?.lastModified || null;
    if (cloudModified && meta?.localLastModified && cloudModified <= meta.localLastModified) return false;
    if (!cloudModified && localStorage.getItem(dataset.localKey) === JSON.stringify(cloudPayload(cloud))) return false;
    return true;
}

export async function createFirebaseSession(store) {
    let firebase = null;
    let readCloudDoc = null;
    let currentUser = null;
    let unsubscribeSync = null;
    const demo = isDemoMode();
    if (demo) ensureDemoStorageSandbox();

    store.setState({
        session: { status: 'connecting', user: null, isDemo: demo },
        // Never expose the plain cache before Firebase confirms which user owns
        // it. login.html normally performs the swap first, but deep links must
        // remain safe too.
        data: demo ? readLocalData(true) : { finance: null, portfolio: null, mortgage: null, cachedTwr: null },
        cloud: { status: demo ? 'demo' : 'idle', updatedAt: null },
    }, 'session:bootstrap');

    async function refreshFromCloud() {
        if (demo || !firebase || !currentUser) return;
        store.setState({ cloud: { status: 'syncing', updatedAt: store.getState().cloud?.updatedAt || null } }, 'cloud:syncing');

        let changed = false;
        let successfulReads = 0;
        let foreignWrite = false;
        await Promise.all(DATASETS.map(async dataset => {
            try {
                // Three separate requests. On the SDK's one stream, a stall on the large
                // finance document took the other two down with it.
                const snapshot = await readCloudDoc('users', currentUser.uid, dataset.collection, 'data');
                successfulReads += 1;
                if (!snapshot.exists()) return;
                const cloud = snapshot.data();
                if (!canReplaceLocal(dataset, cloud)) return;
                // Unstamped docs predate the stamp; treat them as ours rather
                // than raising a false alarm about a device that may not exist.
                if (cloud?.lastWriterId && !device()?.wroteIt(cloud)) foreignWrite = true;
                localStorage.setItem(dataset.localKey, JSON.stringify(cloudPayload(cloud)));
                if (cloud.lastModified) {
                    localStorage.setItem(dataset.metaKey, JSON.stringify({
                        localLastModified: cloud.lastModified,
                        cloudLastModified: cloud.lastModified,
                        hasUnsyncedChanges: false,
                    }));
                }
                changed = true;
            } catch (error) {
                console.warn(`[session] ${dataset.id} refresh failed`, error);
            }
        }));

        const updatedAt = successfulReads ? Date.now() : store.getState().cloud?.updatedAt || null;
        store.setState({
            ...(changed ? { data: readLocalData(false) } : {}),
            cloud: {
                status: successfulReads ? 'ready' : 'offline',
                updatedAt,
                // Read-only screen, so there is nothing to reconcile — but the
                // user should be able to tell that what changed under them came
                // from somewhere else.
                fromAnotherDevice: changed && foreignWrite,
            },
        }, changed ? 'cloud:refreshed' : 'cloud:settled');
    }

    async function logout() {
        if (demo) {
            exitDemoMode();
            window.location.replace('login.html');
            return;
        }
        if (window.UserStorage) window.UserStorage.clearOnLogout();
        if (firebase?.auth) await firebase.signOut(firebase.auth);
        window.location.replace('login.html');
    }

    if (demo) {
        currentUser = getDemoUser();
        store.setState({
            session: { status: 'ready', user: currentUser, isDemo: true },
            cloud: { status: 'demo', updatedAt: Date.now() },
        }, 'session:demo-ready');
    } else {
        firebase = await import('../../firebase-config.js');
        readCloudDoc = createCloudReader(firebase, { liteTimeoutMs: 15000 });
        currentUser = await new Promise(resolve => {
            let stop = () => {};
            stop = firebase.onAuthStateChanged(firebase.auth, user => {
                stop();
                resolve(user || null);
            });
        });

        if (!currentUser) {
            window.location.replace('login.html');
            return { logout, refresh: refreshFromCloud, destroy() {} };
        }

        if (window.UserStorage) window.UserStorage.syncToUser(currentUser.uid);
        store.setState({
            session: { status: 'ready', user: currentUser, isDemo: false },
            data: readLocalData(false),
            cloud: { status: navigator.onLine ? 'syncing' : 'offline', updatedAt: null },
        }, 'session:ready');
        refreshFromCloud();
    }

    unsubscribeSync = SyncBus.subscribe(() => {
        store.setState({ data: readLocalData(demo) }, 'data:external-change');
        if (!demo) refreshFromCloud();
    });

    return {
        logout,
        refresh: refreshFromCloud,
        destroy() { unsubscribeSync?.(); },
    };
}
