(function () {
    'use strict';

    const RULES_STORAGE_KEY = 'd2_armor_manager_rules_v2';
    const EXT_RULES_KEY = 'd2am_rules_v2';
    const EXT_WATERMARK_KEY = 'd2am_feed_watermark';
    const EXT_WISHLIST_KEY = 'd2am_wishlist_prefs';

    // Armor Manager site: sync localStorage <-> chrome.storage.local
    if (!location.hostname.endsWith('destinyitemmanager.com')) {
        chrome.storage.local.get([EXT_RULES_KEY], (res) => {
            try {
                const extRaw = res[EXT_RULES_KEY] || '';
                const lsRaw = localStorage.getItem(RULES_STORAGE_KEY) || '';
                if (extRaw) {
                    const extObj = JSON.parse(extRaw);
                    const lsObj = lsRaw ? JSON.parse(lsRaw) : null;
                    if (!lsObj || (extObj.updatedAt && (!lsObj.updatedAt || extObj.updatedAt > lsObj.updatedAt))) {
                        localStorage.setItem(RULES_STORAGE_KEY, extRaw);
                    }
                } else if (lsRaw) {
                    chrome.storage.local.set({ [EXT_RULES_KEY]: lsRaw });
                }
            } catch (e) {
                console.warn('[D2 Tool Suite] Sync error:', e);
            }
        });

        const pushLocalToExt = () => {
            try {
                const raw = localStorage.getItem(RULES_STORAGE_KEY);
                if (raw) chrome.storage.local.set({ [EXT_RULES_KEY]: raw });
            } catch {}
        };
        window.addEventListener('d2am-rules-updated', pushLocalToExt);
        window.addEventListener('storage', (e) => {
            if (e.key === RULES_STORAGE_KEY) pushLocalToExt();
        });
        return;
    }

    // DIM site: bridge chrome.storage.local <-> MAIN world script
    function pushAllToMain() {
        chrome.storage.local.get([EXT_RULES_KEY, EXT_WATERMARK_KEY, EXT_WISHLIST_KEY], (res) => {
            window.postMessage({
                source: 'd2am_ext_bridge',
                type: 'D2AM_SYNC_STATE',
                payload: {
                    rulesRaw: res[EXT_RULES_KEY] || '',
                    watermark: res[EXT_WATERMARK_KEY] || '0',
                    wishlist: res[EXT_WISHLIST_KEY] || null
                }
            }, '*');
        });
    }

    window.addEventListener('message', (e) => {
        if (e.source !== window || !e.data || e.data.source !== 'd2am_main_world') return;
        if (e.data.type === 'D2AM_REQUEST_STATE') {
            pushAllToMain();
        } else if (e.data.type === 'D2AM_SAVE_KEY') {
            const { key, value } = e.data.payload || {};
            if (key) chrome.storage.local.set({ [key]: value });
        }
    });

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes[EXT_RULES_KEY] || changes[EXT_WATERMARK_KEY] || changes[EXT_WISHLIST_KEY]) {
            pushAllToMain();
        }
    });

    pushAllToMain();
})();
