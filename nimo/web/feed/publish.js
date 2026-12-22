/* global toastr */
// Publishing a character from the library, new versions, unpublishing.
import { GENRES, STYLES, LIMITS, MP_MODES, MP_TIMERS } from '../../shared/feed-format.js';
import { cardToPublish, encodeImage, findPublished, publishedId } from './library.js';
import { ensureProfile, renderBio } from './social.js';
import { api, ctx, esc, button, popup, fail } from './common.js';

const MODE_NAMES = { ordered: 'Ordered rounds', free: 'Free rounds', alternate: 'Strict alternation' };
const TIMER_NAMES = { 0: 'Off', 300: '5 minutes', 3600: '1 hour', 86400: '24 hours' };
const options = (map, selected) => Object.entries(map).map(([k, v]) => `<option value="${esc(k)}" ${String(k) === String(selected) ? 'selected' : ''}>${esc(v)}</option>`).join('');
const check = (name, label, on) => `<label class="checkbox_label"><input type="checkbox" name="${name}" ${on ? 'checked' : ''}><span>${label}</span></label>`;

/** Publishes `chid`, or a new version of it when it's already on the feed. */
export async function publish(chid) {
    const c = ctx();
    const ch = c.characters[chid];
    if (!ch || !await ensureProfile('People see this profile next to the characters you publish.')) return false;
    let id = publishedId(ch), old = null;
    if (id) {
        try { old = await api('GET', `/characters/${id}`); } catch (e) {
            if (e.status !== 404) throw e;
            id = null; // deleted from the feed: publish it as a new one
        }
    }
    const mp = old?.multiplayer || { enabled: false, maxPlayers: 6, modes: MP_MODES, mode: 'ordered', timer: 0, world: '', note: '' };
    const done = await popup(`<h3>${id ? `New version of ${esc(ch.name)}` : `Publish ${esc(ch.name)} to the feed`}</h3>
        <label>Tagline <small>(one line, shown under the name)</small><input class="text_pole" name="tagline" maxlength="${LIMITS.tagline}" value="${esc(old?.tagline || '')}"></label>
        <label>Bio <small>(this is what people read, markdown works)</small><textarea class="text_pole" name="bio" rows="8" maxlength="${LIMITS.bio}">${esc(old?.bio ?? (ch.data.creator_notes || '').slice(0, LIMITS.bio))}</textarea></label>
        <div class="flex-container">
            <label class="flex1">Genre<select class="text_pole" name="genre"><option value="">Pick one…</option>${options(GENRES, old?.genre)}</select></label>
            <label class="flex1">Art style<select class="text_pole" name="style">${options(STYLES, old?.style || 'other')}</select></label>
        </div>
        <label>Tags <small>(up to ${LIMITS.tags}, separated by commas; they help the right people find it)</small><input class="text_pole" name="tags" value="${esc((old?.tags || ch.data.tags || []).slice(0, LIMITS.tags).join(', '))}"></label>
        ${check('mature', 'Mature content <small>(only shown to people who turned it on)</small>', old?.mature)}
        <hr>
        <h4>Multiplayer</h4>
        ${check('mpEnabled', 'Let people play this character in multiplayer sessions', mp.enabled)}
        <div data-mp>
            <div class="flex-container">
                <label class="flex1">Most players<select class="text_pole" name="maxPlayers">${[2, 3, 4, 5, 6].map((n) => `<option ${n === mp.maxPlayers ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
                <label class="flex1">Suggested turn mode<select class="text_pole" name="mode">${options(MODE_NAMES, mp.mode)}</select></label>
                <label class="flex1">Suggested turn timer<select class="text_pole" name="timer">${options(Object.fromEntries(MP_TIMERS.map((t) => [t, TIMER_NAMES[t]])), mp.timer)}</select></label>
            </div>
            <div>Allowed turn modes</div>
            <div class="flex-container">${MP_MODES.map((m) => check('allow-' + m, MODE_NAMES[m], mp.modes.includes(m))).join('')}</div>
            <label>World setting <small>(given to the AI in group sessions; hosts can edit it)</small><textarea class="text_pole" name="world" rows="3" maxlength="${LIMITS.mpWorld}">${esc(mp.world)}</textarea></label>
            <label>Note for hosts <small>(shown in the bio)</small><input class="text_pole" name="note" maxlength="${LIMITS.mpNote}" value="${esc(mp.note)}"></label>
        </div>
        <hr>
        ${id ? `<label>What's new <small>(optional)</small><input class="text_pole" name="versionNote" maxlength="${LIMITS.versionNote}"></label>` : ''}
        <p><i class="fa-solid fa-triangle-exclamation"></i> <b>Publishing makes this character public.</b> A copy of it leaves your encrypted storage: its picture, definition, greetings and lorebook. People only see the bio, but the definition is sent to the browser of everyone who presses Play, because that's where the AI prompt is built. Someone technical could read it, so keep private things out of it. Your chats are never published.</p>
        ${check('agree', 'I made this character or have the right to share it, it isn\'t a real person, and nothing sexual involves anyone under 18.', false)}`, {
        ok: id ? 'Publish the new version' : 'Publish', wide: true, large: true,
        onOpen: (p) => {
            const box = p.dlg.querySelector('[name=mpEnabled]'), more = p.dlg.querySelector('[data-mp]');
            const sync = () => more.classList.toggle('displayNone', !box.checked);
            box.addEventListener('change', sync); sync();
        },
        onOk: async (d) => {
            const value = (n) => d.querySelector(`[name=${n}]`)?.value ?? '';
            const on = (n) => d.querySelector(`[name="${n}"]`).checked;
            if (!on('agree')) throw new Error('Tick the last box first.');
            const picture = `/characters/${encodeURIComponent(ch.avatar)}`;
            const body = {
                tagline: value('tagline'), bio: value('bio'), genre: value('genre'), style: value('style'), tags: value('tags'), mature: on('mature'), versionNote: value('versionNote'),
                multiplayer: { enabled: on('mpEnabled'), maxPlayers: Number(value('maxPlayers')), mode: value('mode'), timer: Number(value('timer')), modes: MP_MODES.filter((m) => on('allow-' + m)), world: value('world'), note: value('note') },
                card: await cardToPublish(ctx().characters[chid]),
                image: await encodeImage(picture, { width: 1024, height: 1536, maxBytes: LIMITS.image }),
                thumb: await encodeImage(picture, { width: 384, height: 576, maxBytes: LIMITS.thumb }),
            };
            const r = await api('POST', id ? `/characters/${id}` : '/characters', body);
            await ctx().writeExtensionField(chid, 'nimo_feed', { id: r.id, version: r.version, mine: true, avatar: ch.avatar });
        },
    });
    if (done) {
        toastr.success(id ? 'The new version is live.' : `${esc(ch.name)} is on the feed.`, 'Published');
        window.dispatchEvent(new CustomEvent('nimo-feed-changed'));
    }
    return done;
}

/** The creator's own controls: bio and comments, new version, unpublish, delete. */
export async function manage(id) {
    const c = await api('GET', `/characters/${id}`);
    const chid = findPublished(id);
    const s = c.stats;
    await popup(`<h3>${esc(c.name)}</h3>
        <div>${s.views} views · ${s.likes} likes · ${s.plays} plays · ${s.comments} comments</div>
        <div class="flex-container">
            ${chid >= 0 ? button('version', 'fa-upload', 'Publish a new version') : ''}
            ${c.status === 'removed' ? '' : c.status === 'public' ? button('hide', 'fa-eye-slash', 'Unpublish', 'Take it off the feed. You can publish it again later') : button('show', 'fa-eye', 'Publish again')}
            ${button('delete', 'fa-trash-can', 'Delete from the feed', 'Delete it from the feed for good', 'redWarningBG')}
        </div>
        ${c.status === 'removed' ? '<p>A moderator removed this character from the feed.</p>' : ''}
        ${chid < 0 ? '<small>To publish a new version, open the feed on the device or site where the character is in your library.</small>' : ''}
        <hr><div data-bio></div>`, {
        wide: true, large: true,
        onOpen: (p) => {
            renderBio(p.dlg.querySelector('[data-bio]'), id).catch(fail);
            p.dlg.addEventListener('click', async (e) => {
                const a = e.target.closest('[data-a]')?.dataset.a;
                try {
                    if (a === 'version') { p.completeCancelled(); await publish(chid); return; }
                    if (a === 'hide' || a === 'show') await api('POST', `/characters/${id}/status`, { public: a === 'show' });
                    else if (a === 'delete' && !e.target.closest('[data-comment]')) {
                        if (!await ctx().Popup.show.confirm(`Delete ${esc(c.name)} from the feed?`, 'Its likes and comments are deleted for good. Your own character and chats stay, and so do the copies people already added.')) return;
                        await api('POST', `/characters/${id}/delete`);
                        if (chid >= 0) await ctx().writeExtensionField(chid, 'nimo_feed', ctx().constants.unset);
                    } else return;
                    p.completeCancelled();
                    window.dispatchEvent(new CustomEvent('nimo-feed-changed'));
                } catch (err) { fail(err); }
            });
        },
    });
}
