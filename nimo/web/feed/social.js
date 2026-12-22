/* global toastr */
// Bio, comments, creator profiles and reports: used by the Feed tab and by the character panel.
import { LIMITS, GENRES, STYLES } from '../../shared/feed-format.js';
import { encodeImage } from './library.js';
import { api, ctx, esc, ago, short, markdown, button, avatarHtml, tagsHtml, popup, fail } from './common.js';

let me = null; // { profile, username, admin, news }
export const account = () => me;
export async function loadMe() { me = await api('GET', '/me'); return me; }

/** Opens the profile form if there's no creator profile yet. Resolves to whether there is one now. */
export async function ensureProfile(why) {
    if (!me) await loadMe();
    return !!me.profile || editProfile(why);
}

export async function editProfile(why = '') {
    if (!me) await loadMe();
    const p = me.profile;
    let picture = null;
    return popup(`<h3>${p ? 'Edit your creator profile' : 'Create your creator profile'}</h3>
        ${why ? `<p>${esc(why)}</p>` : ''}
        <div class="flex-container alignitemscenter flexnowrap">
            <label class="add_avatar avatar" style="flex:none" title="Choose a picture"><img src="${esc(p?.avatar || '/img/ai4.png')}" alt=""><input type="file" name="avatar" accept="image/*" hidden></label>
            <div class="flex1"><label>Display name<input class="text_pole" name="displayName" maxlength="${LIMITS.displayName}" value="${esc(p?.displayName || '')}"></label></div>
        </div>
        <label>Creator name <small>(letters, numbers, _ . -)</small><input class="text_pole" name="handle" maxlength="32" value="${esc(p?.handle || '')}" placeholder="${esc(me.username)}"></label>
        <label>Bio<textarea class="text_pole" name="bio" rows="4" maxlength="${LIMITS.profileBio}">${esc(p?.bio || '')}</textarea></label>
        <small>Your profile is public to everyone on NimoTavern: this name, picture and bio, the characters you publish, your comments and your follower count. Your creator name can be different from your login name.</small>
        ${p ? `<div class="flex-container">${button('leave', 'fa-door-open', 'Leave the feed', 'Delete your profile, published characters and comments', 'redWarningBG')}</div>` : ''}`, {
        ok: p ? 'Save' : 'Create profile',
        onOpen: (x) => {
            const input = x.dlg.querySelector('[name=avatar]');
            input.addEventListener('change', async () => {
                if (!input.files[0]) return;
                try {
                    picture = await encodeImage(input.files[0], { width: 256, height: 256, maxBytes: LIMITS.avatar, square: true });
                    x.dlg.querySelector('.add_avatar img').src = URL.createObjectURL(input.files[0]);
                } catch (e) { fail(e); }
            });
            x.dlg.querySelector('[data-a=leave]')?.addEventListener('click', async () => {
                if (!await ctx().Popup.show.confirm('Leave the feed?', 'Your creator profile, everything you published, its likes and comments, and your own comments are deleted for good. The characters in your library and your chats stay.')) return;
                try { await api('POST', '/profile/delete'); await loadMe(); x.completeCancelled(); window.dispatchEvent(new CustomEvent('nimo-feed-changed')); } catch (e) { fail(e); }
            });
        },
        onOk: async (d) => {
            const value = (n) => d.querySelector(`[name=${n}]`).value;
            await api('POST', '/profile', { handle: value('handle') || me.username, displayName: value('displayName'), bio: value('bio'), avatar: picture });
            await loadMe();
        },
    });
}

export async function report(item, comment = null) {
    const reason = await ctx().Popup.show.input(comment ? 'Report this comment' : `Report "${esc(item.name)}"`, 'What\'s wrong with it? Only the NimoTavern team sees this.');
    if (!reason) return;
    try { await api('POST', `/characters/${item.id}/report`, { reason, comment }); toastr.success('Thanks, we\'ll take a look.', 'Report sent'); } catch (e) { fail(e); }
}

export const byline = (who) => `<a href="#" data-profile="${esc(who.handle)}"><b>${esc(who.displayName)}</b></a> <small>@${esc(who.handle)}</small>${who.starter ? ' <small title="Made by the NimoTavern team">· Starter</small>' : ''}`;
export const factsHtml = (c) => [GENRES[c.genre], c.style !== 'other' && STYLES[c.style], c.mature && 'Mature', c.multiplayer.enabled && 'Multiplayer'].filter(Boolean).map((x) => `<span class="tag"><span class="tag_name"><b>${esc(x)}</b></span></span>`).join('');

function multiplayerHtml(mp) {
    if (!mp?.enabled) return '';
    return `<p><i class="fa-solid fa-dice-d20"></i> <b>Multiplayer</b>: up to ${mp.maxPlayers} players.${mp.note ? ' ' + esc(mp.note) : ''}</p>`;
}

/** The public page of a character: bio, then comments. Fills `host`; used in the feed and in the library. */
export async function renderBio(host, id, { onEvent = () => { }, fallback = null } = {}) {
    let c;
    try { c = await api('GET', `/characters/${id}`); } catch (e) {
        if (!fallback) throw e;
        // Unpublished since, or offline: show what was saved with the character.
        host.innerHTML = `<div>${markdown(fallback.bio)}</div><small>${e.status === 404 ? 'This character is no longer on the feed. Your copy and your chats keep working.' : 'Comments can\'t be loaded right now.'}</small>`;
        return null;
    }
    host.innerHTML = `<div class="flex-container alignitemscenter">${byline(c.creator)}</div>
        <div class="tags marginTopBot5">${factsHtml(c)}${tagsHtml(c.tags)}</div>
        <div>${markdown(c.bio)}</div>
        ${multiplayerHtml(c.multiplayer)}
        <small>Version ${c.version}, ${esc(ago(c.updated))}${c.versionNote ? ': ' + esc(c.versionNote) : ''}</small>
        <hr>
        <h4 class="margin0">Comments</h4>
        <div class="flex-container flexnowrap alignitemscenter"><textarea class="text_pole flex1" rows="1" maxlength="${LIMITS.comment}" placeholder="Write a comment…"></textarea><div class="menu_button fa-solid fa-paper-plane" data-a="send" title="Post the comment" tabindex="0"></div></div>
        <div data-list></div>`;
    const list = host.querySelector('[data-list]'), box = host.querySelector('textarea');
    let replyTo = null;
    const comment = (m, reply = false) => `<div class="flex-container flexnowrap alignitemsflexstart marginTopBot5 ${reply ? 'indent20p' : ''}" data-comment="${m.id}">
        <div class="avatars_inline avatars_inline_small">${avatarHtml(m.who.avatar)}</div>
        <div class="flex1">
            <div class="flex-container alignItemsBaseline">${byline(m.who)}${m.creator ? '<span class="tag"><span class="tag_name">Creator</span></span>' : ''}<small>${esc(ago(m.when))}</small></div>
            <div class="mes_text">${esc(m.text).replace(/\n/g, '<br>')}</div>
        </div>
        <div class="right_menu_button fa-solid fa-reply" data-a="reply" data-to="${esc(m.who.displayName)}" title="Reply"></div>
        ${m.canDelete ? '<div class="right_menu_button fa-solid fa-trash-can" data-a="delete" title="Delete"></div>' : ''}
        ${m.mine ? '' : '<div class="right_menu_button fa-solid fa-flag" data-a="report" title="Report"></div>'}
    </div>`;
    async function load(before = '') {
        const d = await api('GET', `/characters/${id}/comments${before ? `?before=${before}` : ''}`);
        if (!before) list.innerHTML = d.items.length ? '' : '<small>No comments yet. Be the first.</small>';
        list.querySelector('[data-a=more]')?.remove();
        list.insertAdjacentHTML('beforeend', d.items.map((m) => comment(m) + m.replies.map((r) => comment(r, true)).join('')).join('') + (d.more ? button('more', 'fa-chevron-down', 'Older comments') : ''));
        list.dataset.last = d.items.at(-1)?.id || '';
    }
    async function send() {
        const text = box.value.trim();
        if (!text) return;
        if (!await ensureProfile('You need a creator profile to comment, so people know who\'s talking.')) return;
        await api('POST', `/characters/${id}/comments`, { text, replyTo });
        box.value = ''; box.placeholder = 'Write a comment…'; replyTo = null;
        onEvent('comment', c);
        await load();
    }
    host.onclick = async (e) => {
        const a = e.target.closest('[data-a]')?.dataset.a;
        const row = e.target.closest('[data-comment]');
        if (!a) return;
        try {
            if (a === 'send') await send();
            else if (a === 'more') await load(list.dataset.last);
            else if (a === 'reply') { replyTo = Number(row.dataset.comment); box.placeholder = `Reply to ${e.target.dataset.to}…`; box.focus(); } else if (a === 'report') await report(c, Number(row.dataset.comment));
            else if (a === 'delete' && await ctx().Popup.show.confirm('Delete this comment?', 'Its replies are deleted too.')) { await api('POST', `/comments/${row.dataset.comment}/delete`); onEvent('uncomment', c); await load(); }
        } catch (err) { fail(err); }
    };
    host.onkeydown = (e) => { if (e.target === box && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send().catch(fail); } };
    await load();
    return c;
}

/** One row per character: the same look as SillyTavern's persona and character lists. */
export function characterRow(c, { manage = false } = {}) {
    return `<div class="avatar-container" data-open="${c.id}" tabindex="0">
        ${avatarHtml(c.thumb)}
        <div class="flex-container wide100pLess70px character_select_container">
            <div class="wide100p character_name_block"><span class="ch_name">${esc(c.name)}</span></div>
            <i class="ch_description">${esc(c.tagline)}</i>
            <div class="tags tags_inline">${c.status !== 'public' ? `<span class="tag"><span class="tag_name">${c.status === 'removed' ? 'Removed by a moderator' : 'Unpublished'}</span></span>` : ''}${factsHtml(c)}</div>
            <small><i class="fa-solid fa-heart"></i> ${short(c.stats.likes)} · <i class="fa-solid fa-play"></i> ${short(c.stats.plays)} · <i class="fa-solid fa-comment"></i> ${short(c.stats.comments)}${manage ? ` · <i class="fa-solid fa-eye"></i> ${short(c.stats.views)}` : ''}</small>
        </div>
        ${manage ? `<div class="menu_button fa-solid fa-pen-to-square" data-manage="${c.id}" title="Manage"></div>` : ''}
    </div>`;
}

export function profileHtml(p, characters) {
    const likes = characters.reduce((n, c) => n + c.stats.likes, 0), plays = characters.reduce((n, c) => n + c.stats.plays, 0);
    return `<div class="flex-container alignitemscenter flexnowrap">
            ${avatarHtml(p.avatar)}
            <div class="flex1"><h3 class="margin0">${esc(p.displayName)}</h3><small>@${esc(p.handle)}${p.starter ? ' · Starter profile made by the NimoTavern team' : ''}</small>
            <div><b data-followers>${short(p.followers)}</b> followers · <b>${characters.length}</b> characters · <b>${short(likes)}</b> likes · <b>${short(plays)}</b> plays</div></div>
        </div>
        <div>${markdown(p.bio)}</div>
        <div class="flex-container">${p.mine ? button('edit-profile', 'fa-pencil', 'Edit profile') + button('activity', 'fa-bell', 'Activity', 'Comments, replies and new followers') : followButton(p.following)}</div>
        <hr>${characters.map((c) => characterRow(c, { manage: p.mine })).join('') || '<p>Nothing published yet.</p>'}`;
}
export const followButton = (on) => button('follow', on ? 'fa-user-check' : 'fa-user-plus', on ? 'Following' : 'Follow', on ? 'Unfollow' : 'See their new characters under Following');

export function activityHtml(items) {
    const what = (i) => (i.kind === 'follow' ? 'started following you' : `${i.kind === 'reply' ? 'replied to you on' : 'commented on'} <a href="#" data-open="${i.character.id}">${esc(i.character.name)}</a>`);
    return '<h3 class="margin0">Activity</h3>' + (items.map((i) => `<div class="flex-container flexnowrap alignitemsflexstart marginTopBot5">
        <div class="avatars_inline avatars_inline_small">${avatarHtml(i.who?.avatar)}</div>
        <div class="flex1">${i.who ? byline(i.who) : '<b>Someone</b>'} ${what(i)} <small>${esc(ago(i.when))}</small>${i.text ? `<div class="mes_text">${esc(i.text)}</div>` : ''}</div></div>`).join('') || '<p>Nothing yet. Comments and followers show up here once people find your characters.</p>');
}
