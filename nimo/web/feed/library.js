// Feed characters in the user's own library: adding, updating, their lorebook, and the publishing side's card.
import { convertCharacterBook } from '../../../world-info.js';
import { api, ctx, PLAY } from './common.js';

/** The feed marker stored in a character card: { id, version, mine, ... }. */
export const markOf = (ch) => ch?.data?.extensions?.nimo_feed || null;
/** Added from the feed (someone else's): only its bio is shown. */
export const isImported = (ch) => { const m = markOf(ch); return !!m && !m.mine; };
/** Published by this user. A duplicate of a published character carries the marker too, but isn't the published one. */
export const publishedId = (ch) => { const m = markOf(ch); return m?.mine && m.avatar === ch.avatar ? m.id : null; };
export const findImported = (id) => ctx().characters.findIndex((c) => isImported(c) && markOf(c).id === id);
export const findPublished = (id) => ctx().characters.findIndex((c) => publishedId(c) === id);
export const libraryIds = () => new Set(ctx().characters.map((c) => markOf(c)?.id).filter(Boolean));

function headersForUpload() { const h = { ...ctx().getRequestHeaders() }; delete h['Content-Type']; return h; }
async function check(r, what) { if (!r.ok) throw new Error(`${what} (${r.status})`); return r; }
async function getImage(item) { return (await check(await fetch(item.image), 'Could not download the picture')).blob(); }

function marker(item, played) {
    return {
        id: item.id, version: played.version, mine: false, creator: item.creator.handle, creatorName: item.creator.displayName, tagline: item.tagline, bio: item.bio,
        genre: item.genre, tags: item.tags, multiplayer: played.multiplayer,
        // The lorebook stays inside the character instead of becoming a World Info file: it works, without spoiling it.
        book: played.card.character_book || null,
    };
}
const FIELDS = ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions'];

/** Adds a feed character to the library. Returns its avatar (the file name SillyTavern knows it by). */
export async function addToLibrary(item) {
    const played = await api('POST', `/characters/${item.id}/play`);
    const { card } = played;
    const depth = card.extensions?.depth_prompt;
    const fd = new FormData();
    const fields = {
        ch_name: card.name, creator_notes: item.bio, creator: item.creator.handle, character_version: String(played.version), tags: item.tags.join(','), talkativeness: '0.5', fav: 'false', world: '',
        depth_prompt_prompt: depth?.prompt || '', depth_prompt_depth: String(depth?.depth ?? 4), depth_prompt_role: depth?.role || 'system',
        extensions: JSON.stringify({ nimo_feed: marker(item, played) }),
    };
    for (const k of FIELDS) fields[k] = card[k] || '';
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    fd.append('avatar', await getImage(item), 'avatar.webp');
    const avatar = await (await check(await fetch('/api/characters/create', { method: 'POST', headers: headersForUpload(), body: fd }), 'Could not add the character')).text();
    if (card.alternate_greetings?.length) await merge(avatar, { data: { alternate_greetings: card.alternate_greetings } });
    await ctx().getCharacters();
    return avatar;
}

async function merge(avatar, changes) {
    await check(await fetch('/api/characters/merge-attributes', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ avatar, ...changes }) }), 'Could not save the character');
}

/** Replaces an imported character's definition and picture with the newest version. Chats and file stay the same. */
export async function updateInLibrary(avatar, item) {
    const played = await api('POST', `/characters/${item.id}/play`);
    const { card } = played;
    const texts = Object.fromEntries(FIELDS.map((k) => [k, card[k] || '']));
    const { description, personality, scenario, first_mes, mes_example } = texts;
    const depth = card.extensions?.depth_prompt;
    const picture = await getImage(item);
    await merge(avatar, {
        description, personality, scenario, first_mes, mes_example, creatorcomment: item.bio,
        data: {
            ...texts, creator_notes: item.bio, character_version: String(played.version), alternate_greetings: card.alternate_greetings || [], tags: item.tags,
            extensions: { nimo_feed: marker(item, played), depth_prompt: { prompt: depth?.prompt || '', depth: depth?.depth ?? 4, role: depth?.role || 'system' } },
        },
    });
    const fd = new FormData();
    fd.append('avatar_url', avatar);
    fd.append('avatar', picture, 'avatar.webp');
    await check(await fetch('/api/characters/edit-avatar', { method: 'POST', headers: headersForUpload(), body: fd }), 'Could not update the picture');
    await fetch(ctx().getThumbnailUrl('avatar', avatar), { cache: 'reload' }).catch(() => { });
    await ctx().getCharacters();
}

/** Lets an imported character's own lorebook take part in the prompt (see marker()). */
export function addFeedLore({ characterLore }) {
    const c = ctx();
    const group = c.groupId ? c.groups.find((g) => g.id === c.groupId) : null;
    const speaking = group ? c.characters.filter((x) => group.members.includes(x.avatar) && !group.disabled_members?.includes(x.avatar)) : [c.characters[c.characterId]];
    for (const ch of speaking) {
        const book = isImported(ch) ? markOf(ch).book : null;
        if (!book?.entries?.length) continue;
        const { entries } = convertCharacterBook(structuredClone(book));
        for (const e of Object.values(entries)) characterLore.push({ ...e, world: ch.name });
    }
}

// ---------------------------------------------------------------------------------------- publishing
/** What gets published: the card's own text, plus its embedded or linked lorebook. */
export async function cardToPublish(ch) {
    const d = ch.data;
    const card = Object.fromEntries(['name', ...FIELDS].map((k) => [k, d[k] || '']));
    card.alternate_greetings = d.alternate_greetings || [];
    card.extensions = { depth_prompt: d.extensions?.depth_prompt };
    card.character_book = d.character_book || null;
    const world = d.extensions?.world;
    if (world) {
        const wi = await ctx().loadWorldInfo(world);
        if (wi) card.character_book = toCharacterBook(world, wi);
    }
    return card;
}
/** World Info file -> V2 character book (the reverse of SillyTavern's convertCharacterBook). */
function toCharacterBook(name, wi) {
    return {
        name, extensions: {},
        entries: Object.values(wi.entries || {}).map((e, i) => ({
            id: i, keys: e.key || [], secondary_keys: e.keysecondary || [], comment: e.comment || '', content: e.content || '', constant: !!e.constant, selective: !!e.selective,
            insertion_order: e.order ?? 100, enabled: !e.disable, position: e.position === 0 ? 'before_char' : 'after_char', use_regex: true,
            extensions: {
                position: e.position, exclude_recursion: e.excludeRecursion, prevent_recursion: e.preventRecursion, delay_until_recursion: e.delayUntilRecursion, display_index: e.displayIndex,
                probability: e.probability, useProbability: e.useProbability, depth: e.depth, selectiveLogic: e.selectiveLogic, outlet_name: e.outletName, group: e.group, group_override: e.groupOverride,
                group_weight: e.groupWeight, scan_depth: e.scanDepth, case_sensitive: e.caseSensitive, match_whole_words: e.matchWholeWords, use_group_scoring: e.useGroupScoring, role: e.role,
                sticky: e.sticky, cooldown: e.cooldown, delay: e.delay, match_persona_description: e.matchPersonaDescription, match_character_description: e.matchCharacterDescription,
                match_character_personality: e.matchCharacterPersonality, match_character_depth_prompt: e.matchCharacterDepthPrompt, match_scenario: e.matchScenario, match_creator_notes: e.matchCreatorNotes,
                triggers: e.triggers, ignore_budget: e.ignoreBudget,
            },
        })),
    };
}

/** Re-encodes a picture in the browser (this also drops anything hidden in the file, like the card or the prompt). */
export async function encodeImage(source, { width, height, maxBytes, square = false }) {
    const blob = typeof source === 'string' ? await (await check(await fetch(source), 'Could not read the picture')).blob() : source;
    const url = URL.createObjectURL(blob);
    try {
        const img = new Image();
        img.src = url;
        await img.decode().catch(() => { throw new Error('This picture can\'t be read'); });
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        const [sw, sh] = square ? [side, side] : [img.naturalWidth, img.naturalHeight];
        const canvas = document.createElement('canvas');
        for (let scale = Math.min(1, width / sw, height / sh); ; scale *= 0.8) {
            canvas.width = Math.max(1, Math.round(sw * scale)); canvas.height = Math.max(1, Math.round(sh * scale));
            canvas.getContext('2d').drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height);
            for (const quality of [0.9, 0.8, 0.65]) {
                let out = await new Promise((r) => canvas.toBlob(r, 'image/webp', quality));
                if (out?.type !== 'image/webp') out = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality)); // Safari can't write WebP
                if (out && out.size <= maxBytes) return blobToB64(out);
            }
            if (canvas.width < 64) throw new Error('This picture can\'t be made small enough');
        }
    } finally { URL.revokeObjectURL(url); }
}
function blobToB64(blob) {
    return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result).split(',')[1]);
        r.onerror = () => reject(r.error);
        r.readAsDataURL(blob);
    });
}

export const canPublish = (ch) => !PLAY && !!ch && !isImported(ch) && !ch.data?.extensions?.nimo_mp;
