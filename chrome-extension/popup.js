const BASE_URL = 'https://raw.githubusercontent.com/charlesxcaliber/DIMAegisWeaponWishlist/main/';
const WISHLIST_KEY = 'd2am_wishlist_prefs';
const RULES_KEY = 'd2am_rules_v2';

let currentRank = 'F';
let currentPPC = '0';

function getWishlistUrl() {
    return `${BASE_URL}MrCharlesWishlist_MR${currentRank}_PPC${currentPPC}.txt`;
}

function updateUI() {
    document.querySelectorAll('.rank-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.val === currentRank);
    });
    document.querySelectorAll('.ppc-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.val === currentPPC);
    });
    document.getElementById('wl-summary').innerText = `${currentRank}+ · ${currentPPC} PPC`;
    document.getElementById('wl-url').value = getWishlistUrl();
}

function saveWishlistPrefs() {
    const url = getWishlistUrl();
    chrome.storage.local.set({
        [WISHLIST_KEY]: { rank: currentRank, ppc: currentPPC, url, updatedAt: Date.now() }
    });
}

document.addEventListener('DOMContentLoaded', () => {
    chrome.storage.local.get([WISHLIST_KEY, RULES_KEY], (res) => {
        if (res[WISHLIST_KEY]) {
            currentRank = res[WISHLIST_KEY].rank || 'F';
            currentPPC = res[WISHLIST_KEY].ppc || '0';
        }
        updateUI();

        try {
            const parsed = res[RULES_KEY] ? JSON.parse(res[RULES_KEY]) : null;
            const count = parsed && Array.isArray(parsed.rules) ? parsed.rules.length : 0;
            document.getElementById('rules-count').innerText = `${count} rule${count === 1 ? '' : 's'}`;
        } catch {
            document.getElementById('rules-count').innerText = '0 rules';
        }
    });

    document.querySelectorAll('.rank-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            currentRank = btn.dataset.val;
            updateUI();
            saveWishlistPrefs();
        });
    });

    document.querySelectorAll('.ppc-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            currentPPC = btn.dataset.val;
            updateUI();
            saveWishlistPrefs();
        });
    });

    document.getElementById('btn-copy-wl').addEventListener('click', async () => {
        const url = getWishlistUrl();
        try {
            await navigator.clipboard.writeText(url);
            document.getElementById('wl-status').innerText = 'Copied wishlist URL!';
        } catch {
            const inp = document.getElementById('wl-url');
            inp.select();
            document.execCommand('copy');
            document.getElementById('wl-status').innerText = 'Copied wishlist URL!';
        }
        setTimeout(() => { document.getElementById('wl-status').innerText = ''; }, 2500);
    });

    document.getElementById('btn-apply-wl').addEventListener('click', () => {
        saveWishlistPrefs();
        document.getElementById('wl-status').innerText = 'Saved! Open/active DIM tabs will apply it automatically.';
        setTimeout(() => { document.getElementById('wl-status').innerText = ''; }, 3000);
    });
});
