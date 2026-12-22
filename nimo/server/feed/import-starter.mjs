// Puts a starter pack (nimo/server/feed/STARTER_FORMAT.md) on the feed.
//   node nimo/server/feed/import-starter.mjs <folder> [--dry-run]
// Needs DATABASE_URL, like the server. --dry-run only checks the pack and doesn't need a database.
// Running it again updates the same characters. Nothing else in the database is touched.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cleanProfile, cleanCharacter, checkImage, LIMITS } from '../../shared/feed-format.js';

const dry = process.argv.includes('--dry-run');
const dir = process.argv.slice(2).find((a) => !a.startsWith('--'));
if (!dir) { console.error('usage: import-starter.mjs <folder> [--dry-run]'); process.exit(1); }
const root = fs.realpathSync(dir);
const pack = JSON.parse(fs.readFileSync(path.join(root, 'pack.json'), 'utf8'));
if (pack.format !== 'nimo-feed-starter/1') { console.error('pack.json: unknown format'); process.exit(1); }

const problems = [];
const attempt = (label, fn) => { try { return fn(); } catch (e) { problems.push(`${label}: ${e.message}`); return null; } };
function file(rel, max, label) {
    const full = path.resolve(root, String(rel || ''));
    if (!full.startsWith(root + path.sep)) throw new Error(`${label}: the file must be inside the pack`);
    return checkImage(fs.readFileSync(full), max, label);
}
const creators = (pack.creators || []).map((c) => attempt(`creator ${c.handle}`, () => ({ ...cleanProfile(c), avatar: c.avatar ? file(c.avatar, LIMITS.avatar, 'avatar') : null }))).filter(Boolean);
const known = new Set(creators.map((c) => c.handle.toLowerCase()));
const slugs = new Set();
const characters = (pack.characters || []).map((c) => attempt(`character ${c.slug}`, () => {
    if (!/^[a-z0-9-]{1,60}$/.test(c.slug || '')) throw new Error('bad slug');
    if (slugs.has(c.slug)) throw new Error('slug used twice');
    slugs.add(c.slug);
    if (!known.has(String(c.creator || '').toLowerCase())) throw new Error(`unknown creator ${c.creator}`);
    if (c.mature) throw new Error('starter characters can\'t be mature');
    return { ...cleanCharacter(c), slug: c.slug, creator: c.creator.toLowerCase(), image: file(c.image, LIMITS.image, 'image'), thumb: file(c.thumb, LIMITS.thumb, 'thumb') };
})).filter(Boolean);
if (known.size !== (pack.creators || []).length && !problems.length) problems.push('two creators have the same handle');
if (problems.length) { console.error(`${problems.length} problem(s), nothing imported:\n  ` + problems.join('\n  ')); process.exit(1); }
console.log(`pack is valid: ${creators.length} creators, ${characters.length} characters`);
if (dry) process.exit(0);

const { default: pg } = await import('pg');
const client = new pg.Client({ connectionString: process.env.DATABASE_URL || 'postgres:///nimotavern' });
await client.connect();
try {
    await client.query('BEGIN');
    const ids = new Map();
    for (const c of creators) {
        const lc = c.handle.toLowerCase();
        const { rows: [old] } = await client.query('SELECT user_id, starter FROM feed_profiles WHERE handle_lc = $1', [lc]);
        if (old && !old.starter) throw new Error(`the name ${c.handle} belongs to a real user, rename that creator`);
        let id = old?.user_id;
        if (!id) {
            // An account nobody can log in to: random hashes that match no password or recovery phrase.
            const rnd = (n) => crypto.randomBytes(n);
            const { rows: [u] } = await client.query(`INSERT INTO users (username, username_lc, kdf, salt_pw, auth_pw_hash, salt_rec, auth_rec_hash, wrapped_pw, wrapped_rec, quota_bytes)
                VALUES ($1,$2,'{"alg":"argon2id","m":65536,"t":3,"p":1}',$3,$4,$5,$6,'','',0) ON CONFLICT (username_lc) DO NOTHING RETURNING id`, [c.handle, lc, rnd(16), rnd(32), rnd(16), rnd(32)]);
            if (!u) throw new Error(`the username ${c.handle} is taken by a real user, rename that creator`);
            id = u.id;
        }
        await client.query(`INSERT INTO feed_profiles (user_id, handle, handle_lc, display_name, bio, avatar, starter) VALUES ($1,$2,$3,$4,$5,$6,true)
            ON CONFLICT (user_id) DO UPDATE SET display_name = $4, bio = $5, avatar = $6, avatar_rev = feed_profiles.avatar_rev + 1`, [id, c.handle, lc, c.displayName, c.bio, c.avatar]);
        ids.set(lc, id);
    }
    let added = 0;
    for (const c of characters) {
        const { rows: [r] } = await client.query(`INSERT INTO feed_characters (user_id, slug, name, tagline, bio, genre, tags, style, mp, card) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
            ON CONFLICT (user_id, slug) DO UPDATE SET name=$3, tagline=$4, bio=$5, genre=$6, tags=$7, style=$8, mp=$9,
              version = feed_characters.version + CASE WHEN feed_characters.card = $10 THEN 0 ELSE 1 END, card=$10, image_rev = feed_characters.image_rev + 1, updated_at = now()
            RETURNING id, (xmax = 0) AS added`, [ids.get(c.creator), c.slug, c.name, c.tagline, c.bio, c.genre, c.tags, c.style, c.mp, c.cardJson]);
        await client.query('INSERT INTO feed_images (character_id, image, thumb) VALUES ($1,$2,$3) ON CONFLICT (character_id) DO UPDATE SET image = $2, thumb = $3', [r.id, c.image, c.thumb]);
        if (r.added) added++;
    }
    await client.query('COMMIT');
    console.log(`done: ${added} new characters, ${characters.length - added} updated`);
} catch (e) { await client.query('ROLLBACK'); console.error('nothing imported:', e.message); process.exitCode = 1; } finally { await client.end(); }
