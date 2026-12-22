/* global $, toastr */
// NimoTavern Feed: a tab in SillyTavern's top bar to scroll through characters people published, one at a time.
// Built from SillyTavern's own drawer, buttons, tags, lists and popups. It ships no stylesheet.
import { doNavbarIconClick } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { GENRES } from '../../shared/feed-format.js';
import { api, ctx, esc, el, short, button, fail, popup } from './common.js';
import { rank, learn, markSeen, dwellSignal, newTaste, validTaste, favourites } from './rank.js';
import { addToLibrary, addFeedLore, findImported, isImported, libraryIds, markOf } from './library.js';
import { account, loadMe, editProfile, renderBio, report, byline, factsHtml, profileHtml, activityHtml, followButton } from './social.js';
import { manage } from './publish.js';
import { initPanel, loadVersions } from './panel.js';

const TABS = { foryou: 'For You', following: 'Following', trending: 'Trending', new: 'New' };
let settings = { mature: false, taste: newTaste() }; // the saved ones are picked up in init()

let root = null, reel = null, page = null;
let tab = 'foryou', genre = '', search = '';
let queue = [], offset = 0, more = false, loading = null, epoch = 0;
const items = new Map(); // id -> character shown or queued
const order = [];        // ids in the reel, top to bottom

// ---------------------------------------------------------------------------------------- taste
let dirty = false;
/** Settings are encrypted and uploaded as one file, so reactions are saved in bulk, not one by one. */
function saveTaste() { if (dirty) { dirty = false; ctx().saveSettingsDebounced(); } }
setInterval(saveTaste, 60_000);
window.addEventListener('pagehide', saveTaste);
function react(item, signal) { if (item && !item.mine) { learn(settings.taste, item, signal); dirty = true; } }

let views = [];
async function sendViews() {
    if (!views.length) return;
    const batch = views; views = [];
    await api('POST', '/views', { items: batch }).catch(() => { });
}
setInterval(sendViews, 20_000);

let active = null, since = 0;
function setActive(id) {
    if (id === active) return;
    const item = items.get(active);
    if (item) {
        const ms = performance.now() - since, signal = dwellSignal(ms);
        if (ms >= 300) {
            markSeen(settings.taste, item.id); dirty = true;
            views.push({ id: item.id, skip: signal === 'skip' });
            if (views.length >= 20) sendViews();
        }
        if (signal && !item.reacted) react(item, signal);
    }
    active = id; since = performance.now();
    if (id !== null && order.indexOf(id) >= order.length - 2) fill();
}
document.addEventListener('visibilitychange', () => { if (document.hidden) { const a = active; setActive(null); active = null; if (a !== null) document.addEventListener('visibilitychange', () => { if (!document.hidden && isOpen()) setActive(a); }, { once: true }); saveTaste(); sendViews(); } });

// ---------------------------------------------------------------------------------------- the reel
const isOpen = () => root?.querySelector('.drawer-content').classList.contains('openDrawer');
const query = () => new URLSearchParams({ tab, ...(genre && { genre }), ...(search && { q: search }), ...(settings.mature && { mature: '1' }), offset: String(offset) });

async function fetchMore() {
    const d = await api('GET', '/pool?' + query());
    more = d.more; offset += d.items.length;
    return d.items;
}
/** Adds the next characters below. For You is re-ordered every time, so it adapts while you scroll. */
function fill() {
    loading ??= (async () => {
        const mine = epoch;
        const forYou = tab === 'foryou' && !search;
        await null; // `loading` must be set before the finally below clears it, even when nothing is fetched
        try {
            if (!queue.length && (more || !offset || forYou)) {
                const got = await fetchMore();
                if (mine !== epoch) return;
                const recent = new Set(order.slice(-30));
                queue = got.filter((c) => (forYou ? !recent.has(c.id) || got.length <= 30 && !order.slice(-Math.floor(got.length / 2)).includes(c.id) : !items.has(c.id)));
            }
            if (forYou) queue = rank(queue, settings.taste, { recent: order.slice(-6).map((id) => items.get(id)), library: libraryIds() });
            const next = queue.splice(0, 3);
            reel.querySelector('[data-end]')?.remove();
            for (const c of next) {
                items.set(c.id, c); order.push(c.id);
                const s = slide(c);
                reel.append(s); observer.observe(s);
            }
            if (!next.length) reel.append(el(`<div data-end class="flex-container flexFlowColumn alignitemscenter justifyCenter wide100p" style="min-height:${order.length ? '40%' : '100%'};scroll-snap-align:end"><p class="textAlignCenter">${endText()}</p></div>`));
            // The DOM only keeps what's near: far slides above are removed once out of reach.
            if (order.length > 60) {
                const gone = order.splice(0, 20), keep = reel.children[20];
                const top = keep.offsetTop - reel.scrollTop;
                for (const id of gone) { reel.firstElementChild.remove(); if (!order.includes(id)) items.delete(id); }
                reel.scrollTop = keep.offsetTop - top;
            }
        } catch (e) { if (mine === epoch) reel.replaceChildren(el(`<p class="textAlignCenter">${esc(e.message)}</p>`)); } finally { loading = null; }
    })();
    return loading;
}
function endText() {
    if (order.length) return 'That\'s everything for now.';
    if (search) return 'Nothing found.';
    if (tab === 'following') return 'Follow creators and their characters show up here.';
    return genre ? 'Nothing in this genre yet.' : 'The feed is empty. Be the first: open one of your characters and press <i class="fa-solid fa-bullhorn"></i>.';
}
async function restart() {
    epoch++;
    setActive(null);
    if (loading) await loading;
    queue = []; offset = 0; more = false; items.clear(); order.length = 0;
    reel.replaceChildren(); reel.scrollTop = 0;
    showReel();
    await fill();
}

const observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
        const id = Number(e.target.dataset.id);
        if (e.isIntersecting) setActive(id);
        else if (id === active) setActive(null);
    }
}, { threshold: 0.6 });

const action = (a, icon, title, count = null, on = false) => `<div class="flex-container flexFlowColumn flexNoGap alignitemscenter"><div class="menu_button fa-solid ${icon} fa-fw margin0 ${on ? 'fav_on' : ''}" data-a="${a}" title="${esc(title)}" tabindex="0"></div>${count === null ? '' : `<small data-count="${a}">${short(count)}</small>`}</div>`;
const inLibrary = (id) => findImported(id) >= 0;
const playButton = (c) => (c.mine ? button('manage', 'fa-pen-to-square', 'Manage') : button('play', inLibrary(c.id) ? 'fa-comments' : 'fa-play', inLibrary(c.id) ? 'Open chat' : 'Play', inLibrary(c.id) ? 'It\'s in your library' : 'Add to your library and start chatting'));

function slide(c) {
    const s = el(`<div class="flex-container flexFlowColumn flexNoWrap wide100p padding5" data-id="${c.id}" style="height:100%;flex-shrink:0;box-sizing:border-box;scroll-snap-align:start;scroll-snap-stop:always">
        <div class="flex-container flexNoWrap flex1 justifyCenter wide100p" style="min-height:0">
            <img src="${esc(c.image)}" alt="${esc(c.name)}" data-a="bio" class="interactable" style="min-width:0;max-height:100%;max-width:calc(100% - 50px);object-fit:contain;margin:0 auto">
            <div class="flex-container flexFlowColumn flexNoWrap gap10px justifyContentFlexEnd">
                ${action('like', 'fa-heart', 'Like', c.stats.likes, c.liked)}
                ${action('comments', 'fa-comment', 'Bio and comments', c.stats.comments)}
                ${c.mine ? '' : action('dislike', 'fa-thumbs-down', 'Not for me: show me less like this')}
                ${c.mine ? '' : action('report', 'fa-flag', 'Report')}
            </div>
        </div>
        <div class="flex-container alignitemscenter">
            <h3 class="margin0">${esc(c.name)}</h3><span class="expander"></span>${playButton(c)}
        </div>
        <div>${esc(c.tagline)}</div>
        <div class="flex-container alignitemscenter"><span>${byline(c.creator)}</span>${c.mine || c.following ? '' : '<div class="right_menu_button fa-solid fa-user-plus" data-a="follow" title="Follow" tabindex="0"></div>'}</div>
        <div class="tags">${factsHtml(c)}${c.tags.slice(0, 5).map((t) => `<span class="tag" data-tag="${esc(t)}"><span class="tag_name">${esc(t)}</span></span>`).join('')}</div>
    </div>`);
    return s;
}
/** Refreshes every place a character is shown after a change. */
function redraw(c) {
    for (const s of reel.querySelectorAll(`[data-id="${c.id}"]`)) {
        const heart = s.querySelector('[data-a=like]');
        heart.classList.toggle('fav_on', c.liked);
        s.querySelector('[data-count=like]').textContent = short(c.stats.likes);
        s.querySelector('[data-count=comments]').textContent = short(c.stats.comments);
        const play = s.querySelector('[data-a=play]'); if (play) play.outerHTML = playButton(c);
        if (c.following) s.querySelector('[data-a=follow]')?.remove();
    }
}

// ---------------------------------------------------------------------------------------- actions
async function onReelClick(e) {
    const s = e.target.closest('[data-id]'), a = e.target.closest('[data-a]')?.dataset.a;
    const c = items.get(Number(s?.dataset.id));
    if (!c) return;
    const t = e.target.closest('[data-tag]');
    if (t) { setSearch(t.dataset.tag); return; }
    try { await act(c, a); } catch (err) { fail(err); }
}
async function act(c, a) {
    if (a === 'like') {
        const on = !c.liked;
        const r = await api('POST', `/characters/${c.id}/like`, { on });
        c.liked = r.liked; c.stats.likes = r.likes;
        react(c, on ? 'like' : 'unlike'); redraw(c);
    } else if (a === 'bio' || a === 'comments') { react(c, a); await openBio(c); } else if (a === 'play') await play(c);
    else if (a === 'manage') await manage(c.id);
    else if (a === 'report') await report(c);
    else if (a === 'dislike') {
        react(c, 'dislike'); c.reacted = true;
        queue = queue.filter((x) => x.id !== c.id);
        toastr.info('You\'ll see less like this.', 'Feed', { timeOut: 2000 });
        reel.querySelector(`[data-id="${c.id}"]`)?.nextElementSibling?.scrollIntoView({ behavior: 'smooth' });
    } else if (a === 'follow') await follow(c.creator.handle, true, c);
}
async function follow(handle, on, c = null) {
    const r = await api('POST', `/profile/${encodeURIComponent(handle)}/follow`, { on });
    if (c && on) react(c, 'follow');
    for (const x of items.values()) if (x.creator.handle === handle) { x.following = r.following; redraw(x); }
    return r;
}
let playing = false;
async function play(c) {
    if (playing) return;
    playing = true;
    try {
        let chid = findImported(c.id);
        if (chid < 0) {
            const busy = toastr.info('Adding it to your library…', esc(c.name), { timeOut: 0 });
            let avatar;
            try { avatar = await addToLibrary(c); } finally { toastr.clear(busy); }
            react(c, 'play'); saveTaste(); redraw(c);
            chid = ctx().characters.findIndex((x) => x.avatar === avatar);
        }
        if (isOpen()) toggle();
        await ctx().selectCharacterById(chid);
    } finally { playing = false; }
}
async function openBio(c) {
    await popup(`<h3>${esc(c.name)}</h3><div class="flex-container">${playButton(c)}</div><div data-bio></div>`, {
        wide: true, large: true,
        onOpen: (p) => {
            renderBio(p.dlg.querySelector('[data-bio]'), c.id, { onEvent: onSocial }).catch(fail);
            p.dlg.addEventListener('click', (e) => {
                const a = e.target.closest('[data-a]')?.dataset.a;
                if (a === 'play' || a === 'manage') { p.completeCancelled(); act(c, a).catch(fail); }
            });
        },
    });
}
function onSocial(kind, c) {
    const shown = items.get(c.id);
    if (kind === 'comment') react(shown || c, 'comment');
    if (shown) { shown.stats.comments = Math.max(0, shown.stats.comments + (kind === 'comment' ? 1 : -1)); redraw(shown); }
}

// ---------------------------------------------------------------------------------------- pages inside the drawer
function showReel() { page.classList.add('displayNone'); reel.classList.remove('displayNone'); markTabs(); }
function showPage(html) {
    setActive(null);
    page.innerHTML = `<div class="flex-container">${button('back', 'fa-left-long', 'Back to the feed')}</div>${html}`;
    reel.classList.add('displayNone'); page.classList.remove('displayNone'); page.scrollTop = 0;
    markTabs();
}
function markTabs() {
    const onReel = page.classList.contains('displayNone');
    for (const b of root.querySelectorAll('[data-tab]')) b.classList.toggle('active', onReel && b.dataset.tab === tab);
}
async function openProfile(handle, { reveal = true } = {}) {
    if (reveal && !isOpen()) toggle();
    try {
        const d = await api('GET', `/profile/${encodeURIComponent(handle)}${settings.mature ? '?mature=1' : ''}`);
        showPage(profileHtml(d.profile, d.characters));
        page.dataset.handle = d.profile.handle;
        for (const c of d.characters) if (!items.has(c.id)) items.set(c.id, c);
    } catch (e) { fail(e); }
}
async function openMine() {
    await loadMe();
    if (!account().profile && !await editProfile('Pick how people see you on the feed. You need this to publish and comment.')) return;
    await openProfile(account().profile.handle);
}
async function openGenres() {
    const { genres } = await api('GET', '/genres');
    const taste = favourites(settings.taste);
    showPage(`<h3 class="margin0">Most loved genres</h3>
        ${genres.map((g, i) => `<div class="avatar-container alignitemscenter" data-genre="${g.genre}" tabindex="0"><b>${i + 1}.</b><div class="flex1"><span class="ch_name">${esc(GENRES[g.genre] || g.genre)}</span></div><small><i class="fa-solid fa-heart"></i> ${short(g.likes)} · <i class="fa-solid fa-play"></i> ${short(g.plays)} · ${g.characters} characters</small></div>`).join('') || '<p>Nothing published yet.</p>'}
        <hr><h3 class="margin0">Your taste</h3>
        <p>${taste.length ? 'The feed thinks you like: ' + taste.map((x) => `<b>${esc(x.genre ? GENRES[x.key] : x.key)}</b>`).join(', ') + '.' : 'Nothing learned yet. The feed starts random and adapts to what you like, play, linger on and skip.'}</p>
        <small>This is worked out in your browser and saved in your encrypted settings. The server doesn't get it.</small>
        <div class="flex-container">${button('reset', 'fa-rotate-left', 'Start over', 'Forget what the feed learned about you')}</div>
        <label class="checkbox_label"><input type="checkbox" data-mature ${settings.mature ? 'checked' : ''}><span>Show mature characters (I'm 18 or older)</span></label>
        ${account()?.admin ? `<div class="flex-container">${button('reports', 'fa-flag', 'Reports')}</div>` : ''}`);
}
async function openReports() {
    const { items: list } = await api('GET', '/reports');
    showPage(`<h3 class="margin0">Reports</h3>${list.map((r) => `<div class="flex-container alignitemscenter marginTopBot5" data-report="${r.id}" data-character="${r.character.id}" ${r.comment ? `data-reported-comment="${r.comment.id}"` : ''}>
        <div class="flex1"><a href="#" data-open="${r.character.id}">${esc(r.character.name)}</a> <small>@${esc(r.character.creator)} · ${esc(r.character.status)}</small><div>${esc(r.reason)}</div>${r.comment ? `<blockquote>${esc(r.comment.text)}</blockquote>` : ''}</div>
        ${r.comment ? button('mod-comment', 'fa-trash-can', 'Delete the comment') : r.character.status === 'removed' ? button('mod-restore', 'fa-eye', 'Restore') : button('mod-remove', 'fa-ban', 'Remove')}${button('mod-close', 'fa-check', 'Close')}</div>`).join('') || '<p>No reports.</p>'}`);
}
async function onPageClick(e) {
    const t = e.target;
    const a = t.closest('[data-a]')?.dataset.a, open = t.closest('[data-open]')?.dataset.open, manageId = t.closest('[data-manage]')?.dataset.manage, g = t.closest('[data-genre]')?.dataset.genre;
    if (t.closest('a[href="#"]')) e.preventDefault();
    try {
        if (manageId) await manage(Number(manageId));
        else if (g) { genre = g; root.querySelector('[data-genres]').value = g; await restart(); } else if (open) await openBio(items.get(Number(open)) || await api('GET', `/characters/${open}`));
        else if (a === 'back') { showReel(); if (!order.length) await fill(); } else if (a === 'edit-profile') { if (await editProfile()) await openMine(); } else if (a === 'activity') { showPage(activityHtml((await api('GET', '/activity')).items)); badge(0); } else if (a === 'follow') {
            const b = t.closest('[data-a]'), r = await follow(page.dataset.handle, !b.querySelector('.fa-user-check'));
            b.outerHTML = followButton(r.following); page.querySelector('[data-followers]').textContent = short(r.followers);
        } else if (a === 'reset') {
            if (!await ctx().Popup.show.confirm('Forget your taste?', 'The feed goes back to random and learns again. Your likes and library stay.')) return;
            settings.taste = newTaste(); dirty = true; saveTaste(); await openGenres();
        } else if (a === 'reports') await openReports();
        else if (a?.startsWith('mod-')) {
            const row = t.closest('[data-report]');
            if (a === 'mod-close') await api('POST', `/reports/${row.dataset.report}/close`);
            else if (a === 'mod-comment') await api('POST', `/comments/${row.dataset.reportedComment}/delete`);
            else await api('POST', `/characters/${row.dataset.character}/moderate`, { remove: a === 'mod-remove' });
            await openReports();
        }
    } catch (err) { fail(err); }
}
function setSearch(text) { search = text.trim(); root.querySelector('[type=search]').value = search; restart(); }

// ---------------------------------------------------------------------------------------- the tab
const toggle = () => doNavbarIconClick.call(root.querySelector('.drawer-toggle'));
function badge(n) {
    const host = root.querySelector('.drawer-toggle');
    host.style.position = 'relative';
    host.querySelector('.nimo-badge')?.remove(); // same badge as the mailbox
    if (n) host.append(el(`<span class="nimo-badge">${n > 9 ? '9+' : n}</span>`));
}
function build() {
    root = el(`<div id="nimo-feed-button" class="drawer">
        <div class="drawer-toggle drawer-header"><div class="drawer-icon fa-solid fa-fire fa-fw closedIcon" title="Feed"></div></div>
        <div id="NimoFeed" class="drawer-content closedDrawer">
            <div class="flex-container flexFlowColumn flexNoWrap" style="height:calc(100dvh - var(--topBarBlockSize) - var(--bottomFormBlockSize) - 14px)">
                <div class="flex-container alignitemscenter">
                    ${Object.entries(TABS).map(([k, v]) => `<div class="menu_button menu_button_icon margin0" data-tab="${k}" tabindex="0"><span>${v}</span></div>`).join('')}
                    <span class="expander"></span>
                    <div class="menu_button fa-solid fa-ranking-star fa-fw margin0" data-top="genres" title="Most loved genres and your taste" tabindex="0"></div>
                    <div class="menu_button fa-solid fa-user fa-fw margin0" data-top="me" title="Your creator profile" tabindex="0"></div>
                </div>
                <div class="flex-container flexNoWrap alignitemscenter">
                    <input type="search" class="text_pole flex1 margin0" placeholder="Search..." maxlength="80">
                    <select class="text_pole flex1 margin0" data-genres title="Genre"><option value="">All genres</option>${Object.entries(GENRES).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select>
                </div>
                <div data-reel class="flex1 wide100p" style="min-height:0;overflow-y:auto;scroll-snap-type:y mandatory;overscroll-behavior:contain" tabindex="0"></div>
                <div data-page class="flex1 wide100p displayNone" style="min-height:0;overflow-y:auto"></div>
            </div>
        </div>
    </div>`);
    document.getElementById('rightNavHolder').before(root);
    reel = root.querySelector('[data-reel]'); page = root.querySelector('[data-page]');
    $(root).find('.drawer-toggle').off('click', doNavbarIconClick).on('click', doNavbarIconClick);
    root.addEventListener('click', (e) => {
        const t = e.target.closest('[data-tab]')?.dataset.tab, top = e.target.closest('[data-top]')?.dataset.top;
        if (t) { tab = t; restart(); }
        if (top) (top === 'me' ? openMine() : openGenres()).catch(fail);
    });
    // Creator names lead to their profile wherever they appear: the feed, a popup or the character panel.
    document.addEventListener('click', (e) => {
        const who = e.target instanceof Element ? e.target.closest('[data-profile]') : null;
        if (!who) return;
        e.preventDefault();
        who.closest('dialog')?.querySelector('.popup-button-ok')?.click();
        openProfile(who.dataset.profile);
    });
    reel.addEventListener('click', onReelClick);
    page.addEventListener('click', onPageClick);
    page.addEventListener('change', (e) => { if (e.target.matches('[data-mature]')) { settings.mature = e.target.checked; ctx().saveSettingsDebounced(); epoch++; queue = []; offset = 0; items.clear(); order.length = 0; reel.replaceChildren(); } });
    root.querySelector('[data-genres]').addEventListener('change', (e) => { genre = e.target.value; restart(); });
    let typing = null;
    root.querySelector('[type=search]').addEventListener('input', (e) => { clearTimeout(typing); typing = setTimeout(() => { if (e.target.value.trim() !== search) setSearch(e.target.value); }, 400); });
    // Load on first open; stop the clock when the drawer closes.
    new MutationObserver(() => {
        if (isOpen()) { if (!order.length && !loading) fill(); reel.focus({ preventScroll: true }); } else { setActive(null); saveTaste(); sendViews(); }
    }).observe(root.querySelector('.drawer-content'), { attributes: true, attributeFilter: ['class'] });
    markTabs();
}

function init() {
    settings = extension_settings.nimo_feed = { mature: false, ...extension_settings.nimo_feed };
    settings.taste = validTaste(settings.taste);
    build();
    initPanel({ onEvent: onSocial });
    const { eventSource, eventTypes } = ctx();
    eventSource.on(eventTypes.WORLDINFO_ENTRIES_LOADED, addFeedLore);
    // Coming back to a character you added is the best sign you like that kind of character.
    eventSource.on(eventTypes.MESSAGE_SENT, () => {
        const ch = ctx().characters[ctx().characterId], m = isImported(ch) ? markOf(ch) : null;
        if (m?.genre) react({ id: m.id, genre: m.genre, style: 'other', tags: m.tags || [], creator: { handle: m.creator } }, 'chat');
    });
    window.addEventListener('nimo-feed-changed', () => { restart().then(() => { if (page.dataset.handle && account()?.profile?.handle === page.dataset.handle) return openProfile(page.dataset.handle, { reveal: false }); }).catch(fail); });
    loadMe().then((m) => badge(m.news)).catch(() => { });
    setInterval(() => loadMe().then((m) => badge(m.news)).catch(() => { }), 300_000);
    loadVersions().catch(() => { });
}
const { eventSource, eventTypes } = ctx();
eventSource.on(eventTypes.APP_READY, init);
