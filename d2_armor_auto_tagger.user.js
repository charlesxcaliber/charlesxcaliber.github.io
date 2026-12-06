// ==UserScript==
// @name         Destiny 2 Armor Auto-Tagger for DIM
// @namespace    https://charlesxcaliber.github.io/
// @version      1.0.0
// @description  Syncs rules from Destiny 2 Armor Manager and automatically tags DIM armor via DIM's official CSV Export/Import workflow.
// @author       MrCharles
// @match        https://app.destinyitemmanager.com/*
// @match        https://charlesxcaliber.github.io/*
// @match        http://localhost/*
// @match        http://127.0.0.1/*
// @require      https://cdnjs.cloudflare.com/ajax/libs/PapaParse/5.4.1/papaparse.min.js
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @connect      www.bungie.net
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const RULES_STORAGE_KEY = 'd2_armor_manager_rules_v2';
    const GM_RULES_KEY = 'd2am_rules_v2';
    const BUNGIE_ROOT = 'https://www.bungie.net';
    const API_KEY = 'd7873948e4c74594845880f5aafa9b81';
    const MASTER_CLASSES = ['Titan', 'Hunter', 'Warlock'];

    // =========================================================================
    // PART 1: Armor Manager Host -> Auto-sync rules to GM storage
    // =========================================================================
    if (location.hostname !== 'app.destinyitemmanager.com') {
        function syncFromLocalStorage() {
            try {
                const raw = localStorage.getItem(RULES_STORAGE_KEY);
                if (raw) {
                    GM_setValue(GM_RULES_KEY, raw);
                }
            } catch (e) {
                console.warn('[D2 Auto-Tagger] Failed to sync rules:', e);
            }
        }

        syncFromLocalStorage();
        window.addEventListener('d2am-rules-updated', syncFromLocalStorage);
        window.addEventListener('storage', (e) => {
            if (e.key === RULES_STORAGE_KEY) syncFromLocalStorage();
        });
        return;
    }

    // =========================================================================
    // PART 2: DIM Host -> Manifest Cache + Rule Engine + CSV Bridge
    // =========================================================================
    const DB_NAME = 'D2ArmorAutoTaggerManifestDB';
    const DB_VERSION = 1;
    const STORE_NAME = 'manifest_data';

    let manifest = { items: null, sets: null };
    let isManifestLoaded = false;
    let autoInterceptEnabled = true;
    let lastProcessedCsv = null;
    let lastStats = null;
    let widgetExpanded = false;

    const blobRegistry = new WeakMap();

    // --- IndexedDB helpers ---
    function openDB() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onerror = (e) => reject(e);
            req.onsuccess = (e) => resolve(e.target.result);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME);
                }
            };
        });
    }

    async function getCachedManifest(key) {
        try {
            const db = await openDB();
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readonly');
                const req = tx.objectStore(STORE_NAME).get(key);
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            });
        } catch {
            return null;
        }
    }

    async function setCachedManifest(key, data) {
        try {
            const db = await openDB();
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                const req = tx.objectStore(STORE_NAME).put(data, key);
                req.onsuccess = () => resolve();
                req.onerror = () => reject(req.error);
            });
        } catch (e) {
            console.warn('[D2 Auto-Tagger] IndexedDB cache error:', e);
        }
    }

    function gmFetchJson(url, headers = {}) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                headers,
                onload: (res) => {
                    if (res.status >= 200 && res.status < 300) {
                        try {
                            resolve(JSON.parse(res.responseText));
                        } catch (err) {
                            reject(err);
                        }
                    } else {
                        reject(new Error(`HTTP ${res.status}`));
                    }
                },
                onerror: (err) => reject(err)
            });
        });
    }

    async function fetchWithCache(path) {
        const cached = await getCachedManifest(path);
        if (cached) return cached;
        const data = await gmFetchJson(BUNGIE_ROOT + path);
        await setCachedManifest(path, data);
        return data;
    }

    async function initManifest() {
        updateWidgetStatus('Syncing Bungie Manifest...');
        try {
            const info = await gmFetchJson(`${BUNGIE_ROOT}/Platform/Destiny2/Manifest/`, { 'X-API-Key': API_KEY });
            const paths = info.Response.jsonWorldComponentContentPaths.en;
            const [itemsData, setsData] = await Promise.all([
                fetchWithCache(paths.DestinyInventoryItemDefinition),
                fetchWithCache(paths.DestinyEquipableItemSetDefinition)
            ]);
            manifest.items = itemsData;
            manifest.sets = setsData;
            isManifestLoaded = true;
            updateWidgetStatus('Ready');
        } catch (e) {
            console.error('[D2 Auto-Tagger] Manifest load failed:', e);
            updateWidgetStatus('Manifest offline (name fallback)');
        }
    }

    // --- Rule Loading ---
    function loadSavedConfig() {
        try {
            const raw = GM_getValue(GM_RULES_KEY, '');
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || !Array.isArray(parsed.rules)) return null;
            return {
                rules: parsed.rules,
                keepUnspecified: !!parsed.keepUnspecified,
                keepLoadouts: parsed.keepLoadouts !== undefined ? parsed.keepLoadouts : true,
                processExotics: parsed.processExotics !== undefined ? parsed.processExotics : true
            };
        } catch {
            return null;
        }
    }

    // --- Shared Armor Evaluation Engine (mirrors armor_manager.html) ---
    function capStats(s) {
        if (!s) return 'None';
        s = s.toString().trim();
        return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : 'None';
    }

    function isRowExotic(row) {
        const clean = (v) => (v || '').toString().trim().toLowerCase();
        return ['Tier', 'Rarity', 'Equippable'].some((k) => clean(row[k]) === 'exotic');
    }

    function getSlotGroup(row) {
        const t = (row['Type'] || row['Slot'] || row['Armor Slot'] || '').toLowerCase();
        if (t.includes('helmet') || t.includes('mask') || t.includes('casque') || t.includes('hood') || t.includes('cowl') || t.includes('cover') || t.includes('helm')) return 'Helmets';
        if (t.includes('gauntlet') || t.includes('grip') || t.includes('glove') || t.includes('wrap') || t.includes('grasp')) return 'Gauntlets';
        if (t.includes('chest') || t.includes('vest') || t.includes('robe') || t.includes('plate') || t.includes('harness') || t.includes('cuirass') || t.includes('rig') || t.includes('heart')) return 'Chest Armor';
        if (t.includes('leg') || t.includes('boot') || t.includes('stride') || t.includes('pant') || t.includes('greave') || t.includes('step')) return 'Leg Armor';
        if (t.includes('cloak') || t.includes('mark') || t.includes('bond') || t.includes('class item')) return 'Class Items';
        return 'Other';
    }

    function getArmorSet(name, hash) {
        if (isManifestLoaded && hash && manifest.items[hash]) {
            const setHash = manifest.items[hash].equippingBlock?.equipableItemSetHash;
            if (setHash && manifest.sets[setHash]) {
                return manifest.sets[setHash].displayProperties?.name || name;
            }
        }
        const slotWords = ['helmet', 'helm', 'mask', 'hood', 'cowl', 'cover', 'casque', 'crown', 'head', 'visage', 'face', 'coronet', 'horn', 'gauntlets', 'grips', 'gloves', 'wraps', 'grasps', 'brace', 'paws', 'arms', 'grip', 'glove', 'pauldron', 'pauldrons', 'manipulators', 'sunbracers', 'karnstein', 'claws', 'chest armor', 'plate', 'vestment', 'vestments', 'vest', 'harness', 'cuirass', 'rig', 'heart', 'robes', 'robe', 'mantle', 'jacket', 'tunic', 'leg armor', 'boots', 'strides', 'pants', 'greaves', 'steps', 'shoes', 'legs', 'stand asides', 'treads', 'stompers', 'strut', 'titan mark', 'hunter cloak', 'warlock bond', 'mark', 'bond', 'cloak', 'band'];
        const words = name.split(' ');
        while (words.length > 1) {
            const lastWord = words[words.length - 1].toLowerCase();
            const lastTwoWords = words.length > 2 ? words[words.length - 2].toLowerCase() + ' ' + lastWord : '';
            if (slotWords.includes(lastTwoWords)) words.splice(-2, 2);
            else if (slotWords.includes(lastWord)) words.pop();
            else break;
        }
        return words.join(' ').trim();
    }

    function getItemClass(row) {
        const eq = (row['Equippable'] || row['Class'] || '').toString().trim().toLowerCase();
        if (eq === 'titan') return 'Titan';
        if (eq === 'hunter') return 'Hunter';
        if (eq === 'warlock') return 'Warlock';
        return 'Unknown';
    }

    function ruleMatchesClass(rule, itemClass) {
        if (rule.type !== 'Set' && rule.type !== 'SetList' && rule.type !== 'AllSets') return true;
        if (!Array.isArray(rule.classes) || itemClass === 'Unknown') return true;
        return rule.classes.includes(itemClass);
    }

    function evaluateArmor(rows, config) {
        const { rules, keepUnspecified, keepLoadouts, processExotics } = config;
        let keptCount = 0;
        const processedItems = [];
        const keptSignatures = new Set();
        const itemsByRule = {};
        const unspecifiedItems = [];

        rows.forEach((row, rowIndex) => {
            const clean = (v) => (v || '').toString().trim();
            const name = clean(row['Name']);
            if (!name) return;

            const hash = clean(row['Hash']) || clean(row['Item Hash']) || clean(row['ItemHash']);
            const isExotic = isRowExotic(row);
            const tierStr = (clean(row['Tier']) || clean(row['Rarity']) || '').toLowerCase();
            let tierNum = 0;
            if (isExotic) tierNum = 6;
            else if (tierStr === 'legendary') tierNum = 5;
            else if (tierStr === 'rare') tierNum = 4;
            else if (tierStr === 'uncommon') tierNum = 3;
            else if (tierStr === 'common') tierNum = 2;

            const baseTotal = Number(row['Total (Base)']) || Number(row['Total']) || 0;
            const set = isExotic ? null : getArmorSet(name, hash);
            const arch = capStats(clean(row['Archetype']) || clean(row['Archetypes']) || 'Standard');
            const tert = capStats(clean(row['Tertiary Stat']) || clean(row['TertiaryStat']) || clean(row['Tertiary']) || 'None');
            const tuning = capStats(clean(row['Tuning Stat']) || clean(row['TuningStat']) || clean(row['Tuning']) || 'None');
            const slot = getSlotGroup(row);
            const itemClass = getItemClass(row);
            const inLoadout = clean(row['Loadouts']) !== '';

            const itemObj = { original: row, name, arch, tert, tuning, slot, itemClass, tierNum, baseTotal, inLoadout, rowIndex, finalTag: 'junk' };

            if (isExotic && !processExotics) {
                itemObj.finalTag = row['Tag'] || '';
                itemObj.isIgnored = true;
                processedItems.push(itemObj);
                return;
            }

            const matchedRule = rules.find((r) => r.type === 'Exotic' && r.target === name)
                || rules.find((r) => r.type === 'Piece' && r.target === name)
                || rules.find((r) => r.type === 'Set' && r.target === set && ruleMatchesClass(r, itemClass))
                || rules.find((r) => r.type === 'SetList' && Array.isArray(r.sets) && r.sets.includes(set) && ruleMatchesClass(r, itemClass))
                || rules.find((r) => r.type === 'AllSets' && ruleMatchesClass(r, itemClass))
                || rules.find((r) => r.type === 'Archetype' && r.target === arch);

            if (matchedRule) {
                if (!itemsByRule[matchedRule.id]) itemsByRule[matchedRule.id] = [];
                itemsByRule[matchedRule.id].push(itemObj);
            } else {
                unspecifiedItems.push(itemObj);
            }
            processedItems.push(itemObj);
        });

        function tryKeepItem(item) {
            if (item.finalTag === 'keep') return true;
            const sig = `${item.name}|${item.arch}|${item.tert}|${item.tuning}`;
            if (!keptSignatures.has(sig)) {
                item.finalTag = 'keep';
                keptSignatures.add(sig);
                return true;
            }
            return false;
        }

        if (keepLoadouts) {
            processedItems.forEach((item) => {
                if (item.inLoadout && !item.isIgnored) tryKeepItem(item);
            });
        }

        if (keepUnspecified) {
            unspecifiedItems.sort((a, b) => {
                if (keepLoadouts && a.inLoadout !== b.inLoadout) return a.inLoadout ? -1 : 1;
                if (b.tierNum !== a.tierNum) return b.tierNum - a.tierNum;
                return b.baseTotal - a.baseTotal;
            });
            unspecifiedItems.forEach((item) => tryKeepItem(item));
        }

        for (const ruleId in itemsByRule) {
            const rule = rules.find((r) => r.id === ruleId);
            const ruleItems = itemsByRule[ruleId];
            const itemsByName = {};
            ruleItems.forEach((item) => {
                if (!itemsByName[item.name]) itemsByName[item.name] = [];
                itemsByName[item.name].push(item);
            });

            for (const name in itemsByName) {
                const itemsForName = itemsByName[name];
                itemsForName.sort((a, b) => {
                    if (keepLoadouts && a.inLoadout !== b.inLoadout) return a.inLoadout ? -1 : 1;
                    if (b.tierNum !== a.tierNum) return b.tierNum - a.tierNum;
                    return b.baseTotal - a.baseTotal;
                });

                const slot = itemsForName[0].slot;
                if ((rule.type === 'Set' || rule.type === 'SetList' || rule.type === 'AllSets') && !rule.slots.kept.includes(slot)) {
                    continue;
                }

                const itemsByArch = {};
                itemsForName.forEach((item) => {
                    if (!itemsByArch[item.arch]) itemsByArch[item.arch] = [];
                    itemsByArch[item.arch].push(item);
                });

                let anyArchetypeKeptForThisName = false;
                for (const arch in itemsByArch) {
                    const archItems = itemsByArch[arch];
                    const archPasses = rule.archetypes.keepAll || rule.archetypes.kept.includes(arch);
                    if (!archPasses) continue;

                    const itemsPassingTertAndTuning = [];
                    const itemsPassingTertOnly = [];
                    archItems.forEach((item) => {
                        const tertPasses = rule.tertiary.keepAll || rule.tertiary.kept.includes(item.tert);
                        const tuningPasses = rule.tuning.keepAll || rule.tuning.kept.includes(item.tuning);
                        if (tertPasses && tuningPasses) itemsPassingTertAndTuning.push(item);
                        if (tertPasses) itemsPassingTertOnly.push(item);
                    });

                    if (itemsPassingTertAndTuning.length > 0) {
                        itemsPassingTertAndTuning.forEach((item) => {
                            if (tryKeepItem(item)) anyArchetypeKeptForThisName = true;
                        });
                    } else if (itemsPassingTertOnly.length > 0) {
                        if (tryKeepItem(itemsPassingTertOnly[0])) anyArchetypeKeptForThisName = true;
                    } else {
                        if (tryKeepItem(archItems[0])) anyArchetypeKeptForThisName = true;
                    }
                }

                if (!anyArchetypeKeptForThisName && itemsForName.length > 0) {
                    let shouldSalvage = true;
                    if (rule.type === 'Set' || rule.type === 'SetList' || rule.type === 'AllSets') {
                        shouldSalvage = rule.slots.keepOnePerSet !== false;
                    }
                    if (shouldSalvage) tryKeepItem(itemsForName[0]);
                }
            }
        }

        const evaluatableItems = processedItems.filter((i) => !i.isIgnored);
        evaluatableItems.forEach((item) => {
            if (item.finalTag === 'keep') keptCount++;
        });

        return { kept: keptCount, total: evaluatableItems.length, items: processedItems };
    }

    // --- DIM CSV Import Helper ---
    function findDimCsvImportInput() {
        const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
        return inputs.find((inp) => (inp.accept || '').toLowerCase().includes('csv')) || null;
    }

    function applyCsvToDimInput(csvText) {
        const input = findDimCsvImportInput();
        if (!input) return false;

        const dt = new DataTransfer();
        const file = new File([csvText], 'd2-armor-auto-tagged.csv', { type: 'text/csv' });
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
    }

    function downloadTextFile(filename, content) {
        const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
        const url = origCreateObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.__d2amBypass = true;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function handleInterceptedArmorCsv(csvText) {
        const config = loadSavedConfig();
        if (!config) {
            updateWidgetStatus('No rules synced! Open Armor Manager first.');
            return;
        }

        const parsed = Papa.parse(csvText, {
            header: true,
            skipEmptyLines: true,
            transformHeader: (h) => h.trim()
        });

        if (!parsed.data || parsed.data.length === 0) return;

        const evalResult = evaluateArmor(parsed.data, config);
        // Build minimal DIM-compatible tag import CSV (Id, Hash, Tag, Notes)
        const tagRows = evalResult.items
            .filter((item) => !item.isIgnored && (item.original['Id'] || item.original['ID']))
            .map((item) => ({
                Id: item.original['Id'] || item.original['ID'],
                Hash: item.original['Hash'] || item.original['Item Hash'] || item.original['ItemHash'] || '',
                Tag: item.finalTag,
                Notes: item.original['Notes'] || ''
            }));

        const outCsv = tagRows.length > 0 ? Papa.unparse(tagRows) : Papa.unparse(parsed.data);
        lastProcessedCsv = outCsv;
        lastStats = { kept: evalResult.kept, junk: evalResult.total - evalResult.kept, total: evalResult.total };

        const applied = applyCsvToDimInput(outCsv);
        renderWidgetBody();
        if (applied) {
            updateWidgetStatus(`Applied! Kept ${lastStats.kept}, Junked ${lastStats.junk}`);
        } else {
            updateWidgetStatus(`Processed (${lastStats.kept} keep / ${lastStats.junk} junk) — open DIM Settings to apply`);
        }
    }

    // --- Intercept DIM's Armor CSV Blob Downloads ---
    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function (obj) {
        const url = origCreateObjectURL(obj);
        if (obj instanceof Blob && obj.size > 0 && obj.size < 20 * 1024 * 1024) {
            blobRegistry.set(obj, url);
            blobUrlMap.set(url, obj);
        }
        return url;
    };
    const blobUrlMap = new Map();

    const origAnchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
        if (autoInterceptEnabled && !this.__d2amBypass) {
            const filename = (this.download || '').toLowerCase();
            if (filename.includes('armor') && filename.endsWith('.csv') && blobUrlMap.has(this.href)) {
                const blob = blobUrlMap.get(this.href);
                blob.text().then((text) => {
                    if (text.includes('Name') && (text.includes('Hash') || text.includes('Id'))) {
                        handleInterceptedArmorCsv(text);
                    }
                });
                // Still allow original download or suppress? Let original proceed so user isn't surprised,
                // OR suppress if we're on Settings and can auto-apply directly.
                if (findDimCsvImportInput()) {
                    return; // Directly auto-applied into DIM Settings!
                }
            }
        }
        return origAnchorClick.apply(this, arguments);
    };

    // --- Floating UI Widget in DIM ---
    function createWidget() {
        const container = document.createElement('div');
        container.id = 'd2am-dim-widget';
        container.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:99999;font-family:system-ui,-apple-system,sans-serif;color:#f3f4f6;';
        container.innerHTML = `
            <div id="d2am-pill" style="background:rgba(17,24,39,0.95);border:1px solid rgba(99,102,241,0.5);border-radius:12px;box-shadow:0 10px 25px rgba(0,0,0,0.5);backdrop-filter:blur(8px);overflow:hidden;min-width:250px;max-width:340px;">
                <div id="d2am-header" style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;cursor:pointer;background:linear-gradient(90deg,rgba(79,70,229,0.25),rgba(147,51,234,0.25));">
                    <div style="display:flex;align-items:center;gap:8px;font-weight:700;font-size:13px;">
                        <span style="width:8px;height:8px;border-radius:50%;background:#818cf8;display:inline-block;"></span>
                        <span>Armor Auto-Tagger</span>
                    </div>
                    <span id="d2am-toggle-icon" style="font-size:11px;color:#9ca3af;">▲</span>
                </div>
                <div id="d2am-status-bar" style="padding:6px 14px;font-size:11px;color:#a5b4fc;border-top:1px solid rgba(55,65,81,0.5);">Initializing...</div>
                <div id="d2am-body" style="display:none;padding:12px 14px;border-top:1px solid rgba(55,65,81,0.6);font-size:12px;"></div>
            </div>
        `;
        document.body.appendChild(container);

        document.getElementById('d2am-header').addEventListener('click', () => {
            widgetExpanded = !widgetExpanded;
            document.getElementById('d2am-body').style.display = widgetExpanded ? 'block' : 'none';
            document.getElementById('d2am-toggle-icon').innerText = widgetExpanded ? '▼' : '▲';
            if (widgetExpanded) renderWidgetBody();
        });
    }

    function updateWidgetStatus(msg) {
        const el = document.getElementById('d2am-status-bar');
        if (el) el.innerText = msg;
    }

    function renderWidgetBody() {
        const body = document.getElementById('d2am-body');
        if (!body) return;
        const config = loadSavedConfig();
        const ruleCount = config ? config.rules.length : 0;

        body.innerHTML = `
            <div style="margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;">
                <span style="color:#9ca3af;">Synced Rules:</span>
                <strong style="color:${ruleCount > 0 ? '#34d399' : '#f87171'};">${ruleCount} rule(s)</strong>
            </div>
            <label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;cursor:pointer;">
                <input type="checkbox" id="d2am-auto-cb" ${autoInterceptEnabled ? 'checked' : ''}>
                <span>Auto-tag on Armor CSV export</span>
            </label>
            ${lastStats ? `
                <div style="background:rgba(31,41,55,0.8);border:1px solid #374151;border-radius:8px;padding:8px;margin-bottom:10px;display:flex;justify-content:space-between;">
                    <span style="color:#34d399;">Keep: <b>${lastStats.kept}</b></span>
                    <span style="color:#f87171;">Junk: <b>${lastStats.junk}</b></span>
                    <span style="color:#9ca3af;">Total: <b>${lastStats.total}</b></span>
                </div>
                <div style="display:flex;gap:6px;margin-bottom:10px;">
                    <button id="d2am-apply-btn" style="flex:1;background:#4f46e5;color:#fff;border:none;border-radius:6px;padding:6px 8px;font-weight:700;cursor:pointer;font-size:11px;">Apply to Settings</button>
                    <button id="d2am-dl-btn" style="flex:1;background:#374151;color:#fff;border:1px solid #4b5563;border-radius:6px;padding:6px 8px;font-weight:700;cursor:pointer;font-size:11px;">Download CSV</button>
                </div>
            ` : `
                <div style="color:#9ca3af;font-size:11px;line-height:1.4;margin-bottom:10px;">
                    Go to <b>DIM Settings → Spreadsheets</b> and click <b>Armor.csv</b>. Tags will be evaluated and applied automatically.
                </div>
            `}
            <div style="display:flex;gap:6px;">
                <button id="d2am-import-rules-btn" style="flex:1;background:#1f2937;color:#d1d5db;border:1px solid #4b5563;border-radius:6px;padding:6px 8px;cursor:pointer;font-size:11px;">Load Rules JSON</button>
                <input type="file" id="d2am-rules-file" accept=".json" style="display:none;">
            </div>
        `;

        document.getElementById('d2am-auto-cb').addEventListener('change', (e) => {
            autoInterceptEnabled = e.target.checked;
        });
        if (document.getElementById('d2am-apply-btn')) {
            document.getElementById('d2am-apply-btn').addEventListener('click', () => {
                if (lastProcessedCsv && applyCsvToDimInput(lastProcessedCsv)) {
                    updateWidgetStatus('Applied to DIM CSV Importer!');
                } else {
                    updateWidgetStatus('Open DIM Settings → Spreadsheets first.');
                }
            });
        }
        if (document.getElementById('d2am-dl-btn')) {
            document.getElementById('d2am-dl-btn').addEventListener('click', () => {
                if (lastProcessedCsv) downloadTextFile('d2-armor-auto-tagged.csv', lastProcessedCsv);
            });
        }
        const fileInp = document.getElementById('d2am-rules-file');
        document.getElementById('d2am-import-rules-btn').addEventListener('click', () => fileInp.click());
        fileInp.addEventListener('change', (e) => {
            const f = e.target.files[0];
            if (!f) return;
            const r = new FileReader();
            r.onload = (ev) => {
                try {
                    const parsed = JSON.parse(ev.target.result);
                    if (!parsed || !Array.isArray(parsed.rules)) throw new Error('Invalid JSON');
                    GM_setValue(GM_RULES_KEY, ev.target.result);
                    renderWidgetBody();
                    updateWidgetStatus(`Loaded ${parsed.rules.length} rule(s)!`);
                } catch (err) {
                    updateWidgetStatus('Invalid rules JSON: ' + err.message);
                }
            };
            r.readAsText(f);
        });
    }

    createWidget();
    initManifest();
})();
