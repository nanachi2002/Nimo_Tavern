// The published-character format, shared by the server (validation), the starter import and the Feed extension.
export const GENRES = {
    'fantasy': 'Fantasy', 'romance': 'Romance', 'adventure': 'Adventure', 'action': 'Action', 'scifi': 'Sci-Fi', 'horror': 'Horror',
    'mystery': 'Mystery', 'drama': 'Drama', 'comedy': 'Comedy', 'slice-of-life': 'Slice of Life', 'supernatural': 'Supernatural',
    'historical': 'Historical', 'villain': 'Villain', 'thriller': 'Thriller', 'comfort': 'Comfort', 'rpg': 'RPG & Scenario',
};
export const STYLES = {
    'anime': 'Anime', 'semi-realistic': 'Semi-realistic', 'realistic': 'Realistic', 'painterly': 'Painterly', 'comic': 'Comic',
    'pixel': 'Pixel art', '3d': '3D', 'sketch': 'Sketch', 'other': 'Other',
};
export const MP_MODES = ['ordered', 'free', 'alternate'];
export const MP_TIMERS = [0, 300, 3600, 86400];
export const LIMITS = {
    displayName: 40, profileBio: 500, name: 128, tagline: 140, bio: 4000, tags: 8, tag: 24, versionNote: 300, comment: 1000,
    card: 1024 * 1024, image: 1536 * 1024, thumb: 100 * 1024, avatar: 200 * 1024, mpWorld: 20_000, mpNote: 500,
};
export const HANDLE_RE = /^[a-zA-Z0-9_.-]{3,32}$/;

export class FormatError extends Error {
    constructor(message) { super(message); this.status = 400; }
}

const line = (s) => String(s ?? '').replace(/\0/g, '').replace(/\s+/g, ' ').trim();
const text = (s) => String(s ?? '').replace(/\0/g, '').replace(/\r\n/g, '\n').trim();
function need(value, label, max, min = 1) {
    if (value.length < min) throw new FormatError(`${label} is missing`);
    if (value.length > max) throw new FormatError(`${label} is limited to ${max} characters`);
    return value;
}

export function cleanProfile(p) {
    const handle = String(p?.handle || '').trim().replace(/^@/, '');
    if (!HANDLE_RE.test(handle)) throw new FormatError('The creator name must be 3-32 characters: letters, numbers, _ . -');
    return {
        handle,
        displayName: need(line(p?.displayName) || handle, 'The display name', LIMITS.displayName),
        bio: need(text(p?.bio), 'The bio', LIMITS.profileBio, 0),
    };
}

export function cleanComment(body) { return need(text(body), 'The comment', LIMITS.comment); }

export function cleanMultiplayer(m) {
    const modes = MP_MODES.filter((x) => (Array.isArray(m?.modes) ? m.modes : MP_MODES).includes(x));
    if (!modes.length) throw new FormatError('Allow at least one turn mode');
    return {
        enabled: !!m?.enabled,
        maxPlayers: Math.max(2, Math.min(6, Math.floor(Number(m?.maxPlayers)) || 6)),
        modes,
        mode: modes.includes(m?.mode) ? m.mode : modes[0],
        timer: MP_TIMERS.includes(Number(m?.timer)) ? Number(m.timer) : 0,
        world: need(text(m?.world), 'The multiplayer world setting', LIMITS.mpWorld, 0),
        note: need(text(m?.note), 'The note for hosts', LIMITS.mpNote, 0),
    };
}

// Only the fields that make up the character are kept. Anything else in the card (other extensions' data, chat file
// names, favourites, the linked lorebook's name) belongs to the creator's own tavern and is never published.
const CARD_TEXT = ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions'];
export function cleanCard(card) {
    if (!card || typeof card !== 'object') throw new FormatError('The character definition is missing');
    const out = {};
    for (const k of CARD_TEXT) out[k] = text(card[k]);
    out.name = need(line(out.name), 'The character\'s name', LIMITS.name);
    if (!out.description && !out.personality && !out.first_mes && !out.scenario) throw new FormatError('This character is empty: write a description or a first message first');
    out.alternate_greetings = (Array.isArray(card.alternate_greetings) ? card.alternate_greetings : []).map(text).filter(Boolean).slice(0, 50);
    const depth = card.extensions?.depth_prompt;
    out.extensions = depth?.prompt ? { depth_prompt: { prompt: text(depth.prompt), depth: Math.max(0, Math.min(1000, Number(depth.depth) || 0)), role: ['system', 'user', 'assistant'].includes(depth.role) ? depth.role : 'system' } } : {};
    const book = card.character_book;
    out.character_book = book && Array.isArray(book.entries) && book.entries.length ? { ...book, name: line(book.name) || out.name, entries: book.entries.slice(0, 2000) } : null;
    const json = JSON.stringify(out).replace(/\\u0000/g, '');
    if (new TextEncoder().encode(json).length > LIMITS.card) throw new FormatError('This character is too big to publish (1 MB of text at most)');
    return { card: JSON.parse(json), json };
}

export function cleanTags(tags) {
    const list = [...new Set((Array.isArray(tags) ? tags : String(tags || '').split(',')).map((t) => line(t).toLowerCase().replace(/^#/, '')).filter((t) => t.length >= 2))];
    if (list.length > LIMITS.tags) throw new FormatError(`Use at most ${LIMITS.tags} tags`);
    if (list.some((t) => t.length > LIMITS.tag)) throw new FormatError(`Tags are limited to ${LIMITS.tag} characters`);
    return list;
}

/** Everything but the pictures. */
export function cleanCharacter(c) {
    const { card, json } = cleanCard(c?.card);
    if (!Object.hasOwn(GENRES, c?.genre)) throw new FormatError('Pick a genre');
    return {
        name: card.name, card, cardJson: json,
        tagline: need(line(c.tagline), 'The tagline', LIMITS.tagline),
        bio: need(text(c.bio), 'The bio', LIMITS.bio),
        genre: c.genre,
        tags: cleanTags(c.tags),
        style: Object.hasOwn(STYLES, c.style) ? c.style : 'other',
        mature: !!c.mature,
        mp: cleanMultiplayer(c.multiplayer),
        versionNote: need(text(c.versionNote), 'The version note', LIMITS.versionNote, 0),
    };
}

/** WebP, PNG or JPEG only (checked by content, not by name). */
export function imageType(b) {
    if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
    if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    return null;
}
export function checkImage(b, max, label) {
    if (!b?.length) throw new FormatError(`${label} is missing`);
    if (b.length > max) throw new FormatError(`${label} is too big (${Math.round(max / 1024)} KB at most)`);
    if (!imageType(b)) throw new FormatError(`${label} must be a WebP, PNG or JPEG picture`);
    return b;
}
