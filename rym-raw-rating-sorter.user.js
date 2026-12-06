// ==UserScript==
// @name         RYM Raw Rating Sorter
// @namespace    https://github.com/vibes-cartel
// @version      3.0.4
// @description  Re-rank RateYourMusic charts by raw average rating, using exact vote counts. Filter by votes, see what RYM's weighting holds back, flip back to RYM's order, and copy the list.
// @author       vibes-cartel
// @license      MIT
// @homepageURL  https://github.com/vibes-cartel/rym-raw-rating-sorter
// @supportURL   https://github.com/vibes-cartel/rym-raw-rating-sorter/issues
// @downloadURL  https://raw.githubusercontent.com/vibes-cartel/rym-raw-rating-sorter/main/rym-raw-rating-sorter.user.js
// @updateURL    https://raw.githubusercontent.com/vibes-cartel/rym-raw-rating-sorter/main/rym-raw-rating-sorter.user.js
// @match        https://rateyourmusic.com/charts/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    // Load more fetches further chart pages for you. It's off in the public
    // release: RYM's terms of service don't allow automated access to the
    // site without RYM's permission. When on, it's paced and capped.
    const LOAD_MORE_ENABLED = false;
    const DELAY_MS = 4000;          // pause between pages…
    const DELAY_JITTER_MS = 3000;   // …plus up to this much, at random
    const FETCH_TIMEOUT_MS = 30000;
    const DEFAULT_COOLDOWN_S = 60;
    const MAX_PAGES = 10;
    const DEFAULT_PAGE_SIZE = 40;
    const WAIT_FOR_UI_TIMEOUT_MS = 15000;
    const LAYOUT_WAIT_MS = 10000;
    const COLLAPSE_KEY = 'rym-raw-sorter-collapsed';
    const SUPPORT_URL = 'https://github.com/vibes-cartel/rym-raw-rating-sorter/issues';

    const CHART_ITEM = '.page_charts_section_charts_item';
    const CHART_SECTION = '#page_charts_section_charts, .page_charts_section_charts';
    // RYM wraps each entry in a wrapper that sets the rank counter
    // (style="counter-reset: component_charts_counter 7"). Rows are moved as
    // whole wrappers, and renumbered through that same counter.
    const ROW_WRAPPER = '.page_section_charts_item_wrapper';
    const RANK_COUNTER = 'component_charts_counter';

    // Inputs are remembered between pages and visits.
    const STORE_KEY = 'rym-raw-sorter-settings';
    function loadSettings() {
        try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch (e) { return {}; }
    }
    function saveSettings() {
        try {
            localStorage.setItem(STORE_KEY, JSON.stringify({
                minVotes: $('#rym-min-votes').value,
                maxVotes: $('#rym-max-votes').value,
                pages: $('#rym-pages-count')?.value,
            }));
        } catch (e) { /* storage blocked; settings just won't persist */ }
    }

    const $ = (sel, root = document) => root.querySelector(sel);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // Shown during the pause between pages, which is there to go easy on RYM.
    const WAIT_LINES = [
        'Flipping the record over',
        'Sitting out for two bars',
        'Rallentando…',
        'Metric-modulating down a gear',
        'Drifting out of phase',
        'Tempo drop',
        'Going full sludge',
        'Dragging the beat',
        'Slowed + reverb edition',
        'Drawing a ramp down the tempo track',
        'Varispeed knob turned down',
        'Thumb on the tape reel',
        'Dropping into half-time',
        'Knocking 20 BPM off',
        'Waiting for the fade-in',
        'Playing it at 33⅓',
        'Digging through the crates',
        'Letting the reverb tail decay',
        'Counting in: one, two, three, four',
        'Taking it slowcore',
        'Cueing up the hidden track',
        'Letting the needle find the groove',
    ];
    // Shuffled, so every line comes up once before any repeats.
    let waitDeck = [];
    function nextWaitLine() {
        if (waitDeck.length === 0) {
            waitDeck = WAIT_LINES.slice();
            for (let i = waitDeck.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [waitDeck[i], waitDeck[j]] = [waitDeck[j], waitDeck[i]];
            }
        }
        return waitDeck.pop();
    }

    let isLoading = false;
    let stopRequested = false;
    let loadAbort = null;     // cancels the page request in flight
    let cooldownUntil = 0;    // set when RYM answers 429

    // State that persists between loads, so a second load continues where
    // the first stopped instead of re-fetching the same pages.
    let nextChartPage = null;
    const seenKeys = new Set();

    // RYM's "items per page" chart setting, from window.chartSettings or, if
    // RYM hasn't set that up yet, from the inline script that defines it.
    function rymPerPage() {
        const n = parseInt(window.chartSettings?.items_per_page, 10);
        if (n > 0) return n;
        for (const script of document.querySelectorAll('script:not([src])')) {
            const m = script.textContent.match(/"items_per_page"\s*:\s*(\d+)/);
            if (m) return parseInt(m[1], 10);
        }
        return null;
    }

    function pageSize() {
        return rymPerPage() || DEFAULT_PAGE_SIZE;
    }

    // At 40 per page, Load more needs 2.5 times as many requests as at 100.
    const TIP_KEY = 'rym-raw-sorter-hide-per-page-tip';
    function showPerPageTip(panel) {
        const n = rymPerPage();
        let hidden = false;
        try { hidden = localStorage.getItem(TIP_KEY) === '1'; } catch (e) { /* show it */ }
        if (!n || n >= 100 || hidden || $('#rym-sorter-tip') || $('#rym-sorter-restore')) return;

        const tip = document.createElement('div');
        tip.id = 'rym-sorter-tip';
        tip.className = 'rym-sorter-row rym-sorter-tip';
        tip.append(`ⓘ RYM is showing ${n} per page. Set it to 100 in chart settings (⚙ above the chart) so ${LOAD_MORE_ENABLED ? 'each page you load brings in more' : 'there\'s more on the page to sort'}.`);
        const openSettings = window.page?.charts?.onClickSettings;
        if (typeof openSettings === 'function') {
            const a = document.createElement('a');
            a.textContent = 'Open chart settings';
            a.addEventListener('click', () => openSettings.call(window.page.charts));
            tip.append(' ', a);
        }
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'rym-sorter-tip-close';
        close.textContent = '×';
        close.title = "Don't show this again";
        close.addEventListener('click', () => {
            try { localStorage.setItem(TIP_KEY, '1'); } catch (e) { /* just hide it */ }
            tip.remove();
        });
        tip.append(close);
        panel.appendChild(tip);
    }

    // ---------- Rows ----------

    const rowOf = (item) => item.closest(ROW_WRAPPER) || item;
    const itemOf = (row) => (row.matches(CHART_ITEM) ? row : row.querySelector(CHART_ITEM));
    const rowsIn = (root) => Array.from(root.querySelectorAll(CHART_ITEM)).map(rowOf);
    const isShown = (row) => row.style.display !== 'none';

    // RYM's own rank for a row: from the wrapper's id (pos7) or counter, else by position.
    function originalRank(row, fallback) {
        const m = (row.id || '').match(/^pos(\d+)$/) ||
                  (row.getAttribute('style') || '').match(new RegExp(`${RANK_COUNTER}\\s+(\\d+)`));
        return m ? parseInt(m[1], 10) : fallback;
    }

    function rememberRanks(rows, offset) {
        rows.forEach((row, i) => {
            if (!row.dataset.rymRank) row.dataset.rymRank = originalRank(row, offset + i + 1);
        });
    }

    // Rows from fetched pages and from the saved list are inserted as HTML.
    // They're RYM's own markup, but strip anything that could run code
    // (scripts, frames, on…= handlers, javascript: links) before they go
    // into the live page. Covers load lazily, as they would on RYM.
    const RISKY_TAGS = 'script, iframe, frame, object, embed, base, meta, link, style, template, noscript';
    const URL_ATTRS = ['href', 'src', 'srcset', 'action', 'formaction', 'xlink:href', 'data', 'poster'];
    function defuse(root) {
        root.querySelectorAll(RISKY_TAGS).forEach((el) => el.remove());
        [root, ...root.querySelectorAll('*')].forEach((el) => {
            if (!el.attributes) return;
            for (const attr of [...el.attributes]) {
                const name = attr.name.toLowerCase();
                // Browsers ignore tabs, newlines and control characters in a
                // URL's scheme, so "java\tscript:" still runs: test without them.
                if (name.startsWith('on') ||
                    (URL_ATTRS.includes(name) && /^(javascript|vbscript|data:text\/html)/i.test(attr.value.replace(/[\x00-\x20]/g, '')))) {
                    el.removeAttribute(attr.name);
                }
            }
            if (el.tagName === 'IMG' && !el.hasAttribute('loading')) el.setAttribute('loading', 'lazy');
        });
        return root;
    }

    // ---------- Setup ----------

    function init() {
        injectStyles();
        waitForElement(CHART_SECTION, injectUI);
    }

    function injectStyles() {
        if (document.getElementById('rym-raw-sorter-styles')) return;
        const style = document.createElement('style');
        style.id = 'rym-raw-sorter-styles';
        // Layout, surfaces and inputs follow RYM's own theme variables, so the
        // panel fits whichever theme is active. The function colours (blue
        // sort, green load, violet copy) and the striped edge mark it as an
        // add-on rather than a built-in feature. Fallbacks cover a missing variable.
        style.textContent = `
            :root {
                --rrs-sort: var(--btn-primary-background-default, #006ed1);
                --rrs-load: var(--alert-success-background, #a4d9a4);
                --rrs-copy: color-mix(in srgb, #8b5cf6 75%, var(--text-primary, #e6e8ee));
                --rrs-stop: var(--alert-error-background, #ff6b6b);
            }
            #rym-raw-sorter-panel {
                display: flex; flex-direction: column; gap: .6em;
                margin: 0 0 .5em; padding: .75em 1em .75em 1.2em;
                background:
                    linear-gradient(to bottom, var(--rrs-sort), var(--rrs-load), var(--rrs-copy)) left top / 4px 100% no-repeat,
                    var(--surface-primary, #152238);
                color: var(--text-primary, #e6e8ee);
                border: .3px solid var(--ui-divider-line, #323643);
                border-radius: 6px;
            }
            .rym-sorter-row { display: flex; flex-wrap: wrap; align-items: center; gap: .5em .75em; }
            .rym-sorter-title { display: inline-flex; align-items: center; gap: .45em; font-weight: bold; margin-right: .25em; }
            .rym-sorter-logo { width: 1.1em; height: 1.1em; flex: none; }
            .rym-sorter-group { display: inline-flex; align-items: center; gap: .5em; }
            .rym-sorter-divider { align-self: stretch; width: 1px; margin: .2em .25em; background: var(--ui-divider-line, #323643); }
            #rym-raw-sorter-panel label { display: inline-flex; align-items: center; gap: .4em; color: var(--text-secondary, #959caf); }
            #rym-raw-sorter-panel input[type=number] {
                box-sizing: border-box; height: 2.2em; width: 4.5em; margin: 0; padding: 0 .4em;
                font: inherit; color: var(--text-primary, #e6e8ee);
                background: var(--surface-secondary, #1c2b45);
                border: 1px solid var(--ui-divider-line, #323643); border-radius: 3px;
            }
            .rym-btn {
                box-sizing: border-box; height: 2.2em; margin: 0; padding: 0 .9em;
                font: inherit; font-weight: bold; line-height: 1; white-space: nowrap;
                border: none; border-radius: 3px; cursor: pointer;
            }
            /* Sort is the main action: solid, in RYM's own blue. */
            .rym-btn-primary { background: var(--rrs-sort); color: var(--btn-primary-text, #fff); }
            .rym-btn-primary:hover { background: var(--btn-primary-background-hover, #1e5399); }
            /* The others are tonal: a tint of their colour, so they stay distinct but quieter. */
            .rym-btn-tonal {
                color: color-mix(in srgb, var(--tone) 85%, var(--text-primary, #e6e8ee));
                background: color-mix(in srgb, var(--tone) 15%, var(--surface-primary, #152238));
                box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tone) 45%, transparent);
            }
            .rym-btn-tonal:hover { background: color-mix(in srgb, var(--tone) 28%, var(--surface-primary, #152238)); }
            #rym-unfurl-btn { --tone: var(--rrs-load); }
            #rym-stop-btn   { --tone: var(--rrs-stop); }
            #rym-copy-btn   { --tone: var(--rrs-copy); margin-left: auto; } /* right edge, on whichever line it lands */
            .rym-btn:disabled, #rym-raw-sorter-panel input:disabled { opacity: .45; cursor: default; }
            #rym-sort-btn:disabled { cursor: not-allowed; }           /* the filter would hide everything */
            .rym-busy #rym-sort-btn:disabled { opacity: .8; cursor: progress; } /* "Sorting…" */
            .rym-busy, .rym-busy * { cursor: progress; }
            .rym-sorter-tip { font-size: .9em; color: var(--text-secondary, #959caf); }
            .rym-sorter-tip a { cursor: pointer; }
            .rym-sorter-tip-close { margin-left: .5em; background: none; border: none; padding: 0 .2em; font: inherit; color: inherit; cursor: pointer; }
            .rym-pages-left { font-size: .9em; color: var(--text-secondary, #959caf); white-space: nowrap; }
            #rym-sorter-status { font-size: .9em; color: var(--text-secondary, #959caf); }
            #rym-raw-sorter-panel select {
                box-sizing: border-box; height: 2.2em; margin: 0; padding: 0 .3em;
                font: inherit; color: var(--text-primary, #e6e8ee);
                background: var(--surface-secondary, #1c2b45);
                border: 1px solid var(--ui-divider-line, #323643); border-radius: 3px;
            }
            #rym-raw-sorter-panel #rym-max-votes { width: 4em; }
            #rym-filter-preview.rym-preview-all { color: var(--alert-error-background, #ff6b6b); font-weight: bold; }
            .rym-sorter-title { cursor: pointer; }
            #rym-raw-sorter-panel { position: relative; padding-right: 2.4em; } /* room for ▾ */
            #rym-collapse-btn {
                position: absolute; top: .45em; right: .5em; padding: .1em .4em; background: none; border: none;
                font: inherit; color: var(--text-secondary, #959caf); cursor: pointer;
            }
            #rym-raw-sorter-panel.rym-collapsed { gap: 0; padding-top: .4em; padding-bottom: .4em; }
            #rym-raw-sorter-panel.rym-collapsed > :not(:first-child),
            #rym-raw-sorter-panel.rym-collapsed .rym-sorter-row:first-child > :not(.rym-sorter-title):not(#rym-collapse-btn) { display: none; }

            @keyframes rymRawFlash {
                0%   { box-shadow: inset 0 0 0 100vmax color-mix(in srgb, var(--rrs-sort) 25%, transparent); }
                100% { box-shadow: inset 0 0 0 100vmax transparent; }
            }
            .rym-raw-flash > ${CHART_ITEM}, ${CHART_ITEM}.rym-raw-flash { animation: rymRawFlash 1.4s ease-out; }
            @keyframes rymRawPulse {
                0%   { box-shadow: 0 0 0 0 color-mix(in srgb, var(--rrs-sort) 70%, transparent); }
                100% { box-shadow: 0 0 0 8px transparent; }
            }
            .rym-raw-pulse { animation: rymRawPulse 0.9s ease-out; }

            /* Rows added by "Load more", before the next sort: a green edge, like the button. */
            .rym-fresh > ${CHART_ITEM}, ${CHART_ITEM}.rym-fresh {
                box-shadow: inset 4px 0 0 var(--rrs-load);
            }

            /* Movement badges, styled like RYM's own "lyrics" chip. */
            .rym-move {
                display: inline-block; margin-right: .5em; padding: 0 .5em;
                font-size: .7em; font-weight: bold; line-height: 1.25; vertical-align: middle;
                background: var(--surface-tertiary, #23324d); color: var(--text-secondary, #959caf);
                border-radius: 1em;
            }
            .rym-move-up   { color: var(--alert-success-background, #a4d9a4); }
            .rym-move-down { color: var(--alert-error-background, #ff6b6b); }
            .rym-move-new  { color: color-mix(in srgb, var(--rrs-sort) 60%, var(--text-primary, #e6e8ee)); background: color-mix(in srgb, var(--rrs-sort) 22%, var(--surface-tertiary, #23324d)); }

            /* RYM's original rank, under the new one. */
            .rym-orig-rank { display: block; margin-top: .2em; font-size: .55em; font-weight: normal; color: var(--text-secondary, #959caf); white-space: nowrap; }

            /* Page links for pages already loaded below. */
            .ui_pagination_number.rym-page-loaded { opacity: .4; }
        `;
        document.head.appendChild(style);
    }

    // Restart a CSS animation even if the class is already present.
    function replayAnimation(el, cls) {
        el.classList.remove(cls);
        void el.offsetWidth;
        el.classList.add(cls);
    }

    function waitForElement(selector, callback, timeoutMs = WAIT_FOR_UI_TIMEOUT_MS) {
        const existing = $(selector);
        if (existing) return callback(existing);

        const observer = new MutationObserver(() => {
            const found = $(selector);
            if (found) {
                cleanup();
                callback(found);
            }
        });
        const timer = setTimeout(() => {
            cleanup();
            console.warn(`[RYM Raw Sorter] Gave up waiting for "${selector}".`);
        }, timeoutMs);

        function cleanup() {
            observer.disconnect();
            clearTimeout(timer);
        }

        observer.observe(document.body, { childList: true, subtree: true });
    }

    function injectUI(targetContainer) {
        if (document.getElementById('rym-raw-sorter-panel')) return;

        const panel = document.createElement('div');
        panel.id = 'rym-raw-sorter-panel';
        panel.innerHTML = `
            <div class="rym-sorter-row">
                <span class="rym-sorter-title">
                    <svg class="rym-sorter-logo" viewBox="0 0 16 16" aria-hidden="true">
                        <rect x="1" y="2" width="14" height="3" rx="1.5" fill="var(--rrs-sort)"/>
                        <rect x="1" y="6.5" width="10" height="3" rx="1.5" fill="var(--rrs-load)"/>
                        <rect x="1" y="11" width="6" height="3" rx="1.5" fill="var(--rrs-copy)"/>
                    </svg>
                    Raw Rating Sorter
                </span>
                <span class="rym-sorter-group">
                    <label for="rym-min-votes">Min votes</label>
                    <input type="number" id="rym-min-votes" value="10" min="0">
                    <label for="rym-max-votes" title="Optional: leave out anything with more votes than this, to find lesser-known releases.">Max</label>
                    <input type="number" id="rym-max-votes" min="0" placeholder="any">
                    <span id="rym-filter-preview" class="rym-pages-left" aria-live="polite"></span>
                    <select id="rym-sort-mode" aria-label="Order"
                        title="Raw average: highest average first. Biggest gainers: what RYM's weighting holds back most, first. RYM's order: back to RYM's own ranking.">
                        <option value="raw">Raw average</option>
                        <option value="gainers">Biggest gainers</option>
                        <option value="rym">RYM's order</option>
                    </select>
                    <button type="button" id="rym-sort-btn" class="rym-btn rym-btn-primary"
                        title="Rank everything loaded in the chosen order. Ties go to the one with more votes.">Sort</button>
                </span>
                <span class="rym-sorter-divider"></span>
                <span class="rym-sorter-group">
                    <label for="rym-pages-count">Pages to add</label>
                    <input type="number" id="rym-pages-count" value="3" min="1" max="${MAX_PAGES}">
                    <span id="rym-pages-left" class="rym-pages-left"></span>
                    <button type="button" id="rym-unfurl-btn" class="rym-btn rym-btn-tonal"
                        title="Adds the next chart pages below, in RYM's order. It waits a few seconds between pages to go easy on RYM. Sort afterwards to rank them. RYM's own pop-ups and players don't work on the rows it adds.">Load more</button>
                    <button type="button" id="rym-stop-btn" class="rym-btn rym-btn-tonal" style="display: none;">Stop</button>
                </span>
                <button type="button" id="rym-copy-btn" class="rym-btn rym-btn-tonal">Copy list</button>
                <button type="button" id="rym-collapse-btn" aria-expanded="true" title="Hide the panel">▾</button>
            </div>
            <div id="rym-sorter-status" class="rym-sorter-row" aria-live="polite"></div>
        `;

        targetContainer.parentNode.insertBefore(panel, targetContainer);
        if (!LOAD_MORE_ENABLED) {
            const group = $('#rym-unfurl-btn', panel).closest('.rym-sorter-group');
            group.previousElementSibling?.remove(); // its divider
            group.remove();
        }

        const saved = loadSettings();
        if (saved.minVotes) $('#rym-min-votes').value = saved.minVotes;
        if (saved.maxVotes) $('#rym-max-votes').value = saved.maxVotes;
        if (LOAD_MORE_ENABLED) {
            if (saved.pages) $('#rym-pages-count').value = saved.pages;
            $('#rym-pages-count').addEventListener('change', refreshPageLimit);
        }
        ['#rym-min-votes', '#rym-max-votes'].forEach((sel) => {
            $(sel).addEventListener('change', () => {
                // Typed values: whole numbers, not below 0 (Max may be left empty).
                const el = $(sel);
                const n = parseInt(el.value, 10);
                el.value = Number.isFinite(n) ? String(Math.max(0, n)) : (sel === '#rym-max-votes' ? '' : '0');
                refreshFilterPreview();
            });
            $(sel).addEventListener('input', refreshFilterPreviewSoon);
            $(sel).addEventListener('keydown', (e) => { if (e.key === 'Enter') requestSort(); });
        });
        ['#rym-min-votes', '#rym-max-votes', '#rym-pages-count'].forEach((sel) => $(sel)?.addEventListener('change', saveSettings));
        $('#rym-sort-mode').addEventListener('change', () => { if (sortedOnce) requestSort(); });
        refreshPageLimit();

        // Copy: playlist importers only make sense for music.
        const music = !['film', 'tv', 'game'].includes(location.pathname.split('/')[3] || '');
        $('#rym-copy-btn').title = music
            ? 'Copies what\'s shown, in order, as "Artist - Title" lines. Paste into TuneMyMusic or Soundiiz to make a playlist.'
            : 'Copies what\'s shown, in order, as "Credits - Title" lines.';

        // Collapse to just the title, remembered.
        const setCollapsed = (on) => {
            panel.classList.toggle('rym-collapsed', on);
            const btn = $('#rym-collapse-btn');
            btn.textContent = on ? '▸' : '▾';
            btn.title = on ? 'Show the panel' : 'Hide the panel';
            btn.setAttribute('aria-expanded', String(!on));
        };
        let collapsed = false;
        try { collapsed = localStorage.getItem(COLLAPSE_KEY) === '1'; } catch (e) { /* open */ }
        setCollapsed(collapsed);
        const toggle = () => {
            const on = !panel.classList.contains('rym-collapsed');
            setCollapsed(on);
            try { localStorage.setItem(COLLAPSE_KEY, on ? '1' : '0'); } catch (e) { /* not remembered */ }
        };
        $('#rym-collapse-btn').addEventListener('click', toggle);
        $('.rym-sorter-title', panel).addEventListener('click', toggle);

        $('#rym-copy-btn').addEventListener('click', () => copyVisibleList());
        $('#rym-sort-btn').addEventListener('click', () => requestSort());
        if (LOAD_MORE_ENABLED) {
            $('#rym-unfurl-btn').addEventListener('click', () => startLoadMore());
            $('#rym-stop-btn').addEventListener('click', stopLoading);
            $('#rym-pages-count').addEventListener('keydown', (e) => { if (e.key === 'Enter') startLoadMore(); });
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isLoading) stopLoading(); });
        }

        const count = rowsIn(document).length;
        updateStatus(count ? startingStatus(count) : 'Waiting for the chart to load…');
        refreshCopyLabel();
        refreshFilterPreview();
        offerRestore(panel);
        // Without Load more, the page size is all there is to sort: say so up front.
        if (!LOAD_MORE_ENABLED) showPerPageTip(panel);
        if (!count) watchForRows();
    }

    const startingStatus = (count) =>
        `${count} ${chartNoun(count)} on this page, in RYM's ranking. Sort re-ranks them by raw average.`;

    // If the chart has no entries we can find, say so rather than sitting
    // there doing nothing: RYM's layout has probably changed.
    function watchForRows() {
        let waited = 0;
        const timer = setInterval(() => {
            waited += 500;
            const n = rowsIn(document).length;
            if (n) {
                clearInterval(timer);
                updateStatus(startingStatus(n));
                refreshCopyLabel();
                refreshFilterPreview();
            } else if (waited >= LAYOUT_WAIT_MS) {
                clearInterval(timer);
                updateStatus("Couldn't find the chart entries on this page, so there's nothing to sort. RYM's layout may have changed.", { report: true });
            }
        }, 500);
    }

    function stopLoading() {
        if (!isLoading) return;
        stopRequested = true;
        loadAbort?.abort();
        updateStatus('Stopping…');
    }

    // ---------- Filter ----------

    function readFilter() {
        const min = Math.max(0, parseInt($('#rym-min-votes').value, 10) || 0);
        const maxRaw = parseInt($('#rym-max-votes')?.value, 10);
        const max = Number.isFinite(maxRaw) && maxRaw >= 0 ? maxRaw : null;
        return { min, max };
    }

    const passes = (m, { min, max }) => m.avg > 0 && m.votes >= min && (max === null || m.votes <= max);

    // Why the filter would hide every row, or null if it wouldn't.
    function filterBlocksAll(mapped, filter) {
        if (!mapped.length || mapped.some((m) => passes(m, filter))) return null;
        const few = mapped.some((m) => m.avg > 0 && m.votes < filter.min);
        const many = mapped.some((m) => m.avg > 0 && m.votes >= filter.min && filter.max !== null && m.votes > filter.max);
        if (!few && !many) return null; // nothing rated: not the filter's doing
        const n = mapped.length;
        const limits = [few && `Min votes ${filter.min}`, many && `Max ${filter.max}`].filter(Boolean).join(' and ');
        const fix = few && many ? 'Loosen them' : few ? 'Lower it' : 'Raise or clear it';
        return { message: `${limits} would hide all ${n} ${chartNoun(n)}. ${fix} to sort.` };
    }

    // While the filter would hide everything, Sort is switched off, and the
    // status line says why. When the filter allows rows again, the status
    // line goes back to what it said before.
    let sortBlocked = null;
    let statusBeforeBlock = null;
    function setSortBlocked(blocked) {
        const status = $('#rym-sorter-status');
        if (blocked && status) {
            if (!sortBlocked) statusBeforeBlock = status.textContent;
            if (status.textContent !== blocked.message) updateStatus(blocked.message);
        } else if (sortBlocked && status) {
            if (status.textContent === sortBlocked.message && statusBeforeBlock !== null) updateStatus(statusBeforeBlock);
            statusBeforeBlock = null;
        }
        sortBlocked = blocked;
        const btn = $('#rym-sort-btn');
        if (!btn || sorting) return;
        btn.disabled = !!blocked;
        if (!btn.dataset.title) btn.dataset.title = btn.title;
        btn.title = blocked ? blocked.message : btn.dataset.title;
    }

    // "hides 23 of 100" beside the filter, before anything is sorted.
    function refreshFilterPreview() {
        const el = $('#rym-filter-preview');
        if (!el) return;
        const rows = rowsIn(document);
        const mapped = rows.map(metricsOf);
        if (!mapped.some((m) => m.readable)) {
            el.textContent = '';
            el.classList.remove('rym-preview-all');
            setSortBlocked(null);
            return;
        }
        const filter = readFilter();
        const hides = mapped.filter((m) => !passes(m, filter)).length;
        const blocked = filterBlocksAll(mapped, filter);
        el.textContent = blocked ? `hides all ${hides}` : hides ? `hides ${hides} of ${rows.length}` : 'hides none';
        el.classList.toggle('rym-preview-all', !!blocked);
        setSortBlocked(blocked);
    }
    let previewTimer = null;
    function refreshFilterPreviewSoon() {
        clearTimeout(previewTimer);
        previewTimer = setTimeout(refreshFilterPreview, 150);
    }

    function updateStatus(msg, { report = false } = {}) {
        const el = $('#rym-sorter-status');
        if (!el) return;
        el.textContent = msg;
        if (report) {
            const a = document.createElement('a');
            a.href = SUPPORT_URL;
            a.target = '_blank';
            a.rel = 'noopener';
            a.textContent = 'Report it';
            el.append(' ', a);
        }
    }

    // ---------- Wording ----------

    // "songs", "albums", "films"… from the chart URL (/charts/top/song/…).
    const CHART_TYPES = {
        album: 'album', ep: 'EP', single: 'single', mixtape: 'mixtape', compilation: 'compilation',
        song: 'song', film: 'film', tv: 'show', musicvideo: 'music video', game: 'game',
    };
    function chartNoun(count) {
        const type = location.pathname.split('/')[3] || '';
        const word = CHART_TYPES[type] || (type.includes(',') ? 'release' : 'item');
        return count === 1 ? word : `${word}s`;
    }

    function refreshCopyLabel() {
        const btn = $('#rym-copy-btn');
        if (!btn || btn.dataset.copied) return;
        const n = rowsIn(document).filter(isShown).length;
        btn.textContent = n ? `Copy ${n} ${chartNoun(n)}` : 'Copy list';
    }

    // "just now", "5 min ago", "2 h ago" (saved lists last 12 hours at most).
    function ago(ts) {
        const min = Math.round((Date.now() - ts) / 60000);
        if (min < 1) return 'just now';
        if (min < 60) return `${min} min ago`;
        return `${Math.round(min / 60)} h ago`;
    }

    function timeNow() {
        return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
    }

    // ---------- Copy ----------

    function textOf(el) {
        return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
    }

    function describeItem(el) {
        const title = textOf(
            el.querySelector('.page_charts_section_charts_item_title .ui_name_locale_original') ||
            el.querySelector('.page_charts_section_charts_item_title .ui_name_locale') ||
            el.querySelector('a[href*="/release/"], a[href*="/song/"], a[href*="/film/"]')
        );
        const credits = Array.from(el.querySelectorAll(
            '.page_charts_section_charts_item_credited_text a.artist, a[href^="/artist/"]'
        )).map((a) => textOf(a.querySelector('.ui_name_locale_original') || a)).filter(Boolean);
        const artist = [...new Set(credits)].join(', ');
        return artist ? `${artist} - ${title}` : title;
    }

    async function copyVisibleList() {
        const lines = rowsIn(document).filter(isShown).map((row) => describeItem(itemOf(row))).filter(Boolean);
        if (lines.length === 0) {
            updateStatus('Nothing to copy yet.');
            return;
        }
        const text = lines.join('\n');
        let copied = false;
        try {
            await navigator.clipboard.writeText(text);
            copied = true;
        } catch (e) {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.cssText = 'position: fixed; opacity: 0;';
            document.body.appendChild(ta);
            ta.select();
            try { copied = document.execCommand('copy') === true; } catch (e2) { copied = false; }
            ta.remove();
        }
        if (!copied) {
            updateStatus("Couldn't copy: the browser didn't allow access to the clipboard. Try again after clicking on the page.");
            return;
        }
        const btn = $('#rym-copy-btn');
        btn.textContent = 'Copied ✓';
        btn.dataset.copied = '1';
        replayAnimation(btn, 'rym-raw-pulse');
        setTimeout(() => { delete btn.dataset.copied; refreshCopyLabel(); }, 1800);
        updateStatus(`Copied ${lines.length} ${chartNoun(lines.length)} as "Artist - Title" lines.`);
    }

    // ---------- Parsing ----------

    // Takes the first number in the text, with an optional k/m suffix.
    // Handles "1,234", "1.2k", "/ 3k", and elements that contain both an
    // abbreviated and a full count ("1.2k 1,234").
    function parseVoteCount(text) {
        if (!text) return 0;
        const m = text.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*([km])?/i);
        if (!m) return 0;
        const n = parseFloat(m[1]);
        const suffix = (m[2] || '').toLowerCase();
        const mult = suffix === 'k' ? 1e3 : suffix === 'm' ? 1e6 : 1;
        return Math.round(n * mult);
    }

    function parseAverage(el) {
        if (!el) return 0;
        const m = el.textContent.match(/\d+(?:\.\d+)?/);
        return m ? parseFloat(m[0]) : 0;
    }

    // Stable identity for an item, used to drop duplicates across pages and runs.
    function itemKey(el) {
        const preferred = ['a[href*="/release/"]', 'a[href*="/film/"]', 'a[href*="/song/"]', 'a[href]'];
        for (const sel of preferred) {
            const link = el.querySelector(sel);
            if (link) return link.getAttribute('href');
        }
        return el.textContent.replace(/\s+/g, ' ').trim().slice(0, 200);
    }

    // RYM shows big vote counts rounded ("3k") but puts the exact figure in
    // the hover tooltip's data-tiptip="2,880". Its own scripts remove that
    // attribute once the page has loaded, so the sorter copies it into
    // data-rym-votes first (see "Start" at the bottom). Pages fetched by
    // Load more still have data-tiptip, straight from the server.
    const RATINGS = '.page_charts_section_charts_item_details_ratings';
    const EXACT_VOTES = `${RATINGS} [data-tiptip], ${RATINGS}[data-tiptip]`;

    function keepExactVotes(root) {
        if (!root.querySelectorAll) return;
        root.querySelectorAll(EXACT_VOTES).forEach((el) => {
            if (!el.dataset.rymVotes) el.dataset.rymVotes = el.dataset.tiptip;
        });
    }

    // Show the exact count instead of RYM's rounded "3k", in RYM's own
    // formatting ("2,880"). Only once the row has finished parsing.
    // Where the exact count can be: on an element inside the ratings
    // (RYM's markup today) or on the ratings element itself.
    const EXACT_HOLDERS = `${RATINGS} [data-rym-votes], ${RATINGS} [data-tiptip], ${RATINGS}[data-rym-votes], ${RATINGS}[data-tiptip]`;
    const exactRaw = (el) => (el.dataset.rymVotes || el.dataset.tiptip || '').trim();
    const isCount = (raw) => /^\d[\d,.\s]*$/.test(raw);

    function showExactCounts(root) {
        if (!root.querySelectorAll) return;
        root.querySelectorAll(EXACT_HOLDERS).forEach((el) => {
            const raw = exactRaw(el);
            if (!isCount(raw)) return;
            const text = el.matches(RATINGS) ? `/ ${raw}` : raw; // keep RYM's "/ " on the ratings element
            if (el.textContent.trim() === text) return;
            el.textContent = ` ${text} `;
        });
    }

    function exactVotes(el) {
        const tip = [...el.querySelectorAll(EXACT_HOLDERS)].find((t) => isCount(exactRaw(t)));
        const n = tip ? parseInt(exactRaw(tip).replace(/[^\d]/g, ''), 10) : NaN;
        return Number.isFinite(n) ? n : null;
    }

    function metricsOf(row) {
        const el = itemOf(row);
        const avgEl = el.querySelector('.page_charts_section_charts_item_details_average_num') ||
                      el.querySelector('[class*="average_num"]');
        const countEl = el.querySelector(`${RATINGS} .full`) ||
                        el.querySelector(RATINGS) ||
                        el.querySelector('[class*="details_ratings"]');
        const exact = exactVotes(el);
        const avg = parseAverage(avgEl);
        return {
            row,
            key: itemKey(el),
            readable: avg > 0, // a rating was found and it parsed as a number
            avg,
            votes: exact !== null ? exact : (countEl ? parseVoteCount(countEl.textContent) : 0),
        };
    }

    // ---------- Sort & filter ----------

    // ▲/▼ compare a row's place with where RYM ranks it among the same rows
    // shown. NEW marks rows that came in by Load more since the last sort.
    function setMoveBadge(row, delta, isNew = false) {
        const item = itemOf(row);
        item.querySelectorAll('.rym-move').forEach((b) => b.remove());
        const host = item.querySelector('.page_charts_section_charts_item_title') || item;
        const add = (cls, text, title) => {
            const badge = document.createElement('span');
            badge.className = `rym-move ${cls}`;
            badge.textContent = text;
            badge.title = title;
            host.insertBefore(badge, host.firstChild);
        };
        const rymNote = row.dataset.rymRank ? ` (RYM #${row.dataset.rymRank} overall)` : '';
        if (delta > 0) add('rym-move-up', `▲ ${delta}`, `${delta} place${delta === 1 ? '' : 's'} higher than in RYM's order of the rows shown${rymNote}`);
        else if (delta < 0) add('rym-move-down', `▼ ${-delta}`, `${-delta} place${delta === -1 ? '' : 's'} lower than in RYM's order of the rows shown${rymNote}`);
        if (isNew) add('rym-move-new', 'NEW', 'Added by Load more since the last sort');
    }

    const rymRankOf = (row) => +row.dataset.rymRank || Infinity;

    // Puts ▲/▼ on ranked rows: their place among themselves in RYM's order
    // against their raw-average place (row.dataset.rymNewRank).
    function badgeAgainstRym(rankedRows, freshRows = new Set()) {
        const rymPos = new Map([...rankedRows].sort((a, b) => rymRankOf(a) - rymRankOf(b)).map((row, i) => [row, i]));
        let up = 0, down = 0;
        rankedRows.forEach((row) => {
            const delta = rymPos.get(row) - (+row.dataset.rymNewRank - 1);
            if (delta > 0) up++;
            else if (delta < 0) down++;
            setMoveBadge(row, delta, freshRows.has(row));
        });
        return { up, down };
    }

    // The big number becomes the new rank (via RYM's own counter); RYM's
    // rank goes underneath when it's different.
    function setRank(row, rank) {
        row.style.counterReset = `${RANK_COUNTER} ${rank}`;
        row.dataset.rymNewRank = rank;
        const orig = row.dataset.rymRank;
        itemOf(row).querySelectorAll('.page_charts_section_charts_item_number').forEach((numEl) => {
            let note = numEl.querySelector('.rym-orig-rank');
            if (!orig || +orig === rank) {
                note?.remove();
                return;
            }
            if (!note) {
                note = document.createElement('span');
                note.className = 'rym-orig-rank';
                numEl.appendChild(note);
            }
            note.textContent = `RYM #${orig}`;
            note.title = `Number ${orig} on RYM's own chart`;
        });
    }

    // Shows "Sorting…" and lets the browser paint it before the work starts,
    // so a big sort never looks like a dead click.
    let sorting = false;
    const nextPaint = () => new Promise((resolve) => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(resolve, 0));
        else setTimeout(resolve, 0);
    });
    async function requestSort() {
        if (sorting) return;
        refreshFilterPreview();
        if (sortBlocked) {
            updateStatus(sortBlocked.message);
            return;
        }
        sorting = true;
        const btn = $('#rym-sort-btn');
        const panel = $('#rym-raw-sorter-panel');
        const n = rowsIn(document).length;
        btn.disabled = true;
        btn.textContent = 'Sorting…';
        panel.classList.add('rym-busy');
        if (n) updateStatus(`Re-ranking ${n} ${chartNoun(n)}…`);
        await nextPaint();
        try {
            if (sortAndFilter()) sortedOnce = true;
        } finally {
            btn.textContent = 'Sort';
            panel.classList.remove('rym-busy');
            sorting = false;
            setSortBlocked(sortBlocked);
            saveStateSoon();
        }
    }

    const prefersReducedMotion = () =>
        !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    const SORT_MODES = ['raw', 'gainers', 'rym'];
    const sortMode = () => (SORT_MODES.includes($('#rym-sort-mode')?.value) ? $('#rym-sort-mode').value : 'raw');

    function sortAndFilter({ restoring = false } = {}) {
        const filter = readFilter();
        const mode = sortMode();
        const rows = rowsIn(document);

        if (rows.length === 0) {
            updateStatus('No chart entries found yet. Wait for the chart to finish loading.');
            return false;
        }
        rememberRanks(rows, (getCurrentPageNumber() - 1) * pageSize());
        const mapped = rows.map(metricsOf);
        if (!mapped.some((m) => m.readable)) {
            updateStatus("Couldn't find the ratings on this page, so nothing was moved or hidden. RYM's layout may have changed.", { report: true });
            return false;
        }

        // Which rows pass the filter. If none would, leave the chart alone:
        // an empty chart looks broken, and the vote limits are remembered
        // across charts, so a limit that suits one chart can empty another.
        let fewVotes = 0, manyVotes = 0, unrated = 0;
        const shownRows = mapped.filter((m) => {
            if (passes(m, filter)) return true;
            if (!(m.avg > 0)) unrated++;
            else if (m.votes < filter.min) fewVotes++;
            else manyVotes++;
            return false;
        });
        const blocked = filterBlocksAll(mapped, filter);
        if (blocked) {
            updateStatus(blocked.message);
            return false;
        }

        // Where each shown row is now, to flash the ones that move.
        const before = new Map(mapped.filter((m) => isShown(m.row)).map((m, i) => [m.row, i]));
        const freshRows = new Set(sortedOnce ? mapped.filter((m) => m.row.classList.contains('rym-fresh')).map((m) => m.row) : []);

        // FLIP animation, part 1: remember the on-screen position of rows near the viewport.
        const animate = !restoring && !prefersReducedMotion();
        const viewH = window.innerHeight || 800;
        const startTops = new Map();
        if (animate) {
            for (const { row } of mapped) {
                if (!isShown(row)) continue;
                const r = row.getBoundingClientRect();
                if (r.top >= viewH * 2) break; // rows are in page order, so the rest are further down
                if (r.bottom > -viewH) startTops.set(row, r.top);
                if (startTops.size >= 150) break;
            }
        }

        // Re-insert at the position of the first row, so sorted rows stay
        // above anything else that shares the same parent.
        const parent = rows[0].parentNode;
        const marker = document.createComment('rym-raw-sorter');
        parent.insertBefore(marker, rows[0]);

        // Raw-average places, and RYM's order, among the rows that pass the filter.
        const byRaw = [...shownRows].sort((a, b) => (b.avg - a.avg) || (b.votes - a.votes));
        const rawPos = new Map(byRaw.map((m, i) => [m, i]));
        const byRym = [...shownRows].sort((a, b) => (rymRankOf(a.row) - rymRankOf(b.row)) || (rawPos.get(a) - rawPos.get(b)));
        const rymPos = new Map(byRym.map((m, i) => [m, i]));
        const gain = (m) => rymPos.get(m) - rawPos.get(m);
        const ordered = mode === 'rym' ? byRym
            : mode === 'gainers' ? [...shownRows].sort((a, b) => (gain(b) - gain(a)) || (rawPos.get(a) - rawPos.get(b)))
            : byRaw;
        const hiddenRows = mapped.filter((m) => !rawPos.has(m)).sort((a, b) => rymRankOf(a.row) - rymRankOf(b.row));

        const frag = document.createDocumentFragment();
        const flash = [];
        let up = 0, down = 0, added = 0;
        ordered.forEach((m, i) => {
            const { row } = m;
            row.style.display = '';
            row.classList.remove('rym-raw-flash', 'rym-fresh');
            itemOf(row).classList.remove('rym-fresh');
            if (mode === 'rym') {
                setRank(row, rymRankOf(row) === Infinity ? i + 1 : rymRankOf(row));
                setMoveBadge(row, 0);
            } else {
                setRank(row, rawPos.get(m) + 1);
                const delta = gain(m);
                if (delta > 0) up++;
                else if (delta < 0) down++;
                setMoveBadge(row, delta, freshRows.has(row));
            }
            if (freshRows.has(row)) added++;
            if (!restoring && before.get(row) !== i) flash.push(row);
            frag.appendChild(row);
        });
        hiddenRows.forEach(({ row }) => {
            row.style.display = 'none';
            setMoveBadge(row, 0);
            row.classList.remove('rym-raw-flash', 'rym-fresh');
            itemOf(row).classList.remove('rym-fresh');
            frag.appendChild(row);
        });

        parent.insertBefore(frag, marker);
        marker.remove();

        // Restart the flash on changed rows with one reflow for all of them,
        // not one per row (that was what made big sorts slow).
        if (flash.length) {
            void parent.offsetWidth;
            flash.forEach((row) => row.classList.add('rym-raw-flash'));
        }

        // FLIP animation, part 2: start each row where it was, then let it glide into place.
        if (animate && startTops.size) {
            // Measure everything first, then move, so the browser lays out once.
            const moves = [];
            startTops.forEach((oldTop, row) => {
                if (!isShown(row)) return;
                const dy = oldTop - row.getBoundingClientRect().top;
                if (Math.abs(dy) >= 1) moves.push([row, dy]);
            });
            const moving = moves.map(([row, dy]) => {
                row.style.transition = 'none';
                row.style.transform = `translateY(${dy}px)`;
                return row;
            });
            if (moving.length) {
                void parent.offsetHeight;
                requestAnimationFrame(() => {
                    moving.forEach((row) => {
                        row.style.transition = 'transform 700ms cubic-bezier(0.2, 0.8, 0.2, 1)';
                        row.style.transform = '';
                    });
                    setTimeout(() => moving.forEach((row) => { row.style.transition = ''; }), 800);
                });
            }
        }

        const panel = $('#rym-raw-sorter-panel');
        if (panel && !restoring) replayAnimation(panel, 'rym-raw-pulse');
        refreshCopyLabel();
        refreshFilterPreview();

        // RYM's own order is a weighted score, so say what this one is.
        const total = mapped.length;
        const shown = ordered.length;
        const noun = chartNoun(total);
        const some = shown === total ? `all ${total} ${noun}` : `${shown} of ${total} ${noun}`;
        const parts = [
            mode === 'rym' ? `Back in RYM's order: ${some}`
            : mode === 'gainers' ? `Biggest gainers first: ${some}`
            : `Re-ranked ${some} by raw average`,
        ];
        const hiddenWhy = [
            fewVotes && `${fewVotes} with fewer than ${filter.min} vote${filter.min === 1 ? '' : 's'}`,
            manyVotes && `${manyVotes} with more than ${filter.max} vote${filter.max === 1 ? '' : 's'}`,
            unrated && `${unrated} unrated`,
        ].filter(Boolean).join(' and ');
        if (hiddenWhy) parts.push(`hiding ${hiddenWhy}`);
        if (mode !== 'rym') {
            const changes = [up && `${up} up`, down && `${down} down`].filter(Boolean).join(', ');
            parts.push(changes ? `${changes} vs RYM's order` : "same order as RYM's");
            if (added) parts.push(`${added} new`);
        }
        parts.push(timeNow());
        updateStatus(parts.join(' · '));
        return true;
    }

    // ---------- Loading more pages ----------

    // Only a 1–3 digit trailing segment counts as a page number. RYM chart
    // paths can end in a year (/charts/top/album/2023/), which must not be
    // read as "page 2023".
    const PAGE_SEGMENT = /\/(\d{1,3})\/?$/;

    function getCurrentPageNumber() {
        const m = location.pathname.match(PAGE_SEGMENT);
        return m ? parseInt(m[1], 10) : 1;
    }

    const chartBasePath = (pathname) => pathname.replace(/\/+$/, '').replace(/\/\d{1,3}$/, '');

    // The chart's path without a page number. RYM's own page links know it
    // even when the address bar doesn't (rateyourmusic.com/charts/ shows a
    // default chart), so prefer them. Read once, before Load more edits them.
    let chartBaseCache = null;
    function chartBase() {
        if (chartBaseCache) return chartBaseCache;
        for (const a of document.querySelectorAll('a.ui_pagination_number[href], a.ui_pagination_next[href]')) {
            try {
                const path = new URL(a.getAttribute('href'), location.href).pathname;
                if (PAGE_SEGMENT.test(path)) return (chartBaseCache = chartBasePath(path));
            } catch (e) { /* try the next link */ }
        }
        return (chartBaseCache = chartBasePath(location.pathname));
    }

    function getChartPageUrl(pageNum) {
        const url = new URL(location.href);
        url.pathname = `${chartBase()}/${pageNum}/`;
        url.hash = '';
        return url.toString();
    }

    function pageOfLink(a) {
        try {
            const url = new URL(a.getAttribute('href'), location.href);
            if (chartBasePath(url.pathname) !== chartBase()) return null;
            const m = url.pathname.match(PAGE_SEGMENT);
            return m ? parseInt(m[1], 10) : 1;
        } catch (e) {
            return null;
        }
    }

    // Chart pages not yet on screen, counting from the next one to load.
    function pagesLeft() {
        const total = totalPages();
        if (total === Infinity) return MAX_PAGES;
        const next = nextChartPage === null ? getCurrentPageNumber() + 1 : nextChartPage;
        return Math.max(0, total - next + 1);
    }

    // Keeps "Pages to add" between 1 and the pages actually left (and at
    // most MAX_PAGES), so the arrows stop where the chart does.
    function refreshPageLimit() {
        const input = $('#rym-pages-count');
        if (!input) return;
        const btn = $('#rym-unfurl-btn');
        const note = $('#rym-pages-left');
        const left = pagesLeft();
        const max = Math.min(MAX_PAGES, left);
        if (max < 1) {
            input.min = input.max = input.value = '0';
            input.disabled = btn.disabled = true;
            btn.title = 'Every page of this chart is already loaded.';
            note.textContent = 'all loaded';
            return;
        }
        input.disabled = btn.disabled = false;
        input.min = '1';
        input.max = String(max);
        input.value = String(Math.min(max, Math.max(1, parseInt(input.value, 10) || 1)));
        note.textContent = totalPages() === Infinity ? '' : `of ${left} left`;
    }

    function totalPages() {
        const n = parseInt($('.ui_pagination[data-num-pages]')?.dataset.numPages, 10);
        return n > 0 ? n : Infinity;
    }

    // After loading, point RYM's "Next" at the first page that isn't on
    // screen, and dim the links for pages that already are.
    function updatePagination() {
        if (nextChartPage === null) return; // nothing loaded yet: leave RYM's links alone
        const current = getCurrentPageNumber();
        const allLoaded = nextChartPage > totalPages();
        document.querySelectorAll('a.ui_pagination_next').forEach((a) => {
            a.removeAttribute('onclick');
            if (allLoaded) {
                // Nothing left: grey it out the way RYM does on the last page.
                a.removeAttribute('href');
                a.classList.add('disabled');
                a.setAttribute('aria-disabled', 'true');
                a.title = 'No more pages: the whole chart is loaded';
            } else {
                a.href = getChartPageUrl(nextChartPage);
                a.title = `Next page not yet shown (page ${nextChartPage})`;
            }
        });
        document.querySelectorAll('a.ui_pagination_number[href]').forEach((a) => {
            const p = pageOfLink(a);
            if (p && p > current && p < nextChartPage) {
                a.classList.add('rym-page-loaded');
                a.title = `Page ${p} is already loaded below`;
            }
        });
    }

    // Covers common lazy-load patterns; harmless if RYM doesn't use them.
    function fixLazyImages(root) {
        root.querySelectorAll('img[data-src], img[data-srcset]').forEach((img) => {
            if (img.dataset.src) img.src = img.dataset.src;
            if (img.dataset.srcset) img.srcset = img.dataset.srcset;
        });
    }

    async function loadMorePages(pagesToLoad) {
        const rows = rowsIn(document);
        if (rows.length === 0) {
            updateStatus('No chart entries found on this page.');
            return;
        }
        const current = getCurrentPageNumber();
        rememberRanks(rows, (current - 1) * pageSize());
        rows.forEach((row) => seenKeys.add(itemKey(itemOf(row))));
        if (nextChartPage === null) nextChartPage = current + 1;

        const firstPage = nextChartPage;
        const loadedRanks = [];
        let addedTotal = 0;

        for (let i = 0; i < pagesToLoad; i++) {
            if (stopRequested) break;
            const page = nextChartPage;
            if (page > totalPages()) {
                updateStatus(`That's the end of the chart (${totalPages()} pages).`);
                break;
            }

            const line = nextWaitLine();
            const step = pagesToLoad > 1 ? ` (${i + 1} of ${pagesToLoad})` : '';
            const wait = DELAY_MS + Math.round(Math.random() * DELAY_JITTER_MS);
            const secs = wait >= 1000 ? Math.round(wait / 1000) : wait / 1000;
            updateStatus(`Page ${page}${step} in ${secs} s · ${line.endsWith('…') ? line : `${line}…`}`);
            for (let waited = 0; waited < wait && !stopRequested; waited += 100) await sleep(Math.min(100, wait));
            if (stopRequested) break;

            // Stop cancels the request, and a page that hangs gives up after FETCH_TIMEOUT_MS.
            updateStatus(`Loading page ${page}${step}…`);
            loadAbort = new AbortController();
            let timedOut = false;
            const timer = setTimeout(() => { timedOut = true; loadAbort.abort(); }, FETCH_TIMEOUT_MS);
            let response, html;
            try {
                response = await fetch(getChartPageUrl(page), { credentials: 'include', signal: loadAbort.signal });
                if (response.ok) html = await response.text();
            } catch (err) {
                updateStatus(stopRequested ? `Stopped before page ${page} came in.`
                    : timedOut ? `Page ${page} took longer than ${FETCH_TIMEOUT_MS / 1000} s, so loading stopped. Try again in a moment.`
                    : `Couldn't reach page ${page}: ${err.message}`);
                break;
            } finally {
                clearTimeout(timer);
                loadAbort = null;
            }
            if (!response.ok) {
                if (response.status === 429) {
                    // Honour RYM's Retry-After (seconds or a date), or wait a minute.
                    const ra = response.headers?.get?.('Retry-After');
                    const secs = ra == null ? NaN : (/^\d+$/.test(ra.trim()) ? +ra : (Date.parse(ra) - Date.now()) / 1000);
                    const wait = Math.max(1, Math.ceil(Number.isFinite(secs) ? secs : DEFAULT_COOLDOWN_S));
                    cooldownUntil = Date.now() + wait * 1000;
                    updateStatus(`Stopped: RYM asked for a break (HTTP 429). Load more will work again in ${wait} s.`);
                } else {
                    const hint = response.status === 403 ? ' RYM may want a fresh security check: reload the page and try again.' : '';
                    updateStatus(`Stopped: page ${page} returned HTTP ${response.status}.${hint}`);
                }
                break;
            }

            const doc = new DOMParser().parseFromString(html, 'text/html');
            const newRows = rowsIn(doc);
            if (newRows.length === 0) {
                updateStatus(`No chart entries on page ${page} (end of chart, or a security check page).`);
                break;
            }

            // New rows go after the last row, in RYM's order.
            let anchor = rowsIn(document).pop();
            let added = 0;
            newRows.forEach((row, idx) => {
                const key = itemKey(itemOf(row));
                if (seenKeys.has(key)) return;
                seenKeys.add(key);
                const node = defuse(document.importNode(row, true));
                node.dataset.rymRank = originalRank(row, (page - 1) * pageSize() + idx + 1);
                loadedRanks.push(+node.dataset.rymRank);
                node.dataset.rymLoaded = '1';
                keepExactVotes(node);
                showExactCounts(node);
                fixLazyImages(node);
                rowHtml.set(node, cleanRowHtml(node)); // saved as-is later, so big lists save quickly
                node.classList.add('rym-fresh');
                anchor.after(node);
                anchor = node;
                added++;
            });

            addedTotal += added;
            nextChartPage++;
            refreshPageLimit();
            updatePagination();
            refreshCopyLabel();
            refreshFilterPreview();
            saveStateSoon(); // after every page, so leaving mid-batch keeps what's on screen
            if (added === 0) {
                // Nothing new: past the real end of the chart, or RYM's ranking shifted.
                updateStatus(`Page ${page} had nothing new, so loading stopped (end of the chart, or RYM's ranking shifted).`);
                break;
            }
            const pages = nextChartPage - 1 === firstPage ? `page ${firstPage}` : `pages ${firstPage}–${nextChartPage - 1}`;
            const ranks = loadedRanks.length ? ` (RYM #${Math.min(...loadedRanks)}–${Math.max(...loadedRanks)})` : '';
            updateStatus(`Added ${addedTotal} ${chartNoun(addedTotal)} from ${pages}${ranks} · Sort to re-rank`);
        }
    }

    // ---------- Controller ----------

    async function startLoadMore() {
        if (isLoading) return;
        const cooling = Math.ceil((cooldownUntil - Date.now()) / 1000);
        if (cooling > 0) {
            updateStatus(`RYM asked for a break. Load more will work again in ${cooling} s.`);
            return;
        }
        refreshPageLimit();
        if (pagesLeft() < 1) return;
        const pagesToLoad = Math.min(MAX_PAGES, pagesLeft(), parseInt($('#rym-pages-count').value, 10) || 1);

        isLoading = true;
        stopRequested = false;
        const loadBtn = $('#rym-unfurl-btn');
        const stopBtn = $('#rym-stop-btn');
        loadBtn.style.display = 'none';
        stopBtn.style.display = '';

        try {
            await loadMorePages(pagesToLoad);
        } catch (err) {
            console.error('[RYM Raw Sorter]', err);
            updateStatus(`Something went wrong: ${err.message}`);
        } finally {
            isLoading = false;
            loadBtn.style.display = '';
            stopBtn.style.display = 'none';
            refreshPageLimit();
            saveStateSoon();
            // Now that pages have been loaded, a bigger page size is worth mentioning.
            const panel = $('#rym-raw-sorter-panel');
            if (panel) showPerPageTip(panel);
        }
    }

    // ---------- Keeping the loaded list ----------

    // Rows added by Load more, and how the list looked (order, ranks,
    // hidden rows, rows not yet sorted), are saved for this chart in the
    // tab's sessionStorage after every page and every sort, and when the tab
    // leaves the page. Going Back to the chart restores them as they were;
    // a fresh visit or a reload offers to. Rows are gzipped where the
    // browser can, so a few hundred fit comfortably.
    const STATE_PREFIX = 'rym-raw-sorter-state:';
    const STATE_VERSION = 2;
    const STATE_MAX_AGE_MS = 12 * 60 * 60 * 1000;
    const STATE_KEEP = 3; // charts per tab
    let sortedOnce = false;
    let saveTimer = null;
    let saveSeq = 0;       // only the latest save may write
    let savesInFlight = 0; // saves still compressing
    const rowHtml = new WeakMap(); // loaded row -> its saved HTML, made once

    const stateKey = () => `${STATE_PREFIX}${chartBasePath(location.pathname)}/@${getCurrentPageNumber()}`;

    async function pack(text) {
        if (typeof CompressionStream !== 'function') return `raw:${text}`;
        const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return `gz:${btoa(bin)}`;
    }

    async function unpack(data) {
        if (data.startsWith('raw:')) return data.slice(4);
        const bytes = Uint8Array.from(atob(data.slice(3)), (c) => c.charCodeAt(0));
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        return new Response(stream).text();
    }

    // A loaded row as RYM sent it, minus what this script (or the film helper) added.
    function cleanRowHtml(row) {
        const copy = row.cloneNode(true);
        copy.querySelectorAll('.rym-move, .rym-orig-rank, .rym-imdb').forEach((el) => el.remove());
        [copy, ...copy.querySelectorAll('[data-rym-imdb], .rym-fresh, .rym-raw-flash')].forEach((el) => {
            el.removeAttribute('data-rym-imdb');
            el.classList.remove('rym-fresh', 'rym-raw-flash');
        });
        copy.style.removeProperty('display');
        copy.style.removeProperty('transform');
        copy.style.removeProperty('transition');
        return copy.outerHTML;
    }

    function savedStateKeys() {
        const keys = [];
        try {
            for (let i = 0; i < sessionStorage.length; i++) {
                const k = sessionStorage.key(i);
                if (k && k.startsWith(STATE_PREFIX)) keys.push(k);
            }
        } catch (e) { /* storage blocked */ }
        return keys;
    }

    const savedAtOf = (k) => { try { return JSON.parse(sessionStorage.getItem(k)).savedAt || 0; } catch (e) { return 0; } };

    // Saves this chart's list. If storage is full, older charts' lists are
    // moved out one at a time to make room; if it still doesn't fit, they're
    // put back and this chart's old list is dropped, so it can't be offered
    // later as if it were current. Returns whether it saved.
    function writeState(key, json) {
        const trySet = () => { try { sessionStorage.setItem(key, json); return true; } catch (e) { return false; } };
        let ok = trySet();
        if (!ok) {
            try { sessionStorage.removeItem(key); } catch (e) { /* nothing to drop */ }
            ok = trySet();
        }
        const evicted = [];
        if (!ok) {
            const others = savedStateKeys().filter((k) => k !== key).sort((a, b) => savedAtOf(a) - savedAtOf(b));
            for (const k of others) {
                try {
                    evicted.push([k, sessionStorage.getItem(k)]);
                    sessionStorage.removeItem(k);
                } catch (e) { /* skip it */ }
                if ((ok = trySet())) break;
            }
        }
        if (!ok) {
            evicted.forEach(([k, v]) => { try { sessionStorage.setItem(k, v); } catch (e) { /* lost for good */ } });
            console.warn('[RYM Raw Sorter] Too much to keep for this chart, so going Back won\'t restore it.');
            return false;
        }
        // Keep only the most recent few charts.
        savedStateKeys().filter((k) => k !== key)
            .map((k) => [k, savedAtOf(k)])
            .sort((a, b) => b[1] - a[1])
            .slice(STATE_KEEP - 1)
            .forEach(([k]) => sessionStorage.removeItem(k));
        return true;
    }

    // With sync, nothing is awaited (so it can run while the page is being
    // left), the rows are stored uncompressed, and nothing else is removed.
    async function saveState({ sync = false } = {}) {
        const rows = rowsIn(document);
        const loaded = rows.filter((row) => row.dataset.rymLoaded);
        if (!loaded.length && !sortedOnce) return;
        const html = loaded.map((row) => rowHtml.get(row) || cleanRowHtml(row)).join('\n');
        const state = {
            v: STATE_VERSION,
            savedAt: Date.now(),
            count: rows.length,
            nextChartPage,
            sorted: sortedOnce,
            minVotes: $('#rym-min-votes').value,
            maxVotes: $('#rym-max-votes').value,
            mode: sortMode(),
            // How the list looked: order, new rank (0 = RYM's own), hidden, not yet sorted.
            view: rows.map((row) => [
                itemKey(itemOf(row)),
                +(row.dataset.rymNewRank || 0),
                isShown(row) ? 0 : 1,
                row.classList.contains('rym-fresh') ? 1 : 0,
            ]),
        };
        if (sync) {
            // Leaving the page: one plain attempt. If it doesn't fit, the
            // last save stays as it was; an older list beats none.
            try {
                sessionStorage.setItem(stateKey(), JSON.stringify({ ...state, rows: `raw:${html}` }));
                saveSeq++; // any save still compressing is now out of date
            } catch (e) { /* keep the last save */ }
            return;
        }
        const seq = ++saveSeq;
        savesInFlight++;
        try {
            state.rows = await pack(html);
        } finally {
            savesInFlight--;
        }
        if (seq !== saveSeq) return; // a newer save has started since
        if (!writeState(stateKey(), JSON.stringify(state))) {
            updateStatus('This list is too big to keep for when you come Back, so it won\'t be restored.');
        }
    }

    function saveStateSoon() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            saveTimer = null;
            saveState().catch((e) => console.warn('[RYM Raw Sorter] Couldn\'t save the loaded list.', e));
        }, 300);
    }

    // Leaving the page with a save still waiting or still compressing: do it
    // now, synchronously, since the page may not live long enough to finish.
    window.addEventListener('pagehide', () => {
        if (saveTimer === null && savesInFlight === 0) return;
        clearTimeout(saveTimer);
        saveTimer = null;
        saveState({ sync: true }).catch(() => { /* nothing more to do */ });
    });

    function readState() {
        try {
            const state = JSON.parse(sessionStorage.getItem(stateKey()));
            if (!state || state.v !== STATE_VERSION || Date.now() - state.savedAt > STATE_MAX_AGE_MS) return null;
            return state;
        } catch (e) {
            return null;
        }
    }

    function discardState() {
        try { sessionStorage.removeItem(stateKey()); } catch (e) { /* nothing saved */ }
    }

    // Puts the list back exactly as it was left: no re-sort, so rows that
    // were loaded after the last sort stay unsorted and nothing new is hidden.
    async function restoreState(state) {
        const tpl = document.createElement('template');
        tpl.innerHTML = await unpack(state.rows);
        defuse(tpl.content);

        const current = rowsIn(document);
        if (!current.length) return;
        rememberRanks(current, (getCurrentPageNumber() - 1) * pageSize());
        current.forEach((row) => seenKeys.add(itemKey(itemOf(row))));

        let anchor = current[current.length - 1];
        rowsIn(tpl.content).forEach((row) => {
            const key = itemKey(itemOf(row));
            if (seenKeys.has(key)) return;
            seenKeys.add(key);
            const node = document.importNode(row, true);
            rowHtml.set(node, row.outerHTML);
            anchor.after(node);
            anchor = node;
        });

        // Order, ranks, hidden rows and unsorted rows, as saved.
        const byKey = new Map(rowsIn(document).map((row) => [itemKey(itemOf(row)), row]));
        const first = rowsIn(document)[0];
        const parent = first.parentNode;
        const marker = document.createComment('rym-raw-sorter');
        parent.insertBefore(marker, first);
        const frag = document.createDocumentFragment();
        let fresh = 0;
        for (const [key, rank, hidden, isFresh] of state.view || []) {
            const row = byKey.get(key);
            if (!row) continue;
            byKey.delete(key);
            row.style.display = hidden ? 'none' : '';
            if (rank) setRank(row, rank);
            row.classList.toggle('rym-fresh', !!isFresh);
            if (isFresh) fresh++;
            frag.appendChild(row);
        }
        parent.insertBefore(frag, marker);
        marker.remove();
        // Rows the saved view doesn't know are new on RYM's page since the
        // save. They stay at the end, unsorted, like freshly loaded rows.
        const changed = state.view?.length ? [...byKey.values()] : [];
        changed.forEach((row) => {
            row.style.display = '';
            row.classList.add('rym-fresh');
        });

        if (state.nextChartPage) nextChartPage = state.nextChartPage;
        refreshPageLimit();
        updatePagination();
        const mode = SORT_MODES.includes(state.mode) ? state.mode : 'raw';
        if (state.sorted) {
            $('#rym-min-votes').value = state.minVotes;
            $('#rym-max-votes').value = state.maxVotes || '';
            $('#rym-sort-mode').value = mode;
            sortedOnce = true;
            // ▲/▼ against RYM's order are worked out again from the ranks.
            if (mode !== 'rym') {
                badgeAgainstRym(rowsIn(document).filter((row) => isShown(row) && !row.classList.contains('rym-fresh') && +row.dataset.rymNewRank > 0));
            }
        }
        refreshCopyLabel();
        refreshFilterPreview();

        const total = rowsIn(document).length;
        const firstPage = getCurrentPageNumber();
        const last = (nextChartPage || firstPage + 1) - 1;
        const pages = last > firstPage ? `pages ${firstPage}–${last}` : `page ${firstPage}`;
        const how = !state.sorted ? ''
            : mode === 'rym' ? ", in RYM's order"
            : fresh ? `, re-ranked except the ${fresh} added last`
            : mode === 'gainers' ? ', biggest gainers first'
            : ', re-ranked by raw average';
        const note = changed.length
            ? ` · RYM's page ${firstPage} changed since: ${changed.length} new ${chartNoun(changed.length)} at the end` : '';
        updateStatus(`Restored ${total} ${chartNoun(total)} from ${pages}${how}${note} · saved ${ago(state.savedAt)}`);
    }

    // Coming Back to the chart restores straight away. Otherwise (a new visit
    // or a reload) the panel offers it, so a deliberate reload still starts fresh.
    function offerRestore(panel) {
        const state = readState();
        if (!state) return;
        const restore = () => restoreState(state).catch((e) => {
            console.warn('[RYM Raw Sorter] Couldn\'t restore the loaded list.', e);
            updateStatus('Couldn\'t restore the earlier list.');
        });
        let navType = null;
        try { navType = performance.getEntriesByType?.('navigation')?.[0]?.type || null; } catch (e) { /* unknown */ }
        if (navType === 'back_forward') {
            restore();
            return;
        }

        const row = document.createElement('div');
        row.id = 'rym-sorter-restore';
        row.className = 'rym-sorter-row rym-sorter-tip';
        row.append(`↺ You had ${state.count} ${chartNoun(state.count)} loaded here ${ago(state.savedAt)}${state.sorted ? ', re-ranked' : ''}.`);
        const a = document.createElement('a');
        a.textContent = 'Restore them';
        a.addEventListener('click', () => { row.remove(); restore(); });
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'rym-sorter-tip-close';
        close.textContent = '×';
        close.title = 'Forget the earlier list';
        close.addEventListener('click', () => { discardState(); row.remove(); });
        row.append(' ', a, close);
        panel.insertBefore(row, $('#rym-sorter-status'));
    }

    // ---------- Start ----------

    // Copy exact vote counts as the page is parsed, before RYM's scripts
    // remove them, then once more when parsing is done.
    if (document.readyState === 'loading') {
        const keeper = new MutationObserver((records) => {
            for (const r of records) {
                r.addedNodes.forEach((n) => {
                    if (n.nodeType !== 1) return;
                    if (n.dataset.tiptip && n.closest(RATINGS)) keepExactVotes(n.parentNode);
                    else if (n.firstElementChild) keepExactVotes(n);
                });
            }
        });
        keeper.observe(document, { childList: true, subtree: true });
        document.addEventListener('DOMContentLoaded', () => {
            keeper.disconnect();
            keepExactVotes(document);
            showExactCounts(document);
            init();
        }, { once: true });
    } else {
        keepExactVotes(document);
        showExactCounts(document);
        init();
    }
})();
