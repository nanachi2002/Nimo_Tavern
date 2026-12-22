-- NimoTavern database. The server only ever stores:
--   * usernames, salts and hashes of client-derived auth keys
--   * the user's data key, wrapped (encrypted) by keys only the user can derive
--   * opaque encrypted blobs addressed by HMAC ids
-- No emails, no IPs, no user agents, no plaintext content.

CREATE TABLE IF NOT EXISTS users (
    id              BIGSERIAL PRIMARY KEY,
    username        TEXT NOT NULL,
    username_lc     TEXT NOT NULL UNIQUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    kdf             JSONB NOT NULL,
    salt_pw         BYTEA NOT NULL,
    auth_pw_hash    BYTEA NOT NULL,
    salt_rec        BYTEA NOT NULL,
    auth_rec_hash   BYTEA NOT NULL,
    wrapped_pw      TEXT NOT NULL,
    wrapped_rec     TEXT NOT NULL,
    seq             BIGINT NOT NULL DEFAULT 0,
    used_bytes      BIGINT NOT NULL DEFAULT 0,
    quota_bytes     BIGINT NOT NULL DEFAULT 1073741824,
    failed_logins   INT NOT NULL DEFAULT 0,
    locked_until    TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash  BYTEA PRIMARY KEY,
    user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
-- Which site the login was made on: 'main' (the tavern, where extensions may run) or 'play' (play.*, the
-- multiplayer site, which never runs third-party code). Multiplayer only accepts 'play' logins.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'main';

CREATE TABLE IF NOT EXISTS blobs (
    user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    id          TEXT NOT NULL,
    seq         BIGINT NOT NULL,
    size        INT NOT NULL DEFAULT 0,
    data        BYTEA,           -- NULL = tombstone (deleted)
    PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS blobs_user_seq ON blobs(user_id, seq);
ALTER TABLE blobs ALTER COLUMN data SET STORAGE EXTERNAL; -- ciphertext doesn't compress, skip TOAST compression
-- What kind of file a blob is, as labelled by the user's browser: d data, m media, s secrets, c copies (chat backups).
-- Only the nightly backup uses it (it keeps d and unlabelled blobs). It reveals which blobs are pictures, nothing more.
ALTER TABLE blobs ADD COLUMN IF NOT EXISTS kind CHAR(1);

-- Accounts imported from an existing SillyTavern instance, waiting to be claimed on first login.
-- The archive is plaintext SillyTavern data (which the operator already had); it is deleted as
-- soon as the owner's browser has re-encrypted and uploaded it.
-- Aggregate usage counters for the operator's stats panel. Nothing here identifies a user, device or IP:
--   stats_daily   one row per UTC day of plain counters
--   stats_active  how many distinct accounts were active in a day / week / month (a number, not a list)
--   stats_seen    dedupe set for the CURRENT period only: keyed hashes, purged as soon as the period ends
CREATE TABLE IF NOT EXISTS stats_daily (
    day          DATE PRIMARY KEY,
    visitors     INT NOT NULL DEFAULT 0,
    pageviews    INT NOT NULL DEFAULT 0,
    wiki_views   INT NOT NULL DEFAULT 0,
    logins       INT NOT NULL DEFAULT 0,
    signups      INT NOT NULL DEFAULT 0,
    relay_calls  INT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS stats_active (
    kind    CHAR(1) NOT NULL,   -- d | w | m
    period  TEXT NOT NULL,
    n       INT NOT NULL DEFAULT 0,
    PRIMARY KEY (kind, period)
);
CREATE TABLE IF NOT EXISTS stats_seen (
    kind    CHAR(1) NOT NULL,
    period  TEXT NOT NULL,
    h       BYTEA NOT NULL,
    PRIMARY KEY (kind, period, h)
);

CREATE TABLE IF NOT EXISTS legacy_accounts (
    username_lc   TEXT PRIMARY KEY,
    username      TEXT NOT NULL,
    st_salt       TEXT NOT NULL,
    st_hash       TEXT NOT NULL,
    archive       TEXT NOT NULL,
    size          BIGINT NOT NULL DEFAULT 0,
    claimed_user  BIGINT REFERENCES users(id) ON DELETE CASCADE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Multiplayer sessions. The server runs the AI for these, so it can read them while generating; everything with
-- content is sealed at rest (see mp/seal.js): config, personas, avatars, messages. Plain columns hold only ids,
-- counters and the turn state (member ids, round number). Ending a session deletes every row; so does deleting
-- the host's account. Inactive sessions are deleted after 90 days.
ALTER TABLE users ADD COLUMN IF NOT EXISTS mp_invites TEXT NOT NULL DEFAULT 'anyone';
CREATE TABLE IF NOT EXISTS mp_sessions (
    id           UUID PRIMARY KEY,
    host_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    max_players  INT NOT NULL DEFAULT 6,
    rev          BIGINT NOT NULL DEFAULT 0,
    wrapped_key  BYTEA NOT NULL,
    config       BYTEA NOT NULL,   -- sealed: character, world, lorebook, prompts, AI provider + key, sampling
    info         BYTEA NOT NULL,   -- sealed: what members see (title, character name + avatar)
    state        JSONB NOT NULL    -- turn state: member ids and counters only
);
CREATE INDEX IF NOT EXISTS mp_sessions_host ON mp_sessions(host_id);
CREATE TABLE IF NOT EXISTS mp_members (
    session_id   UUID NOT NULL REFERENCES mp_sessions(id) ON DELETE CASCADE,
    user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mid          TEXT NOT NULL,     -- random member id shown to clients (never the account id)
    role         TEXT NOT NULL,     -- host | player
    persona      BYTEA,             -- sealed {name, description}; NULL until the player picks one
    avatar       BYTEA,             -- sealed image
    joined_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (session_id, user_id),
    UNIQUE (session_id, mid)
);
CREATE INDEX IF NOT EXISTS mp_members_user ON mp_members(user_id);
CREATE TABLE IF NOT EXISTS mp_messages (
    session_id   UUID NOT NULL REFERENCES mp_sessions(id) ON DELETE CASCADE,
    id           BIGINT NOT NULL,   -- position in the chat
    rev          BIGINT NOT NULL,   -- session revision of the last change (clients sync by rev)
    data         BYTEA,             -- sealed message; NULL = deleted
    PRIMARY KEY (session_id, id)
);
CREATE INDEX IF NOT EXISTS mp_messages_rev ON mp_messages(session_id, rev);
ALTER TABLE mp_messages ALTER COLUMN data SET STORAGE EXTERNAL;
CREATE TABLE IF NOT EXISTS mp_invites (
    id           BIGSERIAL PRIMARY KEY,
    session_id   UUID NOT NULL REFERENCES mp_sessions(id) ON DELETE CASCADE,
    from_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_id        BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (session_id, to_id)
);
CREATE INDEX IF NOT EXISTS mp_invites_to ON mp_invites(to_id);
CREATE TABLE IF NOT EXISTS mp_notices (
    id           BIGSERIAL PRIMARY KEY,
    user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id   UUID REFERENCES mp_sessions(id) ON DELETE SET NULL,
    kind         TEXT NOT NULL,     -- turn | joined | declined | kicked | ended
    who          TEXT,              -- username the notice is about
    title        BYTEA,             -- sealed session title (kept for "ended" notices after the session is gone)
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    seen         BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS mp_notices_user ON mp_notices(user_id);
CREATE TABLE IF NOT EXISTS mp_blocks (
    user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    blocked_id   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, blocked_id)
);

-- News from the Nimo team, shown on the Account page. Public text written by the operator (as the postgres role);
-- the app only reads it (production grants the app role SELECT only).
CREATE TABLE IF NOT EXISTS announcements (
    id          BIGSERIAL PRIMARY KEY,
    title       TEXT NOT NULL,
    body        TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Character feed. Everything here is PUBLIC on purpose: people publish these characters themselves. Nothing is read
-- from the encrypted storage; the browser sends a copy of the one character its owner chose to publish.
-- Likes, plays and follows are kept per account (to count each person once). What someone looks at isn't: views are
-- anonymous counters, and the taste profile that orders the feed stays in the user's own encrypted settings.
CREATE TABLE IF NOT EXISTS feed_profiles (
    user_id        BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    handle         TEXT NOT NULL,            -- public name, chosen by the user (doesn't have to be the login name)
    handle_lc      TEXT NOT NULL UNIQUE,
    display_name   TEXT NOT NULL,
    bio            TEXT NOT NULL DEFAULT '',
    avatar         BYTEA,
    avatar_rev     INT NOT NULL DEFAULT 0,
    starter        BOOLEAN NOT NULL DEFAULT false,  -- created by the Nimo team to fill the feed (nobody can log in)
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    activity_seen  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS feed_characters (
    id            BIGSERIAL PRIMARY KEY,
    user_id       BIGINT NOT NULL REFERENCES feed_profiles(user_id) ON DELETE CASCADE,
    slug          TEXT,                      -- starter pack only: lets the import run again without duplicates
    status        TEXT NOT NULL DEFAULT 'public',   -- public | unlisted (by its creator) | removed (by a moderator)
    name          TEXT NOT NULL,
    tagline       TEXT NOT NULL,
    bio           TEXT NOT NULL,
    genre         TEXT NOT NULL,
    tags          TEXT[] NOT NULL DEFAULT '{}',
    style         TEXT NOT NULL DEFAULT 'other',
    mature        BOOLEAN NOT NULL DEFAULT false,
    mp            JSONB NOT NULL,            -- multiplayer permission and options
    card          TEXT NOT NULL,             -- the character's definition (JSON), only sent to people who press Play
    version       INT NOT NULL DEFAULT 1,
    version_note  TEXT NOT NULL DEFAULT '',
    image_rev     INT NOT NULL DEFAULT 1,
    views         BIGINT NOT NULL DEFAULT 0,
    skips         BIGINT NOT NULL DEFAULT 0,
    likes         INT NOT NULL DEFAULT 0,
    plays         INT NOT NULL DEFAULT 0,
    comments      INT NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, slug)
);
CREATE INDEX IF NOT EXISTS feed_characters_new ON feed_characters(created_at DESC) WHERE status = 'public';
CREATE INDEX IF NOT EXISTS feed_characters_user ON feed_characters(user_id);
-- Pictures live in their own table so the offsite backup can skip them (nimo/ops/nimo-backup.sh).
CREATE TABLE IF NOT EXISTS feed_images (
    character_id  BIGINT PRIMARY KEY REFERENCES feed_characters(id) ON DELETE CASCADE,
    image         BYTEA NOT NULL,
    thumb         BYTEA NOT NULL
);
ALTER TABLE feed_images ALTER COLUMN image SET STORAGE EXTERNAL;
CREATE TABLE IF NOT EXISTS feed_likes (
    character_id  BIGINT NOT NULL REFERENCES feed_characters(id) ON DELETE CASCADE,
    user_id       BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (character_id, user_id)
);
CREATE INDEX IF NOT EXISTS feed_likes_user ON feed_likes(user_id);
CREATE TABLE IF NOT EXISTS feed_plays (
    character_id  BIGINT NOT NULL REFERENCES feed_characters(id) ON DELETE CASCADE,
    user_id       BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (character_id, user_id)
);
CREATE INDEX IF NOT EXISTS feed_plays_user ON feed_plays(user_id);
CREATE TABLE IF NOT EXISTS feed_follows (
    user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    creator_id  BIGINT NOT NULL REFERENCES feed_profiles(user_id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, creator_id)
);
CREATE INDEX IF NOT EXISTS feed_follows_creator ON feed_follows(creator_id);
CREATE TABLE IF NOT EXISTS feed_comments (
    id            BIGSERIAL PRIMARY KEY,
    character_id  BIGINT NOT NULL REFERENCES feed_characters(id) ON DELETE CASCADE,
    user_id       BIGINT NOT NULL REFERENCES feed_profiles(user_id) ON DELETE CASCADE,
    parent_id     BIGINT REFERENCES feed_comments(id) ON DELETE CASCADE,
    body          TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS feed_comments_character ON feed_comments(character_id, id);
CREATE INDEX IF NOT EXISTS feed_comments_user ON feed_comments(user_id);
CREATE TABLE IF NOT EXISTS feed_reports (
    id            BIGSERIAL PRIMARY KEY,
    user_id       BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    character_id  BIGINT NOT NULL REFERENCES feed_characters(id) ON DELETE CASCADE,
    comment_id    BIGINT REFERENCES feed_comments(id) ON DELETE CASCADE,
    reason        TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS feed_reports_once ON feed_reports(user_id, character_id, COALESCE(comment_id, 0));
