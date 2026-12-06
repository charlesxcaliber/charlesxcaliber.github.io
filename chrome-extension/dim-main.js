(function () {
    'use strict';

    const EXT_RULES_KEY = 'd2am_rules_v2';
    const EXT_WATERMARK_KEY = 'd2am_feed_watermark';
    const EXT_WISHLIST_KEY = 'd2am_wishlist_prefs';
    const WISHLIST_BASE_URL = 'https://raw.githubusercontent.com/charlesxcaliber/DIMAegisWeaponWishlist/main/';
    const MASTER_STATS = ['Health', 'Class', 'Weapons', 'Grenade', 'Melee', 'Super'];
    const MASTER_CLASSES = ['Titan', 'Hunter', 'Warlock'];
    const ALL_SLOTS = ['Helmets', 'Gauntlets', 'Chest Armor', 'Leg Armor', 'Class Items'];
    const MASTER_ARCHETYPES_LIST = [
        'Brawler', 'Bulwark', 'Colossus', 'Demolitionist', 'Grenadier', 'Gunner',
        'Paragon', 'Powerhouse', 'Reaver', 'Siegebreaker', 'Skirmisher', 'Specialist'
    ];
    const MASTER_ARCHETYPES = new Set(MASTER_ARCHETYPES_LIST);
    const ARCHETYPE_DEFINITIONS = {
        Brawler: { primary: 'Health', secondary: 'Melee' },
        Siegebreaker: { primary: 'Health', secondary: 'Grenade' },
        Colossus: { primary: 'Health', secondary: 'Super' },
        Bulwark: { primary: 'Health', secondary: 'Class' },
        Paragon: { primary: 'Melee', secondary: 'Super' },
        Reaver: { primary: 'Melee', secondary: 'Class' },
        Skirmisher: { primary: 'Melee', secondary: 'Weapons' },
        Grenadier: { primary: 'Grenade', secondary: 'Super' },
        Demolitionist: { primary: 'Grenade', secondary: 'Class' },
        Gunner: { primary: 'Grenade', secondary: 'Weapons' },
        Powerhouse: { primary: 'Super', secondary: 'Weapons' },
        Specialist: { primary: 'Class', secondary: 'Weapons' }
    };
    const ARMOR_STAT_HASHES = {
        392767087: 'Health',
        4244567218: 'Melee',
        1735777505: 'Grenade',
        144602215: 'Super',
        1943323491: 'Class',
        2996146975: 'Weapons'
    };
    const RARITY_TO_TIER = { Exotic: 6, Legendary: 5, Rare: 4, Uncommon: 3, Common: 2 };

    let extRulesRaw = '';
    let extWatermark = '0';
    let extWishlist = { rank: 'F', ppc: '0', url: WISHLIST_BASE_URL + 'MrCharlesWishlist_MRF_PPC0.txt' };

    function GM_getValue(key, fallback = '') {
        if (key === EXT_RULES_KEY) return extRulesRaw || fallback;
        if (key === EXT_WATERMARK_KEY) return extWatermark || fallback;
        return fallback;
    }

    function GM_setValue(key, value) {
        if (key === EXT_RULES_KEY) extRulesRaw = value;
        else if (key === EXT_WATERMARK_KEY) extWatermark = value;
        window.postMessage({
            source: 'd2am_main_world',
            type: 'D2AM_SAVE_KEY',
            payload: { key, value }
        }, '*');
    }

    const GM_RULES_KEY = EXT_RULES_KEY;
    const GM_WATERMARK_KEY = EXT_WATERMARK_KEY;
// PART 2: DIM Host -> Live Redux Hook + Feed + Rules + Sets + Chase
    let dimStore = null;
    let autoTagEnabled = true;
    let activeTab = 'feed'; // 'feed' | 'rules' | 'sets' | 'chase'
    let feedScope = 'recent'; // 'recent' | 'all'
    let chaseClassFilter = 'All'; // 'All' | 'Titan' | 'Hunter' | 'Warlock'
    let drawerExpanded = false;
    let lastStoresRef = null;
    let lastRulesRaw = null;
    let lastTagsRef = null;
    let evalTimer = null;
    let manualOverrides = new Map();
    let feedWatermark = GM_getValue(GM_WATERMARK_KEY, '0') || '0';
    let latestEvaluatedItems = [];
    let draggedItemId = null;

    let selectedSetNames = new Set();
    let setsFilter = 'all';
    let setsSearchQuery = '';
    let editingSetListRuleId = null;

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

    function hideBuiltInItemFeed() {
        const buttons = document.querySelectorAll('button');
        for (const btn of buttons) {
            if (btn.closest('#d2am-feed-root')) continue;
            const txt = (btn.textContent || '').trim().toLowerCase();
            if (txt === 'item feed' && btn.parentElement) {
                btn.parentElement.style.display = 'none';
            }
        }
    }

    function getDefaultConfig() {
        return {
            rules: [],
            keepUnspecified: false,
            keepLoadouts: true,
            processExotics: true,
            updatedAt: Date.now()
        };
    }

    function loadSavedConfig() {
        try {
            const raw = GM_getValue(GM_RULES_KEY, '');
            if (!raw) return getDefaultConfig();
            const parsed = JSON.parse(raw);
            if (!parsed || !Array.isArray(parsed.rules)) return getDefaultConfig();
            const rules = parsed.rules.map((rule) => {
                const r = { ...rule };
                ['archetypes', 'tertiary', 'tuning'].forEach((k) => {
                    if (r[k] && r[k].keepAll === undefined) {
                        r[k].keepAll = true;
                        r[k].available = r[k].available || [];
                    }
                });
                if (r.slots && r.slots.keepOnePerSet === undefined) r.slots.keepOnePerSet = true;
                if ((r.type === 'Set' || r.type === 'SetList' || r.type === 'AllSets') && !Array.isArray(r.classes)) {
                    r.classes = [...MASTER_CLASSES];
                }
                if (r.type === 'SetList' && !Array.isArray(r.sets)) r.sets = [];
                return r;
            });
            return {
                rules,
                keepUnspecified: !!parsed.keepUnspecified,
                keepLoadouts: parsed.keepLoadouts !== undefined ? parsed.keepLoadouts : true,
                processExotics: parsed.processExotics !== undefined ? parsed.processExotics : true,
                updatedAt: parsed.updatedAt || 0
            };
        } catch {
            return getDefaultConfig();
        }
    }

    function saveConfig(config) {
        const payload = {
            rules: config.rules,
            keepUnspecified: !!config.keepUnspecified,
            keepLoadouts: config.keepLoadouts !== undefined ? config.keepLoadouts : true,
            processExotics: config.processExotics !== undefined ? config.processExotics : true,
            updatedAt: Date.now()
        };
        const raw = JSON.stringify(payload);
        GM_setValue(GM_RULES_KEY, raw);
        lastRulesRaw = raw;
        runEvaluation(false);
    }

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
        if (item.setBonus?.displayProperties?.name) return item.setBonus.displayProperties.name;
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
        return armorStats.length >= 3 ? (ARMOR_STAT_HASHES[armorStats[2].statHash] || 'None') : 'None';
    }

    function getArmorTuningName(item, d2Manifest) {
        if (!d2Manifest?.InventoryItem) return 'None';
        const sockets = item.sockets?.allSockets || [];
        let foundStat = null;
        for (const s of sockets) {
            const cat = s.plugged?.plugDef?.plug?.plugCategoryIdentifier || '';
            if (!cat.includes('tuning')) continue;
            for (const p of (s.reusablePlugItems || [])) {
                const plugDef = d2Manifest.InventoryItem.get(p.plugItemHash);
                const plusStat = plugDef?.investmentStats?.find((st) => st.value === 5 && ARMOR_STAT_HASHES[st.statTypeHash]);
                if (plusStat) {
                    const statName = ARMOR_STAT_HASHES[plusStat.statTypeHash];
                    if (foundStat && foundStat !== statName) return 'None';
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

    function isNewerId(idA, idB) {
        try {
            return BigInt(idA || '0') > BigInt(idB || '0');
        } catch {
            return String(idA) > String(idB);
        }
    }

    function getManifestAll(table) {
        if (!table) return [];
        if (typeof table.getAll === 'function') return Object.values(table.getAll());
        return Object.values(table);
    }

    function getAvailableInventoryMeta() {
        const pieces = new Set();
        const exotics = new Set();
        const sets = new Set();
        const archetypes = new Set();
        const setStats = {};

        latestEvaluatedItems.forEach((entry) => {
            if (entry.isExotic) {
                exotics.add(entry.name);
            } else {
                pieces.add(entry.name);
                if (entry.set) {
                    sets.add(entry.set);
                    if (!setStats[entry.set]) setStats[entry.set] = { total: 0, Titan: 0, Hunter: 0, Warlock: 0 };
                    setStats[entry.set].total++;
                    if (setStats[entry.set][entry.itemClass] !== undefined) setStats[entry.set][entry.itemClass]++;
                }
            }
            if (entry.arch && entry.arch !== 'Standard') archetypes.add(entry.arch);
        });

        return {
            pieces: Array.from(pieces).sort(),
            exotics: Array.from(exotics).sort(),
            sets: Array.from(sets).sort(),
            archetypes: Array.from(new Set([...archetypes, ...MASTER_ARCHETYPES_LIST])).sort(),
            setStats
        };
    }

    function getAllManifestSetsWithPerks() {
        const state = dimStore?.getState();
        const d2Manifest = state?.manifest?.d2Manifest;
        const meta = getAvailableInventoryMeta();
        const setMap = new Map();

        if (d2Manifest?.EquipableItemSet) {
            getManifestAll(d2Manifest.EquipableItemSet).forEach((setDef) => {
                const name = setDef?.displayProperties?.name;
                if (!name) return;
                const perks = (setDef.setPerks || []).map((sp) => {
                    const pDef = d2Manifest.SandboxPerk?.get?.(sp.sandboxPerkHash);
                    if (!pDef) return null;
                    return {
                        count: sp.requiredSetCount,
                        name: pDef.displayProperties?.name || 'Set Bonus',
                        description: pDef.displayProperties?.description || ''
                    };
                }).filter(Boolean);
                setMap.set(name, {
                    name,
                    perks,
                    owned: meta.setStats[name] || { total: 0, Titan: 0, Hunter: 0, Warlock: 0 }
                });
            });
        }

        meta.sets.forEach((name) => {
            if (!setMap.has(name)) {
                setMap.set(name, {
                    name,
                    perks: [],
                    owned: meta.setStats[name] || { total: 0, Titan: 0, Hunter: 0, Warlock: 0 }
                });
            }
        });

        return Array.from(setMap.values()).sort((a, b) => {
            if ((b.owned.total > 0) !== (a.owned.total > 0)) return b.owned.total > 0 ? 1 : -1;
            if ((b.perks.length > 0) !== (a.perks.length > 0)) return b.perks.length > 0 ? 1 : -1;
            return a.name.localeCompare(b.name);
        });
    }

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
                set: set || (isExotic ? 'Exotic' : ''),
                arch,
                tert,
                tuning,
                slot,
                itemClass,
                tierNum,
                baseTotal,
                inLoadout,
                isExotic,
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

    function runEvaluation(forceFullVaultSync = false) {
        if (!dimStore) return;
        const state = dimStore.getState();
        const stores = state.inventory?.stores;
        const d2Manifest = state.manifest?.d2Manifest;
        if (!stores || stores.length === 0 || !d2Manifest) return;

        const config = loadSavedConfig();
        const armorItems = stores
            .flatMap((s) => s.items || [])
            .filter((item) => item.bucket?.inArmor && item.taggable && item.instanced);

        if (armorItems.length === 0) return;

        const { tags, loadoutItemIds } = getActiveProfileData(state);
        const evaluated = evaluateDimArmor(armorItems, config, d2Manifest, loadoutItemIds);

        if (autoTagEnabled) {
            const updates = [];
            evaluated.forEach((entry) => {
                if (entry.isIgnored) return;
                if (manualOverrides.has(entry.dimItem.id)) {
                    entry.finalTag = manualOverrides.get(entry.dimItem.id);
                    return;
                }
                const currentTag = tags[entry.dimItem.id]?.tag;
                if (forceFullVaultSync) {
                    if (currentTag !== entry.finalTag && (!currentTag || currentTag === 'keep' || currentTag === 'junk')) {
                        updates.push({
                            itemId: entry.dimItem.id,
                            tag: entry.finalTag,
                            craftedDate: entry.dimItem.craftedInfo?.craftedDate
                        });
                    }
                } else {
                    if (!currentTag) {
                        updates.push({
                            itemId: entry.dimItem.id,
                            tag: entry.finalTag,
                            craftedDate: entry.dimItem.craftedInfo?.craftedDate
                        });
                    } else if (currentTag === 'keep' || currentTag === 'junk') {
                        entry.finalTag = currentTag;
                    }
                }
            });

            if (updates.length > 0) {
                dimStore.dispatch({ type: 'tag_notes/SET_TAG_BULK', payload: updates });
            }
        } else {
            evaluated.forEach((entry) => {
                const currentTag = tags[entry.dimItem.id]?.tag;
                if (currentTag === 'keep' || currentTag === 'junk') {
                    entry.finalTag = currentTag;
                }
            });
        }

        evaluated.sort((a, b) => (isNewerId(b.dimItem.id, a.dimItem.id) ? 1 : isNewerId(a.dimItem.id, b.dimItem.id) ? -1 : 0));
        latestEvaluatedItems = evaluated;
        renderDrawer();
    }

    function moveItemTag(itemId, newTag) {
        if (!dimStore) return;
        const entry = latestEvaluatedItems.find((e) => e.dimItem.id === itemId);
        if (!entry) return;

        manualOverrides.set(itemId, newTag);
        entry.finalTag = newTag;

        dimStore.dispatch({
            type: 'tag_notes/SET_TAG',
            payload: {
                itemId: entry.dimItem.id,
                tag: newTag,
                craftedDate: entry.dimItem.craftedInfo?.craftedDate
            }
        });
        renderDrawer();
    }

    function scheduleEvaluation() {
        clearTimeout(evalTimer);
        evalTimer = setTimeout(() => runEvaluation(false), 300);
    }

    // --- UI Styles & Shell ---
    function injectStyles() {
        if (document.getElementById('d2am-feed-styles')) return;
        const style = document.createElement('style');
        style.id = 'd2am-feed-styles';
        style.textContent = `
            #d2am-feed-root {
                position: fixed;
                top: var(--header-height, 48px);
                right: 0;
                height: calc(100vh - var(--header-height, 48px));
                z-index: 40;
                display: flex;
                align-items: stretch;
                font-family: system-ui, -apple-system, sans-serif;
                color: #f3f4f6;
                pointer-events: none;
            }
            #d2am-feed-tab {
                pointer-events: auto;
                position: absolute;
                right: 100%;
                top: 0;
                transform: rotate(-90deg);
                transform-origin: bottom right;
                background: #0b0f17;
                color: #e5e7eb;
                border: 1px solid #374151;
                border-bottom: none;
                padding: 5px 12px;
                font-size: 13px;
                font-weight: 700;
                cursor: pointer;
                white-space: nowrap;
                display: flex;
                align-items: center;
                gap: 8px;
                border-radius: 6px 6px 0 0;
                box-shadow: -2px 0 10px rgba(0,0,0,0.4);
            }
            #d2am-feed-tab:hover { background: #4f46e5; color: #fff; }
            #d2am-feed-drawer {
                pointer-events: auto;
                width: 520px;
                max-width: 94vw;
                height: 100%;
                background: rgba(15, 19, 28, 0.98);
                border-left: 1px solid #374151;
                box-shadow: -8px 0 30px rgba(0,0,0,0.65);
                display: flex;
                flex-direction: column;
                backdrop-filter: blur(10px);
            }
            .d2am-tab-btn {
                flex: 1;
                padding: 7px 6px;
                font-size: 12px;
                font-weight: 700;
                border: none;
                border-bottom: 2px solid transparent;
                background: transparent;
                color: #9ca3af;
                cursor: pointer;
            }
            .d2am-tab-btn.active {
                color: #fff;
                border-bottom-color: #6366f1;
                background: rgba(99, 102, 241, 0.12);
            }
            .d2am-col {
                flex: 1;
                min-width: 0;
                display: flex;
                flex-direction: column;
                border-right: 1px solid #1f2937;
                overflow: hidden;
            }
            .d2am-col:last-child { border-right: none; }
            .d2am-col-dropzone {
                flex: 1;
                overflow-y: auto;
                padding: 8px;
                display: flex;
                flex-direction: column;
                gap: 6px;
                transition: background 0.15s ease;
            }
            .d2am-col-dropzone.d2am-dragover-keep {
                background: rgba(16, 185, 129, 0.12);
                outline: 2px dashed rgba(52, 211, 153, 0.6);
                outline-offset: -4px;
            }
            .d2am-col-dropzone.d2am-dragover-junk {
                background: rgba(239, 68, 68, 0.12);
                outline: 2px dashed rgba(248, 113, 113, 0.6);
                outline-offset: -4px;
            }
            .d2am-card {
                background: #1a2232;
                border: 1px solid #2d3748;
                border-radius: 8px;
                padding: 7px;
                display: flex;
                gap: 8px;
                align-items: center;
                cursor: grab;
                user-select: none;
            }
            .d2am-card:hover { border-color: #6366f1; }
            .d2am-move-btn {
                opacity: 0.45;
                background: #111827;
                border: 1px solid #374151;
                color: #d1d5db;
                border-radius: 5px;
                padding: 3px 6px;
                font-size: 11px;
                cursor: pointer;
                flex-shrink: 0;
            }
            .d2am-card:hover .d2am-move-btn { opacity: 1; }
            .d2am-chip {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                padding: 2px 7px;
                border-radius: 6px;
                font-size: 10px;
                font-weight: 700;
                border: 1px solid #374151;
                background: #111827;
                color: #9ca3af;
                cursor: pointer;
            }
            .d2am-chip.active {
                background: rgba(79, 70, 229, 0.3);
                border-color: #6366f1;
                color: #e0e7ff;
            }
            .d2am-rule-card {
                background: #161e2e;
                border: 1px solid #2d3748;
                border-radius: 10px;
                padding: 10px;
                display: flex;
                flex-direction: column;
                gap: 8px;
            }
            .d2am-tip-wrap {
                position: relative;
                display: inline-flex;
            }
            .d2am-tip-box {
                display: none;
                position: absolute;
                bottom: calc(100% + 6px);
                left: 50%;
                transform: translateX(-50%);
                background: #030712;
                border: 1px solid #374151;
                border-radius: 6px;
                padding: 6px 8px;
                font-size: 10px;
                color: #93c5fd;
                white-space: nowrap;
                z-index: 60;
                pointer-events: none;
                box-shadow: 0 8px 20px rgba(0,0,0,0.65);
            }
            .d2am-tip-wrap:hover .d2am-tip-box {
                display: block;
            }
        `;
        document.head.appendChild(style);
    }

    function createFeedUI() {
        if (document.getElementById('d2am-feed-root')) return;
        injectStyles();

        const root = document.createElement('div');
        root.id = 'd2am-feed-root';
        root.innerHTML = `
            <button id="d2am-feed-tab" type="button">
                <span style="width:7px;height:7px;border-radius:50%;background:#34d399;display:inline-block;"></span>
                <span>Keep / Junk Feed</span>
                <span id="d2am-tab-counts" style="font-size:11px;color:#93c5fd;">0 / 0</span>
            </button>
            <div id="d2am-feed-drawer" style="display:none;">
                <div style="background:#111827;border-bottom:1px solid #374151;">
                    <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;">
                        <div style="font-weight:800;font-size:13px;color:#fff;display:flex;align-items:center;gap:8px;">
                            <span>Armor Manager</span>
                            <span id="d2am-rules-badge" style="font-size:10px;padding:2px 7px;border-radius:999px;background:#1e1b4b;color:#a5b4fc;border:1px solid #4338ca;">0 rules</span>
                        </div>
                        <button id="d2am-close-drawer" style="background:none;border:none;color:#9ca3af;font-size:16px;cursor:pointer;">✕</button>
                    </div>
                    <div style="display:flex;border-top:1px solid #1f2937;">
                        <button class="d2am-tab-btn active" data-tab="feed">Keep / Junk</button>
                        <button class="d2am-tab-btn" data-tab="rules">Rules</button>
                        <button class="d2am-tab-btn" data-tab="sets">Sets</button>
                        <button class="d2am-tab-btn" data-tab="chase">Chase</button>
                        <button class="d2am-tab-btn" data-tab="wishlist">Wishlist</button>
                    </div>
                </div>
                <div id="d2am-tab-content" style="flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;"></div>
            </div>
        `;
        document.body.appendChild(root);

        const drawer = document.getElementById('d2am-feed-drawer');
        const toggleDrawer = (open) => {
            drawerExpanded = open !== undefined ? open : !drawerExpanded;
            drawer.style.display = drawerExpanded ? 'flex' : 'none';
            if (drawerExpanded) renderDrawer();
        };

        document.getElementById('d2am-feed-tab').addEventListener('click', () => toggleDrawer());
        document.getElementById('d2am-close-drawer').addEventListener('click', () => toggleDrawer(false));

        root.querySelectorAll('.d2am-tab-btn').forEach((btn) => {
            btn.addEventListener('click', () => switchTab(btn.dataset.tab));
        });
    }

    function switchTab(tabName) {
        activeTab = tabName;
        const root = document.getElementById('d2am-feed-root');
        if (root) {
            root.querySelectorAll('.d2am-tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === activeTab));
        }
        renderDrawer();
    }

    function saveScrollPositions() {
        const saved = {};
        ['d2am-sets-grid', 'd2am-chase-list', 'd2am-rules-list', 'd2am-keep-list', 'd2am-junk-list'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) saved[id] = el.scrollTop;
        });
        return saved;
    }

    function restoreScrollPositions(saved) {
        if (!saved) return;
        Object.entries(saved).forEach(([id, top]) => {
            const el = document.getElementById(id);
            if (el && top > 0) el.scrollTop = top;
        });
    }

    function renderDrawer() {
        const config = loadSavedConfig();
        const badge = document.getElementById('d2am-rules-badge');
        if (badge) badge.innerText = `${config.rules.length} rule${config.rules.length === 1 ? '' : 's'}`;

        const visibleFeedItems = latestEvaluatedItems.filter((entry) => {
            if (entry.isIgnored) return false;
            if (feedScope === 'recent') return isNewerId(entry.dimItem.id, feedWatermark);
            return true;
        });
        const keepCount = visibleFeedItems.filter((e) => e.finalTag === 'keep').length;
        const junkCount = visibleFeedItems.filter((e) => e.finalTag === 'junk').length;

        const tabCounts = document.getElementById('d2am-tab-counts');
        if (tabCounts) tabCounts.innerText = `${keepCount} / ${junkCount}`;

        if (!drawerExpanded) return;

        const savedScroll = saveScrollPositions();
        if (activeTab === 'feed') renderFeedTab(visibleFeedItems);
        else if (activeTab === 'rules') renderRulesTab(config);
        else if (activeTab === 'sets') renderSetsTab(config);
        else if (activeTab === 'chase') renderChaseTab(config);
        else if (activeTab === 'wishlist') renderWishlistTab();
        restoreScrollPositions(savedScroll);
    }

    // --- TAB 1: Keep / Junk Feed ---
    function renderCardHtml(entry, oppositeTag) {
        const item = entry.dimItem;
        const iconUrl = item.icon ? `https://www.bungie.net${item.icon}` : '';
        const arrow = oppositeTag === 'junk' ? '→' : '←';
        const statsMeta = [
            entry.arch !== 'Standard' ? entry.arch : null,
            entry.tert !== 'None' ? entry.tert : null,
            entry.tuning !== 'None' ? `+${entry.tuning}` : null
        ].filter(Boolean).join(' · ');

        return `
            <div class="d2am-card" draggable="true" data-item-id="${item.id}">
                ${iconUrl ? `<img src="${iconUrl}" style="width:36px;height:36px;border-radius:4px;border:1px solid ${entry.isExotic ? '#eab308' : '#4b5563'};flex-shrink:0;">` : ''}
                <div style="flex:1;min-width:0;">
                    <div style="font-size:11px;font-weight:700;color:#f9fafb;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${item.name}">${item.name}</div>
                    <div style="font-size:10px;color:#9ca3af;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${entry.itemClass} · ${entry.slot} · <b>${entry.baseTotal}</b></div>
                    ${statsMeta ? `<div style="font-size:10px;color:#93c5fd;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${statsMeta}</div>` : ''}
                </div>
                <button class="d2am-move-btn" data-item-id="${item.id}" data-to-tag="${oppositeTag}" title="Move to ${oppositeTag.toUpperCase()}">${arrow}</button>
            </div>
        `;
    }

    function renderFeedTab(visibleItems) {
        const container = document.getElementById('d2am-tab-content');
        const keepItems = visibleItems.filter((e) => e.finalTag === 'keep');
        const junkItems = visibleItems.filter((e) => e.finalTag === 'junk');

        container.innerHTML = `
            <div style="padding:8px 12px;border-bottom:1px solid #1f2937;background:#0f172a;display:flex;flex-direction:column;gap:6px;">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;">
                    <label style="display:flex;align-items:center;gap:5px;cursor:pointer;">
                        <input type="checkbox" id="d2am-auto-toggle" ${autoTagEnabled ? 'checked' : ''}>
                        <span>Auto-Tag Drops</span>
                    </label>
                    <div style="display:flex;gap:4px;">
                        <button id="d2am-scope-recent" style="padding:3px 8px;border-radius:5px;border:1px solid #4b5563;cursor:pointer;font-weight:700;font-size:11px;background:${feedScope === 'recent' ? '#4f46e5' : '#1f2937'};color:${feedScope === 'recent' ? '#fff' : '#9ca3af'};">Recent Drops</button>
                        <button id="d2am-scope-all" style="padding:3px 8px;border-radius:5px;border:1px solid #4b5563;cursor:pointer;font-weight:700;font-size:11px;background:${feedScope === 'all' ? '#4f46e5' : '#1f2937'};color:${feedScope === 'all' ? '#fff' : '#9ca3af'};">All Armor</button>
                    </div>
                </div>
                <div style="display:flex;gap:6px;">
                    <button id="d2am-clear-feed" style="flex:1;background:#1f2937;color:#d1d5db;border:1px solid #374151;border-radius:6px;padding:4px 8px;font-size:11px;cursor:pointer;">Clear Feed</button>
                    <button id="d2am-show-older" style="flex:1;background:#1f2937;color:#d1d5db;border:1px solid #374151;border-radius:6px;padding:4px 8px;font-size:11px;cursor:pointer;">Show Older</button>
                    <button id="d2am-sync-all" style="flex:1;background:#312e81;color:#e0e7ff;border:1px solid #4f46e5;border-radius:6px;padding:4px 8px;font-size:11px;font-weight:700;cursor:pointer;">Re-Tag Vault</button>
                </div>
            </div>
            <div style="flex:1;display:flex;min-height:0;overflow:hidden;">
                <div class="d2am-col">
                    <div style="padding:7px 10px;background:rgba(16,185,129,0.12);border-bottom:1px solid rgba(16,185,129,0.3);display:flex;justify-content:space-between;align-items:center;">
                        <span style="font-weight:800;font-size:12px;color:#34d399;">KEEP</span>
                        <span style="font-size:11px;font-family:monospace;color:#6ee7b7;font-weight:700;">${keepItems.length}</span>
                    </div>
                    <div id="d2am-keep-list" class="d2am-col-dropzone" data-target-tag="keep">
                        ${keepItems.length ? keepItems.slice(0, 150).map((e) => renderCardHtml(e, 'junk')).join('') : '<div style="text-align:center;color:#6b7280;font-size:11px;padding:24px 8px;">No kept items in this view.</div>'}
                    </div>
                </div>
                <div class="d2am-col">
                    <div style="padding:7px 10px;background:rgba(239,68,68,0.12);border-bottom:1px solid rgba(239,68,68,0.3);display:flex;justify-content:space-between;align-items:center;">
                        <span style="font-weight:800;font-size:12px;color:#f87171;">JUNK</span>
                        <span style="font-size:11px;font-family:monospace;color:#fca5a5;font-weight:700;">${junkItems.length}</span>
                    </div>
                    <div id="d2am-junk-list" class="d2am-col-dropzone" data-target-tag="junk">
                        ${junkItems.length ? junkItems.slice(0, 150).map((e) => renderCardHtml(e, 'keep')).join('') : '<div style="text-align:center;color:#6b7280;font-size:11px;padding:24px 8px;">No junk items in this view.</div>'}
                    </div>
                </div>
            </div>
        `;

        document.getElementById('d2am-auto-toggle').addEventListener('change', (e) => {
            autoTagEnabled = e.target.checked;
            if (autoTagEnabled) scheduleEvaluation();
        });
        document.getElementById('d2am-scope-recent').addEventListener('click', () => { feedScope = 'recent'; renderDrawer(); });
        document.getElementById('d2am-scope-all').addEventListener('click', () => { feedScope = 'all'; renderDrawer(); });
        document.getElementById('d2am-clear-feed').addEventListener('click', () => {
            if (latestEvaluatedItems.length > 0) {
                feedWatermark = latestEvaluatedItems[0].dimItem.id;
                GM_setValue(GM_WATERMARK_KEY, feedWatermark);
                renderDrawer();
            }
        });
        document.getElementById('d2am-show-older').addEventListener('click', () => {
            feedWatermark = '0';
            GM_setValue(GM_WATERMARK_KEY, '0');
            renderDrawer();
        });
        document.getElementById('d2am-sync-all').addEventListener('click', () => {
            manualOverrides.clear();
            runEvaluation(true);
        });

        ['d2am-keep-list', 'd2am-junk-list'].forEach((listId) => {
            const zone = document.getElementById(listId);
            const targetTag = zone.dataset.targetTag;
            const overClass = targetTag === 'keep' ? 'd2am-dragover-keep' : 'd2am-dragover-junk';
            zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add(overClass); });
            zone.addEventListener('dragleave', () => zone.classList.remove(overClass));
            zone.addEventListener('drop', (e) => {
                e.preventDefault();
                zone.classList.remove(overClass);
                const id = e.dataTransfer.getData('text/plain') || draggedItemId;
                if (id) moveItemTag(id, targetTag);
                draggedItemId = null;
            });
            zone.addEventListener('click', (e) => {
                const btn = e.target.closest('.d2am-move-btn');
                if (btn) moveItemTag(btn.dataset.itemId, btn.dataset.toTag);
            });
        });

        container.querySelectorAll('.d2am-card').forEach((card) => {
            card.addEventListener('dragstart', (e) => {
                draggedItemId = card.dataset.itemId;
                e.dataTransfer.setData('text/plain', draggedItemId);
                e.dataTransfer.effectAllowed = 'move';
            });
        });
    }

    // --- TAB 2: Full Rules Editor inside DIM ---
    function renderRulesTab(config) {
        const container = document.getElementById('d2am-tab-content');
        const meta = getAvailableInventoryMeta();

        function buildTargetOptions(type) {
            if (type === 'Piece') return meta.pieces;
            if (type === 'Exotic') return meta.exotics;
            if (type === 'Set') {
                const allSets = getAllManifestSetsWithPerks().map((s) => s.name);
                return allSets.length ? allSets : meta.sets;
            }
            if (type === 'AllSets') return ['All Legendary Armor'];
            if (type === 'Archetype') return meta.archetypes;
            return [];
        }

        const renderRuleFilterBlock = (rule, key, label, options) => {
            const data = rule[key] || { keepAll: true, kept: [] };
            return `
                <div style="background:#111827;border:1px solid #2d3748;border-radius:7px;padding:7px;">
                    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:${data.keepAll ? '0' : '6px'};">
                        <span style="font-size:10px;font-weight:800;text-transform:uppercase;color:#9ca3af;">${label}</span>
                        <label style="display:flex;align-items:center;gap:4px;font-size:10px;color:#d1d5db;cursor:pointer;">
                            <input type="checkbox" class="d2am-keepall-cb" data-rule-id="${rule.id}" data-key="${key}" ${data.keepAll ? 'checked' : ''}>
                            <span>Keep All</span>
                        </label>
                    </div>
                    ${!data.keepAll ? `
                        <div style="display:flex;flex-wrap:wrap;gap:4px;">
                            ${options.map((opt) => {
                                const active = (data.kept || []).includes(opt);
                                const def = key === 'archetypes' ? ARCHETYPE_DEFINITIONS[opt] : null;
                                const btnHtml = `<button class="d2am-chip ${active ? 'active' : ''} d2am-toggle-chip" data-rule-id="${rule.id}" data-key="${key}" data-val="${opt.replace(/"/g, '&quot;')}">${opt}</button>`;
                                if (def) {
                                    return `<span class="d2am-tip-wrap">${btnHtml}<span class="d2am-tip-box"><div><span style="color:#9ca3af;">Primary:</span> <b>${def.primary}</b></div><div><span style="color:#9ca3af;">Secondary:</span> <b>${def.secondary}</b></div></span></span>`;
                                }
                                return btnHtml;
                            }).join('')}
                        </div>
                    ` : ''}
                </div>
            `;
        };

        container.innerHTML = `
            <div style="padding:10px 12px;border-bottom:1px solid #1f2937;background:#0f172a;display:flex;flex-direction:column;gap:8px;font-size:11px;">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                    <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" id="d2am-cfg-exotics" ${config.processExotics ? 'checked' : ''}> Sort Exotics</label>
                    <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" id="d2am-cfg-loadouts" ${config.keepLoadouts ? 'checked' : ''}> Keep Loadouts</label>
                    <div style="display:flex;align-items:center;gap:4px;">
                        <span style="color:#9ca3af;">Unspecified:</span>
                        <button id="d2am-cfg-unspec" style="padding:2px 8px;border-radius:5px;border:1px solid ${config.keepUnspecified ? '#10b981' : '#ef4444'};background:${config.keepUnspecified ? 'rgba(16,185,129,0.2)' : 'rgba(239,68,68,0.2)'};color:${config.keepUnspecified ? '#34d399' : '#f87171'};font-weight:700;cursor:pointer;">${config.keepUnspecified ? 'Keep' : 'Junk'}</button>
                    </div>
                </div>
                <div style="display:flex;gap:5px;">
                    <select id="d2am-add-type" style="background:#111827;color:#fff;border:1px solid #374151;border-radius:6px;padding:5px;font-size:11px;">
                        <option value="Set">Armor Set</option>
                        <option value="Piece">Legendary Piece</option>
                        <option value="Exotic">Exotic Piece</option>
                        <option value="AllSets">All Sets (Global)</option>
                        <option value="Archetype">Archetype</option>
                    </select>
                    <select id="d2am-add-target" style="flex:1;min-width:0;background:#111827;color:#fff;border:1px solid #374151;border-radius:6px;padding:5px;font-size:11px;"></select>
                    <button id="d2am-add-rule-btn" style="background:#4f46e5;color:#fff;border:none;border-radius:6px;padding:5px 10px;font-weight:700;cursor:pointer;white-space:nowrap;">+ Add</button>
                </div>
                <div style="display:flex;gap:6px;">
                    <button id="d2am-open-sets-btn" style="flex:1;background:#1e1b4b;color:#c7d2fe;border:1px solid #4338ca;border-radius:6px;padding:5px;font-weight:700;cursor:pointer;">Browse Armor Sets &amp; Perks</button>
                    <button id="d2am-export-json-btn" style="background:#1f2937;color:#d1d5db;border:1px solid #374151;border-radius:6px;padding:5px 8px;cursor:pointer;">Export JSON</button>
                    <button id="d2am-import-json-btn" style="background:#1f2937;color:#d1d5db;border:1px solid #374151;border-radius:6px;padding:5px 8px;cursor:pointer;">Import</button>
                    <input type="file" id="d2am-rules-import-input" accept=".json" style="display:none;">
                </div>
            </div>
            <div id="d2am-rules-list" style="flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:8px;">
                ${config.rules.length === 0 ? '<div style="text-align:center;color:#6b7280;font-size:12px;padding:30px 12px;">No rules yet. Add a rule above or browse Armor Sets to create a Set List!</div>' : ''}
                ${config.rules.map((rule) => `
                    <div class="d2am-rule-card">
                        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                            <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                                <span style="font-size:10px;font-weight:800;text-transform:uppercase;padding:2px 6px;border-radius:4px;background:#1e293b;color:#93c5fd;border:1px solid #334155;">${rule.type === 'SetList' ? 'Set List' : rule.type}</span>
                                <span style="font-weight:700;font-size:13px;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${rule.target}</span>
                            </div>
                            <button class="d2am-del-rule" data-rule-id="${rule.id}" style="background:none;border:none;color:#9ca3af;cursor:pointer;font-size:13px;" title="Delete Rule">✕</button>
                        </div>
                        ${rule.type === 'SetList' ? `
                            <div style="background:#0f172a;border:1px solid #312e81;border-radius:6px;padding:6px;">
                                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;">
                                    <span style="font-size:10px;color:#a5b4fc;font-weight:700;">SETS (${(rule.sets || []).length})</span>
                                    <button class="d2am-edit-setlist" data-rule-id="${rule.id}" style="font-size:10px;background:#4338ca;color:#fff;border:none;border-radius:4px;padding:2px 7px;cursor:pointer;font-weight:700;">Edit Sets</button>
                                </div>
                                <div style="display:flex;flex-wrap:wrap;gap:4px;">
                                    ${(rule.sets || []).map((s) => `<span style="font-size:10px;background:#1e1b4b;color:#e0e7ff;padding:2px 6px;border-radius:4px;border:1px solid #4338ca;">${s}</span>`).join('')}
                                </div>
                            </div>
                        ` : ''}
                        ${(rule.type === 'Set' || rule.type === 'SetList' || rule.type === 'AllSets') ? `
                            <div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center;">
                                <span style="font-size:10px;color:#9ca3af;font-weight:700;margin-right:2px;">CLASSES:</span>
                                ${MASTER_CLASSES.map((cls) => {
                                    const active = (rule.classes || MASTER_CLASSES).includes(cls);
                                    return `<button class="d2am-chip ${active ? 'active' : ''} d2am-class-chip" data-rule-id="${rule.id}" data-val="${cls}">${cls}</button>`;
                                }).join('')}
                            </div>
                            <div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center;">
                                <span style="font-size:10px;color:#9ca3af;font-weight:700;margin-right:2px;">SLOTS:</span>
                                ${ALL_SLOTS.map((sl) => {
                                    const active = (rule.slots?.kept || []).includes(sl);
                                    return `<button class="d2am-chip ${active ? 'active' : ''} d2am-slot-chip" data-rule-id="${rule.id}" data-val="${sl}">${sl.replace(' Armor', '')}</button>`;
                                }).join('')}
                                <label style="display:inline-flex;align-items:center;gap:4px;font-size:10px;color:#9ca3af;margin-left:auto;cursor:pointer;">
                                    <input type="checkbox" class="d2am-keepone-cb" data-rule-id="${rule.id}" ${rule.slots?.keepOnePerSet !== false ? 'checked' : ''}> 1/Set
                                </label>
                            </div>
                        ` : ''}
                        ${renderRuleFilterBlock(rule, 'archetypes', 'Archetypes', MASTER_ARCHETYPES_LIST)}
                        ${renderRuleFilterBlock(rule, 'tertiary', 'Tertiary Stat', MASTER_STATS)}
                        ${renderRuleFilterBlock(rule, 'tuning', 'Tuning Stat', MASTER_STATS)}
                    </div>
                `).join('')}
            </div>
        `;

        const typeSel = document.getElementById('d2am-add-type');
        const targetSel = document.getElementById('d2am-add-target');
        const populateTargets = () => {
            const opts = buildTargetOptions(typeSel.value);
            targetSel.innerHTML = opts.map((o) => `<option value="${o.replace(/"/g, '&quot;')}">${o}</option>`).join('');
        };
        typeSel.addEventListener('change', populateTargets);
        populateTargets();

        document.getElementById('d2am-cfg-exotics').addEventListener('change', (e) => { config.processExotics = e.target.checked; saveConfig(config); });
        document.getElementById('d2am-cfg-loadouts').addEventListener('change', (e) => { config.keepLoadouts = e.target.checked; saveConfig(config); });
        document.getElementById('d2am-cfg-unspec').addEventListener('click', () => { config.keepUnspecified = !config.keepUnspecified; saveConfig(config); });
        document.getElementById('d2am-open-sets-btn').addEventListener('click', () => {
            editingSetListRuleId = null;
            selectedSetNames.clear();
            switchTab('sets');
        });

        document.getElementById('d2am-add-rule-btn').addEventListener('click', () => {
            const type = typeSel.value;
            const target = targetSel.value;
            if (!target) return;
            if (config.rules.some((r) => r.type === type && r.target === target)) return;
            config.rules.unshift({
                id: 'rule_' + Date.now(),
                type,
                target,
                classes: [...MASTER_CLASSES],
                slots: { kept: [...ALL_SLOTS], keepOnePerSet: true },
                archetypes: { keepAll: true, kept: [], available: MASTER_ARCHETYPES_LIST },
                tertiary: { keepAll: true, kept: [], available: MASTER_STATS },
                tuning: { keepAll: true, kept: [], available: MASTER_STATS }
            });
            saveConfig(config);
        });

        document.getElementById('d2am-export-json-btn').addEventListener('click', () => {
            const blob = new Blob([JSON.stringify(config)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'd2-armor-manager-rules.json';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        });

        const impInput = document.getElementById('d2am-rules-import-input');
        document.getElementById('d2am-import-json-btn').addEventListener('click', () => impInput.click());
        impInput.addEventListener('change', (e) => {
            const f = e.target.files[0];
            if (!f) return;
            const r = new FileReader();
            r.onload = (ev) => {
                try {
                    const parsed = JSON.parse(ev.target.result);
                    if (!parsed || !Array.isArray(parsed.rules)) throw new Error('Invalid JSON');
                    saveConfig(parsed);
                } catch (err) {
                    alert('Invalid rules JSON: ' + err.message);
                }
            };
            r.readAsText(f);
        });

        const listEl = document.getElementById('d2am-rules-list');
        listEl.addEventListener('click', (e) => {
            const del = e.target.closest('.d2am-del-rule');
            if (del) {
                config.rules = config.rules.filter((r) => r.id !== del.dataset.ruleId);
                saveConfig(config);
                return;
            }
            const editSl = e.target.closest('.d2am-edit-setlist');
            if (editSl) {
                const rule = config.rules.find((r) => r.id === editSl.dataset.ruleId);
                if (rule) {
                    editingSetListRuleId = rule.id;
                    selectedSetNames = new Set(rule.sets || []);
                    switchTab('sets');
                }
                return;
            }
            const clsChip = e.target.closest('.d2am-class-chip');
            if (clsChip) {
                const rule = config.rules.find((r) => r.id === clsChip.dataset.ruleId);
                if (rule) {
                    if (!Array.isArray(rule.classes)) rule.classes = [...MASTER_CLASSES];
                    const v = clsChip.dataset.val;
                    rule.classes = rule.classes.includes(v) ? rule.classes.filter((c) => c !== v) : [...rule.classes, v];
                    saveConfig(config);
                }
                return;
            }
            const slotChip = e.target.closest('.d2am-slot-chip');
            if (slotChip) {
                const rule = config.rules.find((r) => r.id === slotChip.dataset.ruleId);
                if (rule) {
                    const v = slotChip.dataset.val;
                    const kept = rule.slots.kept || [];
                    rule.slots.kept = kept.includes(v) ? kept.filter((s) => s !== v) : [...kept, v];
                    saveConfig(config);
                }
                return;
            }
            const togChip = e.target.closest('.d2am-toggle-chip');
            if (togChip) {
                const rule = config.rules.find((r) => r.id === togChip.dataset.ruleId);
                if (rule) {
                    const key = togChip.dataset.key;
                    const v = togChip.dataset.val;
                    const kept = rule[key].kept || [];
                    rule[key].kept = kept.includes(v) ? kept.filter((x) => x !== v) : [...kept, v];
                    saveConfig(config);
                }
            }
        });

        listEl.addEventListener('change', (e) => {
            const ka = e.target.closest('.d2am-keepall-cb');
            if (ka) {
                const rule = config.rules.find((r) => r.id === ka.dataset.ruleId);
                if (rule) {
                    rule[ka.dataset.key].keepAll = ka.checked;
                    saveConfig(config);
                }
                return;
            }
            const ko = e.target.closest('.d2am-keepone-cb');
            if (ko) {
                const rule = config.rules.find((r) => r.id === ko.dataset.ruleId);
                if (rule) {
                    rule.slots.keepOnePerSet = ko.checked;
                    saveConfig(config);
                }
            }
        });
    }

    // --- TAB 3: Armor Sets Explorer inside DIM ---
    function renderSetsTab(config) {
        const savedScroll = saveScrollPositions();
        const container = document.getElementById('d2am-tab-content');
        const allSets = getAllManifestSetsWithPerks();
        const q = setsSearchQuery.trim().toLowerCase();
        const filtered = allSets.filter((s) => {
            if (setsFilter === 'owned' && s.owned.total === 0) return false;
            if (setsFilter === 'selected' && !selectedSetNames.has(s.name)) return false;
            if (!q) return true;
            if (s.name.toLowerCase().includes(q)) return true;
            return s.perks.some((p) => p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q));
        });

        const editingRule = editingSetListRuleId ? config.rules.find((r) => r.id === editingSetListRuleId) : null;

        container.innerHTML = `
            <div style="padding:10px 12px;border-bottom:1px solid #1f2937;background:#0f172a;display:flex;flex-direction:column;gap:7px;">
                <input type="text" id="d2am-sets-search" value="${setsSearchQuery.replace(/"/g, '&quot;')}" placeholder="Search set or perk effect (e.g. Speed Booster, Grenade)..." style="width:100%;box-sizing:border-box;background:#111827;color:#fff;border:1px solid #374151;border-radius:6px;padding:6px 10px;font-size:12px;">
                <div style="display:flex;gap:5px;align-items:center;justify-content:space-between;font-size:11px;">
                    <div style="display:flex;gap:4px;">
                        <button class="d2am-chip ${setsFilter === 'all' ? 'active' : ''} d2am-sfilter" data-f="all">All</button>
                        <button class="d2am-chip ${setsFilter === 'owned' ? 'active' : ''} d2am-sfilter" data-f="owned">In DIM</button>
                        <button class="d2am-chip ${setsFilter === 'selected' ? 'active' : ''} d2am-sfilter" data-f="selected">Selected (${selectedSetNames.size})</button>
                    </div>
                    <button id="d2am-sets-clear" class="d2am-chip">Clear</button>
                </div>
            </div>
            <div id="d2am-sets-grid" style="flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:8px;">
                ${filtered.length === 0 ? '<div style="text-align:center;color:#6b7280;font-size:12px;padding:24px;">No armor sets match your filter.</div>' : ''}
                ${filtered.map((s) => {
                    const sel = selectedSetNames.has(s.name);
                    const o = s.owned;
                    const ownedStr = o.total > 0 ? `${o.total} owned (T:${o.Titan} H:${o.Hunter} W:${o.Warlock})` : '0 in DIM';
                    return `
                        <div class="d2am-set-card" data-set-name="${s.name.replace(/"/g, '&quot;')}" style="cursor:pointer;border-radius:8px;padding:9px;border:1px solid ${sel ? '#6366f1' : '#2d3748'};background:${sel ? 'rgba(67,56,202,0.22)' : '#161e2e'};">
                            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:5px;">
                                <div style="display:flex;align-items:center;gap:6px;font-weight:700;font-size:12px;color:#fff;">
                                    <input type="checkbox" ${sel ? 'checked' : ''} style="pointer-events:none;">
                                    <span>${s.name}</span>
                                </div>
                                <span style="font-size:10px;font-family:monospace;color:${o.total > 0 ? '#6ee7b7' : '#6b7280'};">${ownedStr}</span>
                            </div>
                            ${s.perks.length ? s.perks.map((p) => `
                                <div style="background:rgba(6,78,59,0.25);border:1px solid rgba(16,185,129,0.25);border-radius:6px;padding:5px 7px;margin-top:4px;">
                                    <div style="font-size:10px;font-weight:700;color:#34d399;">${p.count}-Piece: ${p.name}</div>
                                    <div style="font-size:10px;color:#d1d5db;line-height:1.35;margin-top:1px;">${p.description}</div>
                                </div>
                            `).join('') : '<div style="font-size:10px;color:#6b7280;font-style:italic;">No Bungie set bonus perks</div>'}
                        </div>
                    `;
                }).join('')}
            </div>
            <div style="padding:10px 12px;border-top:1px solid #374151;background:#111827;display:flex;flex-direction:column;gap:6px;">
                <input type="text" id="d2am-setlist-name" value="${editingRule ? (editingRule.target || '').replace(/"/g, '&quot;') : ''}" placeholder="Set List name (optional, e.g. PvE Armor Sets)" style="width:100%;box-sizing:border-box;background:#1f2937;color:#fff;border:1px solid #374151;border-radius:6px;padding:5px 9px;font-size:11px;">
                <div style="display:flex;gap:6px;">
                    <button id="d2am-save-setlist" ${selectedSetNames.size === 0 ? 'disabled' : ''} style="flex:1;background:#4f46e5;color:#fff;border:none;border-radius:6px;padding:7px;font-weight:700;font-size:11px;cursor:pointer;opacity:${selectedSetNames.size === 0 ? '0.4' : '1'};">${editingRule ? 'Save Set List' : `Create Set List (${selectedSetNames.size})`}</button>
                    ${!editingRule ? `<button id="d2am-add-indiv-sets" ${selectedSetNames.size === 0 ? 'disabled' : ''} style="background:#2563eb;color:#fff;border:none;border-radius:6px;padding:7px 10px;font-weight:700;font-size:11px;cursor:pointer;opacity:${selectedSetNames.size === 0 ? '0.4' : '1'};">Add Individually</button>` : ''}
                </div>
            </div>
        `;

        const searchEl = document.getElementById('d2am-sets-search');
        searchEl.addEventListener('input', (e) => {
            setsSearchQuery = e.target.value;
            const pos = e.target.selectionStart;
            renderSetsTab(config);
            const nextSearch = document.getElementById('d2am-sets-search');
            if (nextSearch) { nextSearch.focus(); nextSearch.setSelectionRange(pos, pos); }
        });

        container.querySelectorAll('.d2am-sfilter').forEach((btn) => {
            btn.addEventListener('click', () => { setsFilter = btn.dataset.f; renderSetsTab(config); });
        });
        document.getElementById('d2am-sets-clear').addEventListener('click', () => {
            selectedSetNames.clear();
            renderSetsTab(config);
        });
        document.getElementById('d2am-sets-grid').addEventListener('click', (e) => {
            const card = e.target.closest('.d2am-set-card');
            if (!card) return;
            const name = card.dataset.setName;
            if (selectedSetNames.has(name)) selectedSetNames.delete(name);
            else selectedSetNames.add(name);
            renderSetsTab(config);
        });

        document.getElementById('d2am-save-setlist').addEventListener('click', () => {
            if (selectedSetNames.size === 0) return;
            const setsArr = Array.from(selectedSetNames).sort();
            const customName = (document.getElementById('d2am-setlist-name').value || '').trim();
            const listName = customName || `Kept Armor Sets (${setsArr.length})`;

            if (editingRule) {
                editingRule.target = listName;
                editingRule.sets = setsArr;
                editingSetListRuleId = null;
            } else {
                config.rules.unshift({
                    id: 'rule_' + Date.now(),
                    type: 'SetList',
                    target: listName,
                    sets: setsArr,
                    classes: [...MASTER_CLASSES],
                    slots: { kept: [...ALL_SLOTS], keepOnePerSet: true },
                    archetypes: { keepAll: true, kept: [], available: MASTER_ARCHETYPES_LIST },
                    tertiary: { keepAll: true, kept: [], available: MASTER_STATS },
                    tuning: { keepAll: true, kept: [], available: MASTER_STATS }
                });
            }
            selectedSetNames.clear();
            saveConfig(config);
            switchTab('rules');
        });

        const indivBtn = document.getElementById('d2am-add-indiv-sets');
        if (indivBtn) {
            indivBtn.addEventListener('click', () => {
                if (selectedSetNames.size === 0) return;
                Array.from(selectedSetNames).sort().reverse().forEach((sName, idx) => {
                    if (config.rules.some((r) => r.type === 'Set' && r.target === sName)) return;
                    config.rules.unshift({
                        id: 'rule_' + (Date.now() + idx),
                        type: 'Set',
                        target: sName,
                        classes: [...MASTER_CLASSES],
                        slots: { kept: [...ALL_SLOTS], keepOnePerSet: true },
                        archetypes: { keepAll: true, kept: [], available: MASTER_ARCHETYPES_LIST },
                        tertiary: { keepAll: true, kept: [], available: MASTER_STATS },
                        tuning: { keepAll: true, kept: [], available: MASTER_STATS }
                    });
                });
                selectedSetNames.clear();
                saveConfig(config);
                switchTab('rules');
            });
        }
        restoreScrollPositions(savedScroll);
    }

    // --- TAB 4: Chase View (Activities, % Collected, Ghost Mod Recommendation) ---
    function getSetSourceName(setName, d2Manifest) {
        if (!d2Manifest?.EquipableItemSet || !d2Manifest?.InventoryItem) return 'Portal / Core Activities';
        const setDef = getManifestAll(d2Manifest.EquipableItemSet).find(
            (s) => s?.displayProperties?.name === setName
        );
        if (!setDef || !Array.isArray(setDef.setItems)) return 'Portal / Core Activities';

        for (const itemHash of setDef.setItems) {
            const itemDef = d2Manifest.InventoryItem.get(itemHash);
            const colHash = itemDef?.collectibleHash;
            if (colHash && d2Manifest.Collectible) {
                const colDef = d2Manifest.Collectible.get(colHash);
                const src = (colDef?.sourceString || '').trim();
                if (src && !src.toLowerCase().startsWith('random perks:')) {
                    return src.replace(/^Source:\s*/i, '').trim();
                }
            }
        }
        return 'Portal / Core Activities';
    }

    function computeChasePlan(config) {
        const d2Manifest = dimStore?.getState()?.manifest?.d2Manifest;
        const keptItems = latestEvaluatedItems.filter((e) => !e.isIgnored && e.finalTag === 'keep');

        const chasedSetConfigs = new Map();

        config.rules.forEach((rule) => {
            const targetSets = rule.type === 'Set' ? [rule.target]
                : rule.type === 'SetList' ? (rule.sets || [])
                : [];
            if (targetSets.length === 0) return;

            const ruleClasses = Array.isArray(rule.classes) && rule.classes.length ? rule.classes : MASTER_CLASSES;
            const ruleSlots = rule.slots?.kept?.length ? rule.slots.kept : ALL_SLOTS;
            const isKeepAllArch = rule.archetypes?.keepAll !== false;
            const ruleArchs = isKeepAllArch ? MASTER_ARCHETYPES_LIST : (rule.archetypes?.kept || []);

            targetSets.forEach((setName) => {
                if (!chasedSetConfigs.has(setName)) {
                    chasedSetConfigs.set(setName, {
                        setName,
                        classes: new Set(),
                        slots: new Set(),
                        archetypes: new Set(),
                        isKeepAllArch: false
                    });
                }
                const entry = chasedSetConfigs.get(setName);
                ruleClasses.forEach((c) => entry.classes.add(c));
                ruleSlots.forEach((s) => entry.slots.add(s));
                if (isKeepAllArch) entry.isKeepAllArch = true;
                ruleArchs.forEach((a) => entry.archetypes.add(a));
            });
        });

        const activitiesMap = new Map();

        chasedSetConfigs.forEach((cfg) => {
            const sourceName = getSetSourceName(cfg.setName, d2Manifest);
            if (!activitiesMap.has(sourceName)) {
                activitiesMap.set(sourceName, {
                    sourceName,
                    sets: [],
                    totalTargets: 0,
                    collectedTargets: 0,
                    missingArchDemand: {}
                });
            }
            const act = activitiesMap.get(sourceName);

            const activeClasses = Array.from(cfg.classes).filter(
                (c) => chaseClassFilter === 'All' || c === chaseClassFilter
            );
            if (activeClasses.length === 0) return;

            const targetSlots = Array.from(cfg.slots);
            const targetArchs = cfg.isKeepAllArch ? MASTER_ARCHETYPES_LIST : Array.from(cfg.archetypes);

            let setTotal = 0;
            let setCollected = 0;
            const missingByClass = {};

            activeClasses.forEach((cls) => {
                const missingSlotsForClass = [];
                targetSlots.forEach((slot) => {
                    setTotal++;
                    const matchingKept = keptItems.filter(
                        (it) => it.set === cfg.setName && it.itemClass === cls && it.slot === slot
                    );
                    if (matchingKept.length > 0) {
                        setCollected++;
                    } else {
                        missingSlotsForClass.push(slot.replace(' Armor', '').replace(' Items', ''));
                    }

                    targetArchs.forEach((arch) => {
                        const hasArch = matchingKept.some((it) => it.arch === arch);
                        if (!hasArch) {
                            act.missingArchDemand[arch] = (act.missingArchDemand[arch] || 0) + 1;
                        }
                    });
                });
                if (missingSlotsForClass.length > 0) {
                    missingByClass[cls] = missingSlotsForClass;
                }
            });

            act.totalTargets += setTotal;
            act.collectedTargets += setCollected;
            act.sets.push({
                setName: cfg.setName,
                total: setTotal,
                collected: setCollected,
                pct: setTotal > 0 ? Math.round((setCollected / setTotal) * 100) : 100,
                missingByClass
            });
        });

        return Array.from(activitiesMap.values())
            .filter((a) => a.totalTargets > 0)
            .map((act) => {
                const pct = Math.round((act.collectedTargets / act.totalTargets) * 100);
                const sortedArchs = Object.entries(act.missingArchDemand).sort((a, b) => b[1] - a[1]);
                const topArch = sortedArchs.length > 0 ? sortedArchs[0][0] : null;
                act.sets.sort((a, b) => a.pct - b.pct);
                return {
                    ...act,
                    pct,
                    recommendedGhostMod: topArch ? `${topArch} Armorer` : null,
                    topArchDemand: sortedArchs.slice(0, 4)
                };
            })
            .sort((a, b) => a.pct - b.pct);
    }

    function renderChaseTab(config) {
        const savedScroll = saveScrollPositions();
        const container = document.getElementById('d2am-tab-content');
        const activities = computeChasePlan(config);

        const totalPieces = activities.reduce((s, a) => s + a.totalTargets, 0);
        const collectedPieces = activities.reduce((s, a) => s + a.collectedTargets, 0);
        const overallPct = totalPieces > 0 ? Math.round((collectedPieces / totalPieces) * 100) : 0;

        container.innerHTML = `
            <div style="padding:10px 12px;border-bottom:1px solid #1f2937;background:#0f172a;display:flex;flex-direction:column;gap:8px;">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                    <div>
                        <div style="font-size:12px;font-weight:800;color:#fff;">Armor Chase Planner</div>
                        <div style="font-size:10px;color:#9ca3af;">Activities &amp; Ghost mods based on your Set / Set List rules</div>
                    </div>
                    <div style="text-align:right;">
                        <div style="font-size:14px;font-weight:800;font-family:monospace;color:${overallPct >= 80 ? '#34d399' : '#93c5fd'};">${overallPct}%</div>
                        <div style="font-size:10px;color:#9ca3af;">${collectedPieces}/${totalPieces} slots</div>
                    </div>
                </div>
                <div style="display:flex;gap:4px;align-items:center;">
                    <span style="font-size:10px;color:#9ca3af;font-weight:700;margin-right:4px;">CLASS:</span>
                    ${['All', ...MASTER_CLASSES].map((c) => `
                        <button class="d2am-chip ${chaseClassFilter === c ? 'active' : ''} d2am-chase-cls" data-cls="${c}">${c}</button>
                    `).join('')}
                </div>
            </div>
            <div id="d2am-chase-list" style="flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:10px;">
                ${activities.length === 0 ? `
                    <div style="text-align:center;color:#6b7280;font-size:12px;padding:30px 14px;line-height:1.5;">
                        No Set or Set List rules found for this class.<br>
                        Add sets in the <b>Sets</b> or <b>Rules</b> tab to see where to farm missing pieces and which Ghost mod to equip!
                    </div>
                ` : activities.map((act) => `
                    <div style="background:#161e2e;border:1px solid #2d3748;border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:8px;">
                        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                            <div>
                                <div style="font-size:13px;font-weight:800;color:#f9fafb;">${act.sourceName}</div>
                                <div style="font-size:10px;color:#9ca3af;">${act.collectedTargets} of ${act.totalTargets} chased slots collected</div>
                            </div>
                            <span style="font-size:12px;font-weight:800;font-family:monospace;padding:2px 7px;border-radius:6px;background:${act.pct === 100 ? 'rgba(16,185,129,0.2)' : 'rgba(59,130,246,0.2)'};color:${act.pct === 100 ? '#34d399' : '#93c5fd'};">${act.pct}%</span>
                        </div>
                        <div style="width:100%;height:6px;background:#0b0f17;border-radius:999px;overflow:hidden;">
                            <div style="width:${act.pct}%;height:100%;background:${act.pct === 100 ? '#10b981' : 'linear-gradient(90deg,#3b82f6,#8b5cf6)'};"></div>
                        </div>
                        ${act.recommendedGhostMod ? `
                            <div style="background:rgba(124,58,237,0.16);border:1px solid rgba(167,139,250,0.35);border-radius:7px;padding:7px 9px;display:flex;flex-direction:column;gap:3px;">
                                <div style="display:flex;justify-content:space-between;align-items:center;">
                                    <span style="font-size:10px;font-weight:800;text-transform:uppercase;color:#c4b5fd;">Recommended Ghost Mod</span>
                                    <span style="font-size:11px;font-weight:800;color:#fff;background:#5b21b6;padding:2px 7px;border-radius:5px;">${act.recommendedGhostMod}</span>
                                </div>
                                <div style="font-size:10px;color:#d1d5db;">
                                    Top needed archetypes: ${act.topArchDemand.map(([a, n]) => `<b>${a}</b> (${n})`).join(' · ')}
                                </div>
                            </div>
                        ` : ''}
                        <div style="display:flex;flex-direction:column;gap:5px;">
                            ${act.sets.map((s) => {
                                const missingEntries = Object.entries(s.missingByClass);
                                return `
                                    <div style="background:#111827;border:1px solid #1f2937;border-radius:6px;padding:6px 8px;">
                                        <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;">
                                            <span style="font-weight:700;color:#e5e7eb;">${s.setName}</span>
                                            <span style="font-family:monospace;color:${s.pct === 100 ? '#34d399' : '#93c5fd'};font-weight:700;">${s.collected}/${s.total} (${s.pct}%)</span>
                                        </div>
                                        ${missingEntries.length > 0 ? `
                                            <div style="font-size:10px;color:#fca5a5;margin-top:3px;">
                                                Missing: ${missingEntries.map(([cls, sls]) => `<b>${cls}:</b> ${sls.join(', ')}`).join(' | ')}
                                            </div>
                                        ` : `<div style="font-size:10px;color:#34d399;margin-top:2px;">All chased slots collected!</div>`}
                                    </div>
                                `;
                            }).join('')}
                        </div>
                    </div>
                `).join('')}
            </div>
        `;

        container.querySelectorAll('.d2am-chase-cls').forEach((btn) => {
            btn.addEventListener('click', () => {
                chaseClassFilter = btn.dataset.cls;
                renderChaseTab(config);
            });
        });
        restoreScrollPositions(savedScroll);
    }


    // --- TAB 5: Weapon Wishlist Selector ---
    function applyWishlistInDim(url) {
        if (!dimStore || !url) return;
        const current = dimStore.getState()?.dimApi?.settings?.wishListSource;
        if (current !== url) {
            dimStore.dispatch({
                type: 'settings/SET',
                payload: { property: 'wishListSource', value: url }
            });
        }
    }

    function renderWishlistTab() {
        const container = document.getElementById('d2am-tab-content');
        const rank = extWishlist?.rank || 'F';
        const ppc = extWishlist?.ppc || '0';
        const url = `${WISHLIST_BASE_URL}MrCharlesWishlist_MR${rank}_PPC${ppc}.txt`;

        container.innerHTML = `
            <div style="padding:14px;display:flex;flex-direction:column;gap:12px;overflow-y:auto;">
                <div>
                    <div style="font-size:13px;font-weight:800;color:#fff;">Weapon Wishlist Selector (Aegis)</div>
                    <div style="font-size:11px;color:#9ca3af;margin-top:2px;">Choose your strictness and apply it directly to DIM's Wish List Source.</div>
                </div>
                <div style="background:#161e2e;border:1px solid #2d3748;border-radius:10px;padding:10px;">
                    <div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#93c5fd;margin-bottom:6px;">Minimum Tier (${rank}+)</div>
                    <div style="display:grid;grid-template-columns:repeat(7,1fr);gap:4px;">
                        ${['S','A','B','C','D','E','F'].map((r) => `
                            <button class="d2am-chip d2am-wl-rank ${r === rank ? 'active' : ''}" data-val="${r}" style="justify-content:center;padding:7px 0;font-size:12px;">${r}</button>
                        `).join('')}
                    </div>
                </div>
                <div style="background:#161e2e;border:1px solid #2d3748;border-radius:10px;padding:10px;">
                    <div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#93c5fd;margin-bottom:6px;">Perks Per Column (${ppc} required)</div>
                    <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:6px;">
                        ${['0','1','2','3'].map((p) => `
                            <button class="d2am-chip d2am-wl-ppc ${p === ppc ? 'active' : ''}" data-val="${p}" style="justify-content:center;padding:7px 0;font-size:12px;">${p}</button>
                        `).join('')}
                    </div>
                </div>
                <div style="background:#161e2e;border:1px solid #2d3748;border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:8px;">
                    <input type="text" id="d2am-wl-url-box" readonly value="${url}" style="width:100%;box-sizing:border-box;background:#111827;color:#9ca3af;border:1px solid #374151;border-radius:6px;padding:6px 8px;font-family:monospace;font-size:10px;">
                    <div style="display:flex;gap:6px;">
                        <button id="d2am-wl-copy" style="flex:1;background:#374151;color:#fff;border:none;border-radius:6px;padding:8px;font-weight:700;font-size:11px;cursor:pointer;">Copy Link</button>
                        <button id="d2am-wl-apply" style="flex:1;background:#4f46e5;color:#fff;border:none;border-radius:6px;padding:8px;font-weight:700;font-size:11px;cursor:pointer;">Apply in DIM</button>
                    </div>
                    <div id="d2am-wl-msg" style="font-size:11px;color:#34d399;min-height:14px;"></div>
                </div>
            </div>
        `;

        const updateWl = (newRank, newPpc) => {
            const newUrl = `${WISHLIST_BASE_URL}MrCharlesWishlist_MR${newRank}_PPC${newPpc}.txt`;
            extWishlist = { rank: newRank, ppc: newPpc, url: newUrl, updatedAt: Date.now() };
            GM_setValue(EXT_WISHLIST_KEY, extWishlist);
            renderWishlistTab();
        };

        container.querySelectorAll('.d2am-wl-rank').forEach((b) => {
            b.addEventListener('click', () => updateWl(b.dataset.val, ppc));
        });
        container.querySelectorAll('.d2am-wl-ppc').forEach((b) => {
            b.addEventListener('click', () => updateWl(rank, b.dataset.val));
        });
        document.getElementById('d2am-wl-copy').addEventListener('click', async () => {
            try { await navigator.clipboard.writeText(url); } catch {}
            document.getElementById('d2am-wl-msg').innerText = 'Copied wishlist URL!';
        });
        document.getElementById('d2am-wl-apply').addEventListener('click', () => {
            applyWishlistInDim(url);
            document.getElementById('d2am-wl-msg').innerText = 'Applied to DIM Wish List Source!';
        });
    }

    // --- Bootstrapping ---

    // Listen for state updates from Chrome Extension storage-bridge
    window.addEventListener('message', (e) => {
        if (e.source !== window || !e.data || e.data.source !== 'd2am_ext_bridge') return;
        if (e.data.type === 'D2AM_SYNC_STATE') {
            const p = e.data.payload || {};
            if (p.rulesRaw !== undefined) extRulesRaw = p.rulesRaw;
            if (p.watermark !== undefined) {
                extWatermark = p.watermark || '0';
                feedWatermark = extWatermark;
            }
            if (p.wishlist && p.wishlist.url) {
                const changed = !extWishlist || extWishlist.url !== p.wishlist.url || extWishlist.updatedAt !== p.wishlist.updatedAt;
                extWishlist = p.wishlist;
                if (changed && p.wishlist.updatedAt) applyWishlistInDim(p.wishlist.url);
                if (drawerExpanded && activeTab === 'wishlist') renderWishlistTab();
            }
            scheduleEvaluation();
        }
    });
    window.postMessage({ source: 'd2am_main_world', type: 'D2AM_REQUEST_STATE' }, '*');

    createFeedUI();
    hideBuiltInItemFeed();
    const domObserver = new MutationObserver(hideBuiltInItemFeed);
    domObserver.observe(document.body, { childList: true, subtree: true });

    const bootInterval = setInterval(() => {
        const store = findReduxStore();
        if (!store) return;
        clearInterval(bootInterval);
        dimStore = store;

        store.subscribe(() => {
            const state = store.getState();
            const currentStores = state.inventory?.stores;
            const currentRulesRaw = GM_getValue(GM_RULES_KEY, '');
            const { tags } = getActiveProfileData(state);

            if (currentStores !== lastStoresRef || currentRulesRaw !== lastRulesRaw || tags !== lastTagsRef) {
                lastStoresRef = currentStores;
                lastRulesRaw = currentRulesRaw;
                lastTagsRef = tags;
                scheduleEvaluation();
            }
        });

        scheduleEvaluation();
    }, 500);
})();
