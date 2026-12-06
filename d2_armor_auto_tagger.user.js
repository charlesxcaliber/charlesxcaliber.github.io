// ==UserScript==
// @name         Destiny 2 Armor Auto-Tagger for DIM
// @namespace    https://charlesxcaliber.github.io/
// @version      2.0.1
// @description  Automatically tags armor in DIM (including Item Feed drops) in real time using rules from Destiny 2 Armor Manager.
// @author       MrCharles
// @match        https://app.destinyitemmanager.com/*
// @match        https://beta.destinyitemmanager.com/*
// @match        https://charlesxcaliber.github.io/*
// @match        http://localhost/*
// @match        http://127.0.0.1/*
// @grant        GM_setValue
// @grant        GM_getValue
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const RULES_STORAGE_KEY = 'd2_armor_manager_rules_v2';
    const GM_RULES_KEY = 'd2am_rules_v2';
    const MASTER_ARCHETYPES = new Set([
        'Brawler', 'Bulwark', 'Colossus', 'Demolitionist', 'Grenadier', 'Gunner',
        'Paragon', 'Powerhouse', 'Reaver', 'Siegebreaker', 'Skirmisher', 'Specialist'
    ]);
    const ARMOR_STAT_HASHES = {
        392767087: 'Health',
        4244567218: 'Melee',
        1735777505: 'Grenade',
        144602215: 'Super',
        1943323491: 'Class',
        2996146975: 'Weapons'
    };
    const RARITY_TO_TIER = { Exotic: 6, Legendary: 5, Rare: 4, Uncommon: 3, Common: 2 };

    // =========================================================================
    // PART 1: Armor Manager Host -> Auto-sync rules to GM storage
    // =========================================================================
    if (!location.hostname.endsWith('destinyitemmanager.com')) {
        function syncFromLocalStorage() {
            try {
                const raw = localStorage.getItem(RULES_STORAGE_KEY);
                if (raw) GM_setValue(GM_RULES_KEY, raw);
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
    // PART 2: DIM Host -> Live Redux Store Hook + Real-Time Auto-Tagger
    // =========================================================================
    let dimStore = null;
    let autoTagEnabled = true;
    let tagMode = 'untagged'; // 'untagged' (Item Feed / new drops) | 'all' (full vault keep/junk)
    let widgetExpanded = false;
    let lastStoresRef = null;
    let lastRulesRaw = null;
    let lastRunSummary = null;
    let evalTimer = null;

    // --- Locate DIM's Redux Store via React Fiber Tree ---
    function findReduxStore() {
        const rootEl = document.getElementById('app') || document.body.firstElementChild;
        if (!rootEl) return null;

        const fiberKey = Object.keys(rootEl).find(
            (k) => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$')
        );
        if (!fiberKey) return null;

        const queue = [rootEl[fiberKey]];
        const visited = new Set();
        let steps = 0;

        while (queue.length > 0 && steps < 500) {
            const fiber = queue.shift();
            if (!fiber || visited.has(fiber)) continue;
            visited.add(fiber);
            steps++;

            const store = fiber.memoizedProps?.store || fiber.pendingProps?.store;
            if (store && typeof store.getState === 'function' && typeof store.dispatch === 'function') {
                return store;
            }
            if (fiber.child) queue.push(fiber.child);
            if (fiber.sibling) queue.push(fiber.sibling);
        }
        return null;
    }

    // --- Rule Loading ---
    function loadSavedConfig() {
        try {
            const raw = GM_getValue(GM_RULES_KEY, '');
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || !Array.isArray(parsed.rules)) return null;
            return {
                raw,
                rules: parsed.rules,
                keepUnspecified: !!parsed.keepUnspecified,
                keepLoadouts: parsed.keepLoadouts !== undefined ? parsed.keepLoadouts : true,
                processExotics: parsed.processExotics !== undefined ? parsed.processExotics : true
            };
        } catch {
            return null;
        }
    }

    // --- Extract DIM Profile Tags & Loadout Item IDs ---
    function getActiveProfileData(state) {
        const accounts = state.accounts?.accounts || [];
        const currentIndex = state.accounts?.currentAccount;
        const account = accounts[currentIndex] || accounts[0];
        if (!account) return { tags: {}, loadoutItemIds: new Set() };

        const profileKey = `${account.membershipId}-d${account.destinyVersion}`;
        const profile = state.dimApi?.profiles?.[profileKey];
        const tags = profile?.tags || {};
        const loadoutItemIds = new Set();

        if (profile?.loadouts) {
            Object.values(profile.loadouts).forEach((loadout) => {
                (loadout.equipped || []).forEach((it) => it.id && loadoutItemIds.add(it.id));
                (loadout.unequipped || []).forEach((it) => it.id && loadoutItemIds.add(it.id));
            });
        }
        return { tags, loadoutItemIds };
    }

    // --- DimItem Attribute Extractors (using DIM's own Manifest & Item Data) ---
    function getSlotGroup(item) {
        const t = (item.typeName || '').toLowerCase();
        if (t.includes('helmet') || t.includes('mask') || t.includes('casque') || t.includes('hood') || t.includes('cowl') || t.includes('cover') || t.includes('helm')) return 'Helmets';
        if (t.includes('gauntlet') || t.includes('grip') || t.includes('glove') || t.includes('wrap') || t.includes('grasp')) return 'Gauntlets';
        if (t.includes('chest') || t.includes('vest') || t.includes('robe') || t.includes('plate') || t.includes('harness') || t.includes('cuirass') || t.includes('rig') || t.includes('heart')) return 'Chest Armor';
        if (t.includes('leg') || t.includes('boot') || t.includes('stride') || t.includes('pant') || t.includes('greave') || t.includes('step')) return 'Leg Armor';
        if (t.includes('cloak') || t.includes('mark') || t.includes('bond') || t.includes('class item')) return 'Class Items';
        return 'Other';
    }

    function getItemClass(item) {
        if (item.classType === 0) return 'Titan';
        if (item.classType === 1) return 'Hunter';
        if (item.classType === 2) return 'Warlock';
        return 'Unknown';
    }

    function getArmorSetName(item, d2Manifest) {
        if (item.setBonus?.displayProperties?.name) {
            return item.setBonus.displayProperties.name;
        }
        if (d2Manifest?.InventoryItem && d2Manifest?.EquipableItemSet) {
            const def = d2Manifest.InventoryItem.get(item.hash);
            const setHash = def?.equippingBlock?.equipableItemSetHash;
            if (setHash) {
                const setDef = d2Manifest.EquipableItemSet.get(setHash);
                if (setDef?.displayProperties?.name) return setDef.displayProperties.name;
            }
        }
        const slotWords = ['helmet', 'helm', 'mask', 'hood', 'cowl', 'cover', 'casque', 'crown', 'head', 'visage', 'face', 'coronet', 'horn', 'gauntlets', 'grips', 'gloves', 'wraps', 'grasps', 'brace', 'paws', 'arms', 'grip', 'glove', 'pauldron', 'pauldrons', 'manipulators', 'sunbracers', 'karnstein', 'claws', 'chest armor', 'plate', 'vestment', 'vestments', 'vest', 'harness', 'cuirass', 'rig', 'heart', 'robes', 'robe', 'mantle', 'jacket', 'tunic', 'leg armor', 'boots', 'strides', 'pants', 'greaves', 'steps', 'shoes', 'legs', 'stand asides', 'treads', 'stompers', 'strut', 'titan mark', 'hunter cloak', 'warlock bond', 'mark', 'bond', 'cloak', 'band'];
        const words = (item.name || '').split(' ');
        while (words.length > 1) {
            const lastWord = words[words.length - 1].toLowerCase();
            const lastTwoWords = words.length > 2 ? words[words.length - 2].toLowerCase() + ' ' + lastWord : '';
            if (slotWords.includes(lastTwoWords)) words.splice(-2, 2);
            else if (slotWords.includes(lastWord)) words.pop();
            else break;
        }
        return words.join(' ').trim();
    }

    function getArmorArchetypeName(item) {
        const sockets = item.sockets?.allSockets || [];
        for (const s of sockets) {
            const plugDef = s.plugged?.plugDef;
            if (!plugDef) continue;
            const cat = plugDef.plug?.plugCategoryIdentifier || '';
            const name = plugDef.displayProperties?.name || '';
            if (cat.includes('archetype') || MASTER_ARCHETYPES.has(name)) {
                return name || 'Standard';
            }
        }
        return 'Standard';
    }

    function getArmorTertiaryName(item) {
        const armorStats = (item.stats || [])
            .filter((s) => ARMOR_STAT_HASHES[s.statHash] && s.base > 0)
            .sort((a, b) => b.base - a.base);
        if (armorStats.length >= 3) {
            return ARMOR_STAT_HASHES[armorStats[2].statHash] || 'None';
        }
        return 'None';
    }

    function getArmorTuningName(item, d2Manifest) {
        if (!d2Manifest?.InventoryItem) return 'None';
        const sockets = item.sockets?.allSockets || [];
        let foundStat = null;
        for (const s of sockets) {
            const cat = s.plugged?.plugDef?.plug?.plugCategoryIdentifier || '';
            if (!cat.includes('tuning')) continue;
            const reusable = s.reusablePlugItems || [];
            for (const p of reusable) {
                const plugDef = d2Manifest.InventoryItem.get(p.plugItemHash);
                const plusStat = plugDef?.investmentStats?.find((st) => st.value === 5 && ARMOR_STAT_HASHES[st.statTypeHash]);
                if (plusStat) {
                    const statName = ARMOR_STAT_HASHES[plusStat.statTypeHash];
                    if (foundStat && foundStat !== statName) return 'None'; // Exotic / multi-stat
                    foundStat = statName;
                }
            }
        }
        return foundStat || 'None';
    }

    function getBaseTotal(item) {
        return (item.stats || [])
            .filter((s) => ARMOR_STAT_HASHES[s.statHash])
            .reduce((sum, s) => sum + (s.base || 0), 0);
    }

    function ruleMatchesClass(rule, itemClass) {
        if (rule.type !== 'Set' && rule.type !== 'SetList' && rule.type !== 'AllSets') return true;
        if (!Array.isArray(rule.classes) || itemClass === 'Unknown') return true;
        return rule.classes.includes(itemClass);
    }

    // --- Multi-Pass Salvage Engine (mirrors armor_manager.html) ---
    function evaluateDimArmor(armorItems, config, d2Manifest, loadoutItemIds) {
        const { rules, keepUnspecified, keepLoadouts, processExotics } = config;
        const processedItems = [];
        const keptSignatures = new Set();
        const itemsByRule = {};
        const unspecifiedItems = [];

        armorItems.forEach((item, idx) => {
            const isExotic = item.rarity === 'Exotic' || item.tier === 'Exotic';
            const tierNum = RARITY_TO_TIER[item.rarity || item.tier] || 0;
            const name = item.name;
            const set = isExotic ? null : getArmorSetName(item, d2Manifest);
            const arch = getArmorArchetypeName(item);
            const tert = getArmorTertiaryName(item);
            const tuning = getArmorTuningName(item, d2Manifest);
            const slot = getSlotGroup(item);
            const itemClass = getItemClass(item);
            const baseTotal = getBaseTotal(item);
            const inLoadout = loadoutItemIds.has(item.id);

            const itemObj = {
                dimItem: item,
                name,
                arch,
                tert,
                tuning,
                slot,
                itemClass,
                tierNum,
                baseTotal,
                inLoadout,
                idx,
                finalTag: 'junk'
            };

            if (isExotic && !processExotics) {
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

        return processedItems;
    }

    // --- Run Evaluation & Dispatch Native DIM Tags ---
    function runAutoTagger(forceMode = null) {
        if (!dimStore) return;
        const state = dimStore.getState();
        const stores = state.inventory?.stores;
        const d2Manifest = state.manifest?.d2Manifest;
        if (!stores || stores.length === 0 || !d2Manifest) return;

        const config = loadSavedConfig();
        if (!config) {
            updateWidgetStatus('No rules synced — open Armor Manager');
            return;
        }

        const armorItems = stores
            .flatMap((s) => s.items || [])
            .filter((item) => item.bucket?.inArmor && item.taggable && item.instanced);

        if (armorItems.length === 0) return;

        const { tags, loadoutItemIds } = getActiveProfileData(state);
        const evaluated = evaluateDimArmor(armorItems, config, d2Manifest, loadoutItemIds);
        const activeMode = forceMode || tagMode;

        const updates = [];
        let keptTotal = 0;
        let junkTotal = 0;

        evaluated.forEach((entry) => {
            if (entry.isIgnored) return;
            if (entry.finalTag === 'keep') keptTotal++;
            else junkTotal++;

            const currentTag = tags[entry.dimItem.id]?.tag;
            if (activeMode === 'untagged') {
                // Only tag newly arrived / untagged items (preserves favorite, infuse, archive, etc.)
                if (!currentTag) {
                    updates.push({
                        itemId: entry.dimItem.id,
                        tag: entry.finalTag,
                        craftedDate: entry.dimItem.craftedInfo?.craftedDate
                    });
                }
            } else {
                // Full Vault Sync: update keep/junk (preserve favorite/infuse/archive unless untagged/keep/junk)
                if (currentTag !== entry.finalTag && (!currentTag || currentTag === 'keep' || currentTag === 'junk')) {
                    updates.push({
                        itemId: entry.dimItem.id,
                        tag: entry.finalTag,
                        craftedDate: entry.dimItem.craftedInfo?.craftedDate
                    });
                }
            }
        });

        if (updates.length > 0) {
            dimStore.dispatch({ type: 'tag_notes/SET_TAG_BULK', payload: updates });
        }

        lastRunSummary = {
            kept: keptTotal,
            junk: junkTotal,
            updated: updates.length,
            time: new Date().toLocaleTimeString()
        };

        updateWidgetStatus(
            updates.length > 0
                ? `Auto-tagged ${updates.length} item(s) (${keptTotal} keep / ${junkTotal} junk)`
                : `Watching (${keptTotal} keep / ${junkTotal} junk)`
        );
        if (widgetExpanded) renderWidgetBody();
    }

    function scheduleEvaluation() {
        if (!autoTagEnabled) return;
        clearTimeout(evalTimer);
        evalTimer = setTimeout(() => runAutoTagger(), 350);
    }

    // --- Floating Status & Control Widget in DIM ---
    function createWidget() {
        if (document.getElementById('d2am-dim-widget')) return;
        const container = document.createElement('div');
        container.id = 'd2am-dim-widget';
        container.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:99999;font-family:system-ui,-apple-system,sans-serif;color:#f3f4f6;';
        container.innerHTML = `
            <div style="background:rgba(17,24,39,0.95);border:1px solid rgba(99,102,241,0.5);border-radius:12px;box-shadow:0 10px 25px rgba(0,0,0,0.5);backdrop-filter:blur(8px);overflow:hidden;min-width:250px;max-width:330px;">
                <div id="d2am-header" style="display:flex;align-items:center;justify-content:space-between;padding:9px 14px;cursor:pointer;background:linear-gradient(90deg,rgba(79,70,229,0.25),rgba(147,51,234,0.25));">
                    <div style="display:flex;align-items:center;gap:8px;font-weight:700;font-size:13px;">
                        <span id="d2am-dot" style="width:8px;height:8px;border-radius:50%;background:#34d399;display:inline-block;"></span>
                        <span>Armor Auto-Tagger</span>
                    </div>
                    <span id="d2am-toggle-icon" style="font-size:11px;color:#9ca3af;">▲</span>
                </div>
                <div id="d2am-status-bar" style="padding:6px 14px;font-size:11px;color:#a5b4fc;border-top:1px solid rgba(55,65,81,0.5);">Connecting to DIM...</div>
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
            <label style="display:flex;align-items:center;gap:8px;margin-bottom:8px;cursor:pointer;">
                <input type="checkbox" id="d2am-auto-cb" ${autoTagEnabled ? 'checked' : ''}>
                <span>Auto-tag as DIM updates</span>
            </label>
            <div style="margin-bottom:10px;">
                <div style="color:#9ca3af;font-size:11px;margin-bottom:4px;">Auto-Tag Mode:</div>
                <select id="d2am-mode-select" style="width:100%;background:#111827;color:#f3f4f6;border:1px solid #4b5563;border-radius:6px;padding:5px 8px;font-size:11px;">
                    <option value="untagged" ${tagMode === 'untagged' ? 'selected' : ''}>New / Untagged Drops Only (Item Feed)</option>
                    <option value="all" ${tagMode === 'all' ? 'selected' : ''}>Full Vault Keep/Junk Sync</option>
                </select>
            </div>
            ${lastRunSummary ? `
                <div style="background:rgba(31,41,55,0.8);border:1px solid #374151;border-radius:8px;padding:8px;margin-bottom:10px;font-size:11px;">
                    <div style="display:flex;justify-content:space-between;">
                        <span style="color:#34d399;">Keep: <b>${lastRunSummary.kept}</b></span>
                        <span style="color:#f87171;">Junk: <b>${lastRunSummary.junk}</b></span>
                        <span style="color:#9ca3af;">Tagged: <b>${lastRunSummary.updated}</b></span>
                    </div>
                    <div style="color:#6b7280;margin-top:4px;text-align:right;">Last check: ${lastRunSummary.time}</div>
                </div>
            ` : ''}
            <div style="display:flex;gap:6px;">
                <button id="d2am-sync-vault-btn" style="flex:1;background:#4f46e5;color:#fff;border:none;border-radius:6px;padding:7px 8px;font-weight:700;cursor:pointer;font-size:11px;">Sync Full Vault Now</button>
                <button id="d2am-import-rules-btn" style="background:#1f2937;color:#d1d5db;border:1px solid #4b5563;border-radius:6px;padding:7px 8px;cursor:pointer;font-size:11px;">Load JSON</button>
                <input type="file" id="d2am-rules-file" accept=".json" style="display:none;">
            </div>
        `;

        document.getElementById('d2am-auto-cb').addEventListener('change', (e) => {
            autoTagEnabled = e.target.checked;
            const dot = document.getElementById('d2am-dot');
            if (dot) dot.style.background = autoTagEnabled ? '#34d399' : '#6b7280';
            if (autoTagEnabled) scheduleEvaluation();
        });
        document.getElementById('d2am-mode-select').addEventListener('change', (e) => {
            tagMode = e.target.value;
            scheduleEvaluation();
        });
        document.getElementById('d2am-sync-vault-btn').addEventListener('click', () => {
            runAutoTagger('all');
        });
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
                    lastRulesRaw = ev.target.result;
                    renderWidgetBody();
                    scheduleEvaluation();
                } catch (err) {
                    updateWidgetStatus('Invalid rules JSON: ' + err.message);
                }
            };
            r.readAsText(f);
        });
    }

    // --- Bootstrapping: Wait for DIM's React/Redux Store ---
    createWidget();
    const bootInterval = setInterval(() => {
        const store = findReduxStore();
        if (!store) return;
        clearInterval(bootInterval);
        dimStore = store;

        store.subscribe(() => {
            const state = store.getState();
            const currentStores = state.inventory?.stores;
            const currentRulesRaw = GM_getValue(GM_RULES_KEY, '');

            if (currentStores !== lastStoresRef || currentRulesRaw !== lastRulesRaw) {
                lastStoresRef = currentStores;
                lastRulesRaw = currentRulesRaw;
                scheduleEvaluation();
            }
        });

        // Initial evaluation once manifest & stores are ready
        scheduleEvaluation();
    }, 500);
})();
