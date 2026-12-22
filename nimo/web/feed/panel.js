/* global toastr */
// The character panel (right side): a Bio view for characters added from the feed, a Publish button for one's own.
import { api, ctx, esc, el, button, fail, PLAY } from './common.js';
import { canPublish, isImported, markOf, publishedId, updateInLibrary } from './library.js';
import { renderBio } from './social.js';
import { manage, publish } from './publish.js';

// Everything that shows or exports a definition. The rest (favourite, tags, personas, chat lore, delete) stays.
const HIDDEN = ['#name_div', '#advanced_div', '#world_button', '#export_button', '#dupe_button', '#spoiler_free_desc', '#creators_note_desc_hidden', '#descriptionWrapper', '#firstMessageWrapper', 'label[for="char-management-dropdown"]'];
let locked = false, shown = null;
let versions = {};

export async function loadVersions() {
    const ids = ctx().characters.filter(isImported).map((c) => markOf(c).id);
    if (ids.length) versions = (await api('POST', '/versions', { ids })).versions;
}

function setLocked(on) {
    if (locked === on) return;
    locked = on;
    for (const s of HIDDEN) document.querySelector('#form_create ' + s)?.classList.toggle('displayNone', on);
    document.getElementById('form_create').style.height = on ? 'auto' : ''; // it fills the panel otherwise
    if (on && document.getElementById('character_popup')?.classList.contains('open')) document.getElementById('character_cross')?.click();
    if (!on) { document.getElementById('nimo_feed_bio')?.remove(); shown = null; }
}

function showBio(ch, onEvent) {
    let box = document.getElementById('nimo_feed_bio');
    const m = markOf(ch);
    if (box && shown === ch.avatar + m.version) return; // autosave re-opens the editor: don't lose a half-written comment
    shown = ch.avatar + m.version;
    box?.remove();
    // Outside the form, so nothing here is saved with the character or submits it.
    box = el(`<div id="nimo_feed_bio" class="flex-container flexFlowColumn">
        <h4 class="standoutHeader margin0">Bio</h4>
        ${versions[m.id] > m.version ? `<div class="flex-container">${button('update', 'fa-rotate', `Update to version ${versions[m.id]}`, 'Get the creator\'s newest version. Your chats stay')}</div>` : ''}
        <div data-bio></div></div>`);
    document.getElementById('form_create').after(box);
    box.addEventListener('click', async (e) => {
        if (e.target.closest('[data-a]')?.dataset.a !== 'update') return;
        try {
            await updateInLibrary(ch.avatar, await api('GET', `/characters/${m.id}`));
            toastr.success('Updated to the newest version.', esc(ch.name));
            const chid = ctx().characters.findIndex((x) => x.avatar === ch.avatar);
            await ctx().selectCharacterById(chid);
        } catch (err) { fail(err); }
    });
    renderBio(box.querySelector('[data-bio]'), m.id, { fallback: m, onEvent }).catch(fail);
}

function refreshButton(ch) {
    let b = document.getElementById('nimo_feed_publish');
    if (PLAY) return;
    if (!b) {
        b = el('<div id="nimo_feed_publish" class="menu_button fa-solid fa-bullhorn" tabindex="0"></div>');
        document.getElementById('export_button')?.before(b);
        b.addEventListener('click', () => {
            const c = ctx(), current = c.characters[c.characterId], id = publishedId(current);
            (id ? manage(id).catch((e) => { if (e.status !== 404) throw e; return publish(c.characterId); }) : publish(c.characterId)).catch(fail);
        });
    }
    b.classList.toggle('displayNone', !canPublish(ch));
    b.title = publishedId(ch) ? 'On the feed: manage it' : 'Publish to the feed';
    b.classList.toggle('fav_on', !!publishedId(ch));
}

export function initPanel({ onEvent }) {
    const { eventSource, eventTypes } = ctx();
    eventSource.on(eventTypes.CHARACTER_EDITOR_OPENED, (chid) => {
        const ch = ctx().characters[chid];
        setLocked(isImported(ch));
        refreshButton(ch);
        if (locked) showBio(ch, onEvent);
    });
    // The same form creates new characters: give it back.
    new MutationObserver(() => {
        if (document.getElementById('form_create').getAttribute('actiontype') === 'editcharacter') return;
        setLocked(false);
        document.getElementById('nimo_feed_publish')?.classList.add('displayNone');
    }).observe(document.getElementById('form_create'), { attributes: true, attributeFilter: ['actiontype'] });
    // A renamed character gets a new file name: keep the link to its feed page.
    eventSource.on(eventTypes.CHARACTER_RENAMED, async (before, after) => {
        const c = ctx(), chid = c.characters.findIndex((x) => x.avatar === after), m = markOf(c.characters[chid]);
        if (m?.mine && m.avatar === before) await c.writeExtensionField(chid, 'nimo_feed', { ...m, avatar: after });
    });
}
