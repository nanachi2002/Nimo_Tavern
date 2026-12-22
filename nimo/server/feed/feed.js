// The character feed: characters people publish on purpose, with likes, comments, creator profiles and follows.
// REST API at /api/nimo/feed/*. Every route needs a login; state-changing ones also need the X-Nimo-Client header.
//
// Ordering the feed: the server only proposes a pool of candidates with public numbers (likes, plays, "people who
// liked what you liked"). The taste profile that decides what each person sees first is computed and kept in their
// browser (see web/feed/rank.js), so what someone lingers on or skips never reaches us with their name on it.
import express from 'express';
import { LIMITS, GENRES, HANDLE_RE, FormatError, cleanProfile, cleanCharacter, cleanComment, checkImage, imageType } from '../../shared/feed-format.js';

const PAGE = 30;
const POOL = 80; // per source; four sources
const fail = (message, status = 400) => Object.assign(new FormatError(message), { status });
const idOf = (v) => { const s = String(v ?? ''); if (!/^\d{1,15}$/.test(s)) throw fail('Not found', 404); return s; };
function picture(b64, max, label) {
    if (typeof b64 !== 'string' || b64.length > max * 1.4) throw fail(b64 ? `${label} is too big (${Math.round(max / 1024)} KB at most)` : `${label} is missing`);
    return checkImage(Buffer.from(b64.replace(/^data:[^,]*,/, ''), 'base64'), max, label);
}

// How much people like a character for the attention it got. New ones start from the average instead of zero, so a
// single like on a single view doesn't beat everything else.
const QUALITY = '((c.likes + 2 * c.plays + 1.5 * c.comments + 6)::float8 / (c.views + 60))';
const TRENDING = '((c.likes + 2 * c.plays + 1.5 * c.comments + 1)::float8 / power(extract(epoch FROM now() - c.created_at) / 3600 + 24, 0.8))';
const CARD_COLUMNS = `c.id, c.user_id, c.name, c.tagline, c.genre, c.tags, c.style, c.mature, c.mp, c.version, c.image_rev, c.status,
    c.views, c.likes, c.plays, c.comments, c.created_at, c.updated_at,
    p.handle, p.display_name, p.avatar_rev, p.avatar IS NOT NULL AS has_avatar, p.starter,
    EXISTS (SELECT 1 FROM feed_likes l WHERE l.character_id = c.id AND l.user_id = $1) AS liked,
    EXISTS (SELECT 1 FROM feed_follows f WHERE f.creator_id = c.user_id AND f.user_id = $1) AS following`;
const CARD_FROM = 'FROM feed_characters c JOIN feed_profiles p ON p.user_id = c.user_id';

const person = (r) => ({ handle: r.handle, displayName: r.display_name, avatar: r.has_avatar ? `/api/nimo/feed/avatar/${r.handle}?v=${r.avatar_rev}` : null, starter: !!r.starter });
function cardOut(r, me) {
    return {
        id: Number(r.id), name: r.name, tagline: r.tagline, genre: r.genre, tags: r.tags, style: r.style, mature: r.mature,
        multiplayer: { enabled: !!r.mp.enabled, maxPlayers: r.mp.maxPlayers }, version: r.version, status: r.status,
        image: `/api/nimo/feed/image/${r.id}?v=${r.image_rev}`, thumb: `/api/nimo/feed/thumb/${r.id}?v=${r.image_rev}`,
        stats: { views: Number(r.views), likes: r.likes, plays: r.plays, comments: r.comments },
        created: r.created_at, updated: r.updated_at, creator: person(r), mine: String(r.user_id) === String(me), liked: r.liked, following: r.following,
        ...(r.affinity === undefined ? {} : { affinity: Number(r.affinity) || 0 }),
    };
}

export function createFeed({ pool, isAdmin, requireSession, requireClientHeader, limit, wrap }) {
    const q = (sql, args) => pool.query(sql, args).then((r) => r.rows);
    async function tx(fn) {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const out = await fn((sql, args) => client.query(sql, args));
            await client.query('COMMIT');
            return out;
        } catch (e) { await client.query('ROLLBACK').catch(() => { }); throw e; } finally { client.release(); }
    }

    /** What anyone but the creator (and moderators) may open: published characters only. */
    async function visible(id, session) {
        const [r] = await q('SELECT id, user_id, status FROM feed_characters WHERE id = $1', [idOf(id)]);
        if (!r || (r.status !== 'public' && String(r.user_id) !== String(session.userId) && !isAdmin(session))) throw fail('This character is no longer on the feed', 404);
        return r;
    }
    async function owned(id, userId) {
        const [r] = await q('SELECT id, status FROM feed_characters WHERE id = $1 AND user_id = $2', [idOf(id), userId]);
        if (!r) throw fail('Character not found', 404);
        return r;
    }
    async function needProfile(userId) {
        const [p] = await q('SELECT 1 FROM feed_profiles WHERE user_id = $1', [userId]);
        if (!p) throw Object.assign(fail('Create your creator profile first', 409), { needProfile: true });
    }
    async function profileOf(where, value, me) {
        const [p] = await q(`SELECT p.*, p.avatar IS NOT NULL AS has_avatar,
            (SELECT count(*)::int FROM feed_follows f WHERE f.creator_id = p.user_id) AS followers,
            (SELECT count(*)::int FROM feed_follows f WHERE f.user_id = p.user_id) AS follows,
            EXISTS (SELECT 1 FROM feed_follows f WHERE f.creator_id = p.user_id AND f.user_id = $2) AS following
            FROM feed_profiles p WHERE ${where} = $1`, [value, me]);
        if (!p) return null;
        return { ...person(p), bio: p.bio, created: p.created_at, followers: p.followers, follows: p.follows, following: p.following, mine: String(p.user_id) === String(me), userId: p.user_id };
    }

    /**
     * Multiplayer rules of a feed character, or null when none apply (its creator can do anything with it).
     * Also answers for unlisted characters: people who already have one keep the permission it was published with.
     */
    async function multiplayerRules(id, userId) {
        if (!/^\d{1,15}$/.test(String(id))) return null;
        const [r] = await q('SELECT user_id, mp, status FROM feed_characters WHERE id = $1', [String(id)]);
        if (!r || String(r.user_id) === String(userId)) return null;
        return r.status === 'removed' ? { ...r.mp, enabled: false } : r.mp;
    }

    // Views are plain counters. The per-account memory only stops one person from counting twice a day; it is
    // never written anywhere and is emptied every day.
    let viewDay = '', viewed = new Set();
    function firstViewToday(userId, id) {
        const day = new Date().toISOString().slice(0, 10);
        if (viewDay !== day || viewed.size > 2_000_000) { viewDay = day; viewed = new Set(); }
        const k = userId + ':' + id;
        if (viewed.has(k)) return false;
        viewed.add(k);
        return true;
    }

    const api = express.Router();
    const perUser = (name, max, ms) => limit('feed-' + name, max, ms, (req) => 'u' + req.session.userId);
    const small = express.json({ limit: '300kb' });
    const big = express.json({ limit: '4mb' });
    api.use(requireClientHeader, requireSession);
    api.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
    const route = (method, path, ...handlers) => {
        const fn = handlers.pop();
        api[method](path, ...handlers, wrap(async (req, res) => {
            try { const out = await fn(req, res); if (!res.headersSent) res.json(out ?? { ok: true }); } catch (e) {
                if (!(e instanceof FormatError)) throw e;
                res.status(e.status).json({ error: e.message, ...(e.needProfile ? { needProfile: true } : {}) });
            }
        }));
    };
    const read = perUser('read', 600, 60_000);
    const act = perUser('act', 120, 60_000);

    // ------------------------------------------------------------------ profiles
    route('get', '/me', read, async (req) => {
        const me = req.session.userId;
        const p = await profileOf('p.user_id', me, me);
        const out = { profile: null, username: req.session.username, admin: isAdmin(req.session), news: 0 };
        if (p) {
            delete p.userId;
            out.profile = p;
            const [n] = await q(`SELECT (SELECT count(*) FROM feed_comments m JOIN feed_characters c ON c.id = m.character_id LEFT JOIN feed_comments pa ON pa.id = m.parent_id, seen
                    WHERE (c.user_id = $1 OR pa.user_id = $1) AND m.user_id <> $1 AND m.created_at > seen.t)
                + (SELECT count(*) FROM feed_follows f, seen WHERE f.creator_id = $1 AND f.created_at > seen.t) AS n
                FROM (SELECT 1) one`.replace(/^/, 'WITH seen AS (SELECT activity_seen AS t FROM feed_profiles WHERE user_id = $1) '), [me]);
            out.news = Number(n.n);
        }
        return out;
    });
    route('post', '/profile', perUser('profile', 20, 3600_000), express.json({ limit: '400kb' }), async (req) => {
        const me = req.session.userId;
        const p = cleanProfile(req.body);
        const avatar = req.body.avatar ? picture(req.body.avatar, LIMITS.avatar, 'The profile picture') : null;
        // Someone else's login name can't be taken as a public name: people would think it's them.
        const [other] = await q('SELECT 1 FROM users WHERE username_lc = $1 AND id <> $2', [p.handle.toLowerCase(), me]);
        try {
            if (other) throw Object.assign(new Error(), { code: '23505' });
            await pool.query(`INSERT INTO feed_profiles (user_id, handle, handle_lc, display_name, bio, avatar) VALUES ($1,$2,$3,$4,$5,$6)
                ON CONFLICT (user_id) DO UPDATE SET handle = $2, handle_lc = $3, display_name = $4, bio = $5, avatar = COALESCE($6, feed_profiles.avatar),
                avatar_rev = feed_profiles.avatar_rev + CASE WHEN $6::bytea IS NULL THEN 0 ELSE 1 END`, [me, p.handle, p.handle.toLowerCase(), p.displayName, p.bio, avatar]);
        } catch (e) { if (e.code === '23505') throw fail('This creator name is taken', 409); throw e; }
        const out = await profileOf('p.user_id', me, me);
        delete out.userId;
        return out;
    });
    route('post', '/profile/delete', act, small, async (req) => {
        await tx(async (run) => {
            await run(`UPDATE feed_characters c SET comments = c.comments - x.n FROM (SELECT character_id, count(*)::int AS n FROM feed_comments
                WHERE user_id = $1 OR parent_id IN (SELECT id FROM feed_comments WHERE user_id = $1) GROUP BY 1) x WHERE c.id = x.character_id`, [req.session.userId]);
            await run('DELETE FROM feed_profiles WHERE user_id = $1', [req.session.userId]);
        });
    });
    route('get', '/profile/:handle', read, async (req) => {
        if (!HANDLE_RE.test(req.params.handle)) throw fail('Creator not found', 404);
        const me = req.session.userId;
        const p = await profileOf('p.handle_lc', req.params.handle.toLowerCase(), me);
        if (!p) throw fail('Creator not found', 404);
        const rows = await q(`SELECT ${CARD_COLUMNS} ${CARD_FROM} WHERE c.user_id = $2 AND (c.status = 'public' OR c.user_id = $1) AND ($3 OR NOT c.mature OR c.user_id = $1) ORDER BY c.created_at DESC LIMIT 500`, [me, p.userId, req.query.mature === '1']);
        delete p.userId;
        return { profile: p, characters: rows.map((r) => cardOut(r, me)) };
    });
    route('post', '/profile/:handle/follow', act, small, async (req) => {
        const me = req.session.userId;
        const p = await profileOf('p.handle_lc', req.params.handle.toLowerCase(), me);
        if (!p) throw fail('Creator not found', 404);
        if (p.mine) throw fail('You can\'t follow yourself');
        if (req.body?.on) await pool.query('INSERT INTO feed_follows (user_id, creator_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [me, p.userId]);
        else await pool.query('DELETE FROM feed_follows WHERE user_id = $1 AND creator_id = $2', [me, p.userId]);
        const now = await profileOf('p.user_id', p.userId, me);
        return { following: now.following, followers: now.followers };
    });
    // What happened on your characters: comments, replies and new followers. Followers without a creator profile stay anonymous.
    route('get', '/activity', read, async (req) => {
        const me = req.session.userId;
        const rows = await q(`SELECT * FROM (
            SELECT CASE WHEN pa.user_id = $1 THEN 'reply' ELSE 'comment' END AS kind, m.created_at, m.body, c.id AS character_id, c.name, p.handle, p.display_name, p.avatar_rev, p.avatar IS NOT NULL AS has_avatar, p.starter
              FROM feed_comments m JOIN feed_characters c ON c.id = m.character_id JOIN feed_profiles p ON p.user_id = m.user_id LEFT JOIN feed_comments pa ON pa.id = m.parent_id
              WHERE (c.user_id = $1 OR pa.user_id = $1) AND m.user_id <> $1
            UNION ALL
            SELECT 'follow', f.created_at, NULL, NULL, NULL, p.handle, p.display_name, p.avatar_rev, p.avatar IS NOT NULL, p.starter
              FROM feed_follows f LEFT JOIN feed_profiles p ON p.user_id = f.user_id WHERE f.creator_id = $1
            ) a ORDER BY created_at DESC LIMIT 60`, [me]);
        await pool.query('UPDATE feed_profiles SET activity_seen = now() WHERE user_id = $1', [me]);
        return { items: rows.map((r) => ({ kind: r.kind, when: r.created_at, text: r.body, character: r.character_id ? { id: Number(r.character_id), name: r.name } : null, who: r.handle ? person(r) : null })) };
    });

    // ------------------------------------------------------------------ browsing
    route('get', '/pool', read, async (req) => {
        const me = req.session.userId;
        const tab = String(req.query.tab || 'foryou');
        const args = [me, req.query.mature === '1'];
        let where = 'c.status = \'public\' AND ($2 OR NOT c.mature)';
        if (Object.hasOwn(GENRES, String(req.query.genre))) { args.push(req.query.genre); where += ` AND c.genre = $${args.length}`; }
        const search = String(req.query.q || '').trim().slice(0, 80);
        if (search) {
            args.push('%' + search.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%');
            const n = '$' + args.length;
            where += ` AND (lower(c.name) LIKE ${n} OR lower(c.tagline) LIKE ${n} OR lower(p.display_name) LIKE ${n} OR p.handle_lc LIKE ${n} OR EXISTS (SELECT 1 FROM unnest(c.tags) t WHERE t LIKE ${n}))`;
        }
        if (tab !== 'foryou' || search) {
            if (tab === 'following') where += ' AND c.user_id IN (SELECT creator_id FROM feed_follows WHERE user_id = $1)';
            const order = tab === 'trending' ? `${TRENDING} DESC` : tab === 'top' || (search && tab === 'foryou') ? '(c.likes + 2 * c.plays) DESC' : 'c.created_at DESC';
            args.push(Math.max(0, Math.min(10_000, parseInt(String(req.query.offset || '0'), 10) || 0)));
            const rows = await q(`SELECT ${CARD_COLUMNS} ${CARD_FROM} WHERE ${where} ORDER BY ${order}, c.id DESC LIMIT ${PAGE + 1} OFFSET $${args.length}`, args);
            return { items: rows.slice(0, PAGE).map((r) => cardOut(r, me)), more: rows.length > PAGE };
        }
        // For You: characters liked by people with your taste, the best ones, the newest ones and random ones.
        const rows = await q(`WITH mine AS (SELECT character_id FROM feed_likes WHERE user_id = $1 UNION SELECT character_id FROM feed_plays WHERE user_id = $1),
            acts AS (SELECT character_id, user_id FROM feed_likes UNION SELECT character_id, user_id FROM feed_plays),
            peers AS (SELECT user_id, count(*)::float8 AS n FROM acts WHERE user_id <> $1 AND character_id IN (SELECT character_id FROM mine) GROUP BY 1 ORDER BY 2 DESC LIMIT 300),
            sizes AS (SELECT user_id, count(*)::float8 AS n FROM acts WHERE user_id IN (SELECT user_id FROM peers) GROUP BY 1),
            alike AS (SELECT a.character_id, sum(peers.n / sqrt(sizes.n)) AS s FROM acts a JOIN peers USING (user_id) JOIN sizes USING (user_id) WHERE a.character_id NOT IN (SELECT character_id FROM mine) GROUP BY 1),
            ok AS (SELECT c.id, c.created_at, ${QUALITY} AS quality FROM feed_characters c JOIN feed_profiles p ON p.user_id = c.user_id WHERE ${where} AND c.user_id <> $1),
            picked AS ((SELECT ok.id FROM ok JOIN alike ON alike.character_id = ok.id ORDER BY alike.s DESC LIMIT ${POOL})
                UNION (SELECT id FROM ok ORDER BY quality DESC LIMIT ${POOL})
                UNION (SELECT id FROM ok ORDER BY created_at DESC LIMIT ${POOL})
                UNION (SELECT id FROM ok ORDER BY random() LIMIT ${POOL}))
            SELECT ${CARD_COLUMNS}, coalesce(alike.s / (SELECT max(s) FROM alike), 0) AS affinity ${CARD_FROM} LEFT JOIN alike ON alike.character_id = c.id WHERE c.id IN (SELECT id FROM picked)`, args);
        return { items: rows.map((r) => cardOut(r, me)), more: false };
    });
    let genreCache = null;
    route('get', '/genres', read, async () => {
        if (!genreCache || genreCache.until < Date.now()) {
            const rows = await q('SELECT genre, count(*)::int AS characters, sum(likes)::int AS likes, sum(plays)::int AS plays FROM feed_characters WHERE status = \'public\' GROUP BY 1 ORDER BY sum(likes) + 2 * sum(plays) DESC, 2 DESC, 1', []);
            genreCache = { until: Date.now() + 60_000, rows };
        }
        return { genres: genreCache.rows };
    });
    route('post', '/views', act, small, async (req) => {
        const items = (Array.isArray(req.body?.items) ? req.body.items : []).slice(0, 100).filter((x) => /^\d{1,15}$/.test(String(x?.id)) && firstViewToday(req.session.userId, x.id));
        if (!items.length) return;
        await pool.query('UPDATE feed_characters c SET views = views + 1, skips = skips + CASE WHEN v.skip THEN 1 ELSE 0 END FROM unnest($1::bigint[], $2::bool[]) AS v(id, skip) WHERE c.id = v.id AND c.user_id <> $3',
            [items.map((x) => String(x.id)), items.map((x) => !!x.skip), req.session.userId]);
    });
    route('get', '/characters/:id', read, async (req) => {
        const c = await visible(req.params.id, req.session);
        const [r] = await q(`SELECT ${CARD_COLUMNS}, c.bio, c.version_note ${CARD_FROM} WHERE c.id = $2`, [req.session.userId, c.id]);
        return { ...cardOut(r, req.session.userId), multiplayer: r.mp.enabled || String(r.user_id) === String(req.session.userId) ? r.mp : { enabled: false }, bio: r.bio, versionNote: r.version_note };
    });
    // Is there a newer version of the characters in my library? Answers only for the ids asked.
    route('post', '/versions', read, small, async (req) => {
        const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(String).filter((x) => /^\d{1,15}$/.test(x)).slice(0, 1000);
        const rows = await q('SELECT id, version FROM feed_characters WHERE status = \'public\' AND id = ANY($1::bigint[])', [ids]);
        return { versions: Object.fromEntries(rows.map((r) => [r.id, r.version])) };
    });

    const sendImage = (sql) => [read, wrap(async (req, res) => {
        const [r] = await q(sql, [req.params.id ?? String(req.params.handle).toLowerCase(), ...(req.params.id ? [req.session.userId, isAdmin(req.session)] : [])]);
        if (!r?.data) return res.status(404).end();
        res.setHeader('Cache-Control', 'private, max-age=31536000, immutable'); // the address changes with the picture
        res.setHeader('Content-Type', imageType(r.data) || 'application/octet-stream');
        res.end(r.data);
    })];
    const SEEN = 'JOIN feed_characters c ON c.id = i.character_id WHERE c.id = $1 AND (c.status = \'public\' OR c.user_id = $2 OR $3)';
    api.get('/image/:id(\\d{1,15})', ...sendImage(`SELECT i.image AS data FROM feed_images i ${SEEN}`));
    api.get('/thumb/:id(\\d{1,15})', ...sendImage(`SELECT i.thumb AS data FROM feed_images i ${SEEN}`));
    api.get('/avatar/:handle', ...sendImage('SELECT avatar AS data FROM feed_profiles WHERE handle_lc = $1'));

    // ------------------------------------------------------------------ playing, liking, commenting
    route('post', '/characters/:id/play', act, small, async (req) => {
        const me = req.session.userId;
        const c = await visible(req.params.id, req.session);
        const [r] = await q('SELECT card, version, mp FROM feed_characters WHERE id = $1', [c.id]);
        if (String(c.user_id) !== String(me)) {
            await tx(async (run) => {
                const ins = await run('INSERT INTO feed_plays (character_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [c.id, me]);
                if (ins.rowCount) await run('UPDATE feed_characters SET plays = plays + 1 WHERE id = $1', [c.id]);
            });
        }
        return { card: JSON.parse(r.card), version: r.version, multiplayer: r.mp };
    });
    route('post', '/characters/:id/like', act, small, async (req) => {
        const c = await visible(req.params.id, req.session);
        const on = !!req.body?.on;
        return tx(async (run) => {
            const ch = on ? await run('INSERT INTO feed_likes (character_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [c.id, req.session.userId])
                : await run('DELETE FROM feed_likes WHERE character_id = $1 AND user_id = $2', [c.id, req.session.userId]);
            const r = await run('UPDATE feed_characters SET likes = likes + $2 WHERE id = $1 RETURNING likes', [c.id, ch.rowCount ? (on ? 1 : -1) : 0]);
            return { liked: on, likes: r.rows[0].likes };
        });
    });
    route('get', '/characters/:id/comments', read, async (req) => {
        const me = req.session.userId;
        const c = await visible(req.params.id, req.session);
        const before = /^\d{1,15}$/.test(String(req.query.before)) ? String(req.query.before) : null;
        // Newest threads first; replies stay under their comment, oldest first.
        const rows = await q(`WITH roots AS (SELECT id FROM feed_comments WHERE character_id = $1 AND parent_id IS NULL AND ($2::bigint IS NULL OR id < $2) ORDER BY id DESC LIMIT ${PAGE + 1})
            SELECT m.id, m.parent_id, m.user_id, m.body, m.created_at, p.handle, p.display_name, p.avatar_rev, p.avatar IS NOT NULL AS has_avatar, p.starter
            FROM feed_comments m JOIN feed_profiles p ON p.user_id = m.user_id WHERE m.id IN (SELECT id FROM roots) OR m.parent_id IN (SELECT id FROM roots) ORDER BY m.id`, [c.id, before]);
        const out = (r) => ({ id: Number(r.id), text: r.body, when: r.created_at, who: person(r), creator: String(r.user_id) === String(c.user_id), mine: String(r.user_id) === String(me), canDelete: [r.user_id, c.user_id].map(String).includes(String(me)) || isAdmin(req.session) });
        const roots = rows.filter((r) => !r.parent_id).reverse();
        return { more: roots.length > PAGE, items: roots.slice(0, PAGE).map((r) => ({ ...out(r), replies: rows.filter((x) => x.parent_id === r.id).map(out) })) };
    });
    route('post', '/characters/:id/comments', perUser('comment', 10, 60_000), small, async (req) => {
        const me = req.session.userId;
        const c = await visible(req.params.id, req.session);
        await needProfile(me);
        const body = cleanComment(req.body?.text);
        let parent = null;
        if (req.body?.replyTo) {
            const [p] = await q('SELECT id, parent_id FROM feed_comments WHERE id = $1 AND character_id = $2', [idOf(req.body.replyTo), c.id]);
            if (!p) throw fail('That comment was deleted', 404);
            parent = p.parent_id ?? p.id; // one level of replies
        }
        return tx(async (run) => {
            const r = await run('INSERT INTO feed_comments (character_id, user_id, parent_id, body) VALUES ($1,$2,$3,$4) RETURNING id', [c.id, me, parent, body]);
            await run('UPDATE feed_characters SET comments = comments + 1 WHERE id = $1', [c.id]);
            return { id: Number(r.rows[0].id) };
        });
    });
    route('post', '/comments/:id/delete', act, small, async (req) => tx(async (run) => {
        const { rows: [m] } = await run('SELECT m.id, m.user_id, m.character_id, c.user_id AS owner FROM feed_comments m JOIN feed_characters c ON c.id = m.character_id WHERE m.id = $1 FOR UPDATE OF m', [idOf(req.params.id)]);
        if (!m) return;
        if (![m.user_id, m.owner].map(String).includes(String(req.session.userId)) && !isAdmin(req.session)) throw fail('You can only delete your own comments', 403);
        const { rowCount } = await run('DELETE FROM feed_comments WHERE parent_id = $1', [m.id]);
        await run('DELETE FROM feed_comments WHERE id = $1', [m.id]);
        await run('UPDATE feed_characters SET comments = GREATEST(0, comments - $2) WHERE id = $1', [m.character_id, rowCount + 1]);
    }));

    // ------------------------------------------------------------------ publishing
    const values = (c) => [c.name, c.tagline, c.bio, c.genre, c.tags, c.style, c.mature, c.mp, c.cardJson];
    route('post', '/characters', perUser('publish', 20, 3600_000), big, async (req) => {
        const me = req.session.userId;
        await needProfile(me);
        const c = cleanCharacter(req.body);
        const image = picture(req.body.image, LIMITS.image, 'The picture'), thumb = picture(req.body.thumb, LIMITS.thumb, 'The small picture');
        return tx(async (run) => {
            const r = await run('INSERT INTO feed_characters (user_id, name, tagline, bio, genre, tags, style, mature, mp, card) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, version', [me, ...values(c)]);
            await run('INSERT INTO feed_images (character_id, image, thumb) VALUES ($1,$2,$3)', [r.rows[0].id, image, thumb]);
            return { id: Number(r.rows[0].id), version: r.rows[0].version };
        });
    });
    // A new version replaces what's on the feed; likes, comments and plays stay. People who already have the
    // character keep their copy until they choose to update it.
    route('post', '/characters/:id', perUser('publish', 20, 3600_000), big, async (req) => {
        const { id, status } = await owned(req.params.id, req.session.userId);
        if (status === 'removed') throw fail('This character was removed by a moderator', 403);
        const c = cleanCharacter(req.body);
        const image = req.body.image ? picture(req.body.image, LIMITS.image, 'The picture') : null;
        const thumb = image ? picture(req.body.thumb, LIMITS.thumb, 'The small picture') : null;
        return tx(async (run) => {
            const r = await run(`UPDATE feed_characters SET name=$2, tagline=$3, bio=$4, genre=$5, tags=$6, style=$7, mature=$8, mp=$9,
                version = version + CASE WHEN card = $10 AND $11::text = '' AND NOT $12 THEN 0 ELSE 1 END, version_note = $11, image_rev = image_rev + CASE WHEN $12 THEN 1 ELSE 0 END,
                card=$10, status='public', updated_at=now() WHERE id=$1 RETURNING version`, [id, ...values(c), c.versionNote, !!image]);
            if (image) await run('UPDATE feed_images SET image = $2, thumb = $3 WHERE character_id = $1', [id, image, thumb]);
            return { id: Number(id), version: r.rows[0].version };
        });
    });
    route('post', '/characters/:id/status', act, small, async (req) => {
        const { id, status } = await owned(req.params.id, req.session.userId);
        if (status === 'removed') throw fail('This character was removed by a moderator', 403);
        await pool.query('UPDATE feed_characters SET status = $2 WHERE id = $1', [id, req.body?.public ? 'public' : 'unlisted']);
    });
    route('post', '/characters/:id/delete', act, small, async (req) => {
        const { id } = await owned(req.params.id, req.session.userId);
        await pool.query('DELETE FROM feed_characters WHERE id = $1', [id]);
    });

    // ------------------------------------------------------------------ reports (read by the admin account)
    route('post', '/characters/:id/report', perUser('report', 20, 3600_000), small, async (req) => {
        const c = await visible(req.params.id, req.session);
        const reason = String(req.body?.reason || '').replace(/\0/g, '').trim().slice(0, 500);
        if (!reason) throw fail('Say what\'s wrong with it');
        let comment = null;
        if (req.body?.comment) { [comment] = await q('SELECT id FROM feed_comments WHERE id = $1 AND character_id = $2', [idOf(req.body.comment), c.id]); if (!comment) throw fail('That comment was deleted', 404); }
        await pool.query('INSERT INTO feed_reports (user_id, character_id, comment_id, reason) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [req.session.userId, c.id, comment?.id ?? null, reason]);
    });
    const admin = (req) => { if (!isAdmin(req.session)) throw fail('Not found', 404); };
    route('get', '/reports', read, async (req) => {
        admin(req);
        const rows = await q(`SELECT r.id, r.reason, r.created_at, r.comment_id, m.body, c.id AS character_id, c.name, c.status, p.handle FROM feed_reports r JOIN feed_characters c ON c.id = r.character_id
            JOIN feed_profiles p ON p.user_id = c.user_id LEFT JOIN feed_comments m ON m.id = r.comment_id ORDER BY r.id DESC LIMIT 200`, []);
        return { items: rows.map((r) => ({ id: Number(r.id), reason: r.reason, when: r.created_at, comment: r.comment_id ? { id: Number(r.comment_id), text: r.body } : null, character: { id: Number(r.character_id), name: r.name, status: r.status, creator: r.handle } })) };
    });
    route('post', '/characters/:id/moderate', act, small, async (req) => {
        admin(req);
        await pool.query('UPDATE feed_characters SET status = $2 WHERE id = $1', [idOf(req.params.id), req.body?.remove ? 'removed' : 'public']);
    });
    route('post', '/reports/:id/close', act, small, async (req) => { admin(req); await pool.query('DELETE FROM feed_reports WHERE id = $1', [idOf(req.params.id)]); });

    return { routes: api, multiplayerRules };
}
