// The For You ordering. Runs entirely in the user's browser: what they linger on, skip or open never leaves it.
//
// Taste is a set of small bets, one per feature (genre, tag, art style, creator): a Beta distribution of "enjoys
// this" that every reaction moves up or down, fading with a 30-day half-life. To order the feed, one value is DRAWN
// from each bet (Thompson sampling). With no history every draw is a coin toss, so the first characters are random;
// as reactions come in, the draws settle around what the person really likes, while things they have barely seen
// still win now and then. On top of taste: what people with similar likes enjoyed, how well a character does with
// the attention it gets, how new it is, and a spread rule so the same genre or creator doesn't come back to back.
const HALF_LIFE = 30 * 86400_000;
const PRIOR = [1, 2]; // before any evidence: probably not a favourite, but unsure
const MAX_FEATURES = 800, MAX_SEEN = 3000;
const WEIGHTS = { g: 1, t: 0.7, s: 0.4, c: 0.8 };

/** How much each reaction says, for (+) or against (-) the character. */
export const SIGNALS = {
    skip: -0.5, linger: 0.3, absorbed: 0.7, bio: 0.5, comments: 0.4, comment: 1.5, like: 2, unlike: -1.5,
    follow: 1.5, play: 3, chat: 0.15, remove: -1, dislike: -4,
};
/** Reaction to how long a character stayed on screen. */
export function dwellSignal(ms) {
    if (ms < 300) return null; // flicked past while scrolling elsewhere
    if (ms < 1800) return 'skip';
    if (ms >= 20_000) return 'absorbed';
    return ms >= 7000 ? 'linger' : null;
}

export const newTaste = () => ({ v: 1, f: {}, seen: {}, not: [], n: 0 });
export const validTaste = (t) => (t && t.v === 1 && t.f && t.seen && Array.isArray(t.not) ? t : newTaste());

const features = (c) => ['g:' + c.genre, 's:' + c.style, 'c:' + c.creator.handle.toLowerCase(), ...c.tags.map((t) => 't:' + t)];
const faded = (e, now) => { const k = 0.5 ** ((now - e[2]) / HALF_LIFE); return [e[0] * k, e[1] * k]; };

export function learn(taste, item, signal, now = Date.now()) {
    const amount = SIGNALS[signal];
    if (!amount) return;
    for (const key of features(item)) {
        // A follow is about the creator, not the genre of the character it happened on.
        const share = signal === 'follow' && key[0] !== 'c' ? 0.2 : 1;
        const [a, b] = taste.f[key] ? faded(taste.f[key], now) : [0, 0];
        taste.f[key] = [+(a + (amount > 0 ? amount * share : 0)).toFixed(3), +(b + (amount < 0 ? -amount * share : 0)).toFixed(3), now];
    }
    taste.n += 1;
    if (signal === 'dislike' && !taste.not.includes(item.id)) taste.not = [...taste.not, item.id].slice(-1000);
    const keys = Object.keys(taste.f);
    if (keys.length > MAX_FEATURES) {
        const strength = (k) => { const [a, b] = faded(taste.f[k], now); return a + b; };
        keys.sort((x, y) => strength(x) - strength(y)).slice(0, keys.length - MAX_FEATURES * 0.9).forEach((k) => delete taste.f[k]);
    }
}
export function markSeen(taste, id, now = Date.now()) {
    taste.seen[id] = Math.floor(now / 1000);
    const ids = Object.keys(taste.seen);
    if (ids.length > MAX_SEEN) ids.sort((a, b) => taste.seen[a] - taste.seen[b]).slice(0, MAX_SEEN / 10).forEach((k) => delete taste.seen[k]);
}

// Random draws: Beta from two Gammas (Marsaglia-Tsang).
function gauss(rnd) { return Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd()); }
function gamma(k, rnd) {
    if (k < 1) return gamma(k + 1, rnd) * (1 - rnd()) ** (1 / k);
    const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
    for (;;) {
        const x = gauss(rnd), v = (1 + c * x) ** 3;
        if (v > 0 && Math.log(1 - rnd()) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
    }
}
function beta(a, b, rnd) { const x = gamma(a, rnd); return x / (x + gamma(b, rnd)); }

/** Orders a pool of characters. `recent` are the ones shown just before (for variety across batches). */
export function rank(pool, taste, { recent = [], library = new Set(), now = Date.now(), rnd = Math.random } = {}) {
    // One draw per feature per ordering, so characters sharing a tag rise or fall together.
    const draws = new Map();
    const draw = (key) => {
        if (!draws.has(key)) { const [a, b] = taste.f[key] ? faded(taste.f[key], now) : [0, 0]; draws.set(key, beta(PRIOR[0] + a, PRIOR[1] + b, rnd)); }
        return draws.get(key);
    };
    // Rare features say more than ones half the feed has.
    const count = new Map();
    for (const c of pool) for (const f of features(c)) count.set(f, (count.get(f) || 0) + 1);
    const rarity = (f) => Math.log(1 + pool.length / count.get(f));
    const prior = PRIOR[0] / (PRIOR[0] + PRIOR[1]);

    const scored = pool.filter((c) => !taste.not.includes(c.id)).map((c) => {
        let sum = 0, weight = 0;
        for (const f of features(c)) { const w = WEIGHTS[f[0]] * rarity(f); sum += w * (draw(f) - prior); weight += w; }
        const { views, likes, plays, comments } = c.stats;
        const quality = Math.min(1, 3 * (likes + 2 * plays + 1.5 * comments + 3) / (views + 30));
        const age = (now - Date.parse(c.created)) / 86400_000;
        let score = 3 * sum / weight + 0.8 * (c.affinity || 0) + 0.5 * quality + 0.3 * Math.exp(-age / 7)
            + 0.3 / Math.sqrt(1 + views / 20) // everyone who publishes gets a first audience
            + 0.15 * rnd();
        const seen = taste.seen[c.id];
        if (seen) score -= 3 * 0.5 ** ((now / 1000 - seen) / (10 * 86400)) + 0.3;
        if (c.liked) score -= 0.5;
        if (library.has(c.id)) score -= 1.5;
        return { c, score };
    });

    const out = [], shown = recent.slice(-6);
    while (scored.length) {
        let best = 0, top = -Infinity;
        for (let i = 0; i < scored.length; i++) {
            const { c, score } = scored[i];
            let s = score;
            shown.forEach((p, j) => {
                const near = (j + 1) / shown.length; // the closer, the stronger
                if (p.genre === c.genre) s -= 0.25 * near;
                if (p.creator.handle === c.creator.handle) s -= 0.6 * near;
            });
            if (s > top) { top = s; best = i; }
        }
        const [{ c }] = scored.splice(best, 1);
        out.push(c);
        shown.push(c); if (shown.length > 6) shown.shift();
    }
    return out;
}

/** The strongest likes, to show people what the feed has picked up about them. */
export function favourites(taste, n = 8, now = Date.now()) {
    return Object.keys(taste.f).filter((k) => k[0] === 'g' || k[0] === 't').map((k) => { const [a, b] = faded(taste.f[k], now); return { key: k.slice(2), genre: k[0] === 'g', score: (a + 1) / (a + b + 3), a }; })
        .filter((x) => x.a >= 1 && x.score > 0.45).sort((x, y) => y.score - x.score).slice(0, n);
}
