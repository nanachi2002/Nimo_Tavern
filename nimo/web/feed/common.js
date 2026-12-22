/* global SillyTavern, toastr */
// Shared by the feed's parts: the API client and small rendering helpers. Only SillyTavern's own classes are used;
// inline styles are limited to layout (sizes, scrolling), never colours, fonts or borders.
import { DOMPurify, showdown, moment } from '../../../../lib.js';

export const PLAY = location.hostname.toLowerCase().startsWith('play.');
export const ctx = () => SillyTavern.getContext();
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
export const short = (n) => (n < 1000 ? String(n) : n < 1e6 ? (n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '') + 'K' : (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M');
export const ago = (when) => moment(when).fromNow();

export async function api(method, path, body) {
    const r = await fetch('/api/nimo/feed' + path, { method, headers: { 'Content-Type': 'application/json', 'X-Nimo-Client': 'web' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    let d = null; try { d = await r.json(); } catch { /* */ }
    if (!r.ok) throw Object.assign(new Error(d?.error || `Request failed (${r.status})`), { status: r.status, needProfile: !!d?.needProfile });
    return d;
}

const converter = new showdown.Converter({ simpleLineBreaks: true, strikethrough: true, tables: true, noHeaderId: true });
/** Public text written by other people: markdown with plain formatting only. No styles, pictures, forms or scripts. */
export function markdown(text) {
    return DOMPurify.sanitize(converter.makeHtml(esc(text).replace(/&#62;/g, '>').replace(/&#39;/g, '\'').replace(/&#34;/g, '"')), {
        ALLOWED_TAGS: ['p', 'br', 'b', 'strong', 'i', 'em', 'del', 'u', 'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'blockquote', 'hr', 'code', 'pre', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
        ALLOWED_ATTR: ['href', 'target', 'rel'], ALLOWED_URI_REGEXP: /^https?:\/\//i,
    });
}

export function el(html) { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; }
export const button = (action, icon, label, title = label, cls = '') => `<div class="menu_button menu_button_icon ${cls}" data-a="${action}" title="${esc(title)}" tabindex="0"><i class="fa-solid ${icon}"></i><span>${esc(label)}</span></div>`;
export const avatarHtml = (src) => `<div class="avatar" style="flex:none"><img src="${esc(src || '/img/ai4.png')}" alt="" loading="lazy"></div>`;
export const tagsHtml = (tags) => tags.map((t) => `<span class="tag"><span class="tag_name">${esc(t)}</span></span>`).join('');

export function fail(e, title = 'Feed') { console.warn('[nimo-feed]', e); toastr.error(esc(e.message), title); }

/** SillyTavern popup. `onOk` may return false (or throw) to keep it open. */
export async function popup(content, { ok = 'Close', cancel = false, wide = false, large = false, onOk, onOpen } = {}) {
    const c = ctx();
    const p = new c.Popup(content, onOk ? c.POPUP_TYPE.CONFIRM : c.POPUP_TYPE.TEXT, '', {
        okButton: ok, cancelButton: onOk ? (cancel || 'Cancel') : cancel, wide, large, allowVerticalScrolling: true, leftAlign: true,
        onClosing: async (x) => {
            if (!onOk || x.result !== c.POPUP_RESULT.AFFIRMATIVE) return true;
            try { return (await onOk(x.dlg)) !== false; } catch (e) { fail(e); return false; }
        },
    });
    onOpen?.(p); // wired before it's visible: SillyTavern's own onOpen only runs once the opening animation ends
    return (await p.show()) === c.POPUP_RESULT.AFFIRMATIVE;
}
