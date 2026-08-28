/**
 * Forward-only schema migrations.
 *
 * Each entry runs once, in order, inside a transaction, and `PRAGMA user_version`
 * records how far we have got. There is no down-migration: rolling a schema backwards on
 * a live database is a thing people believe they will do and never do, and pretending
 * otherwise means writing and never testing twice the SQL.
 *
 * Never edit a migration that has shipped. Add another one.
 */

export const MIGRATIONS: readonly string[] = [
  // 1 — users, keys, matches, moves, chat.
  `
  create table users (
    id            text    primary key,
    username      text    not null,
    -- Lowercased, unique across guests and accounts alike. Names are shown side by
    -- side in the lobby, so allowing two of them is allowing impersonation.
    username_key  text    not null unique,
    password_hash text,
    rating_mean   real    not null,
    rating_rd     real    not null,
    rating_vol    real    not null,
    created_at    integer not null,
    seen_at       integer not null
  ) strict;

  -- A user may have several keys: one per device, added by logging in with a password.
  create table user_keys (
    public_key text    primary key,
    user_id    text    not null references users(id),
    created_at integer not null
  ) strict;
  create index user_keys_by_user on user_keys(user_id);

  create table matches (
    id         text    primary key,
    variant    text    not null,          -- json
    player0    text    not null references users(id),
    player1    text    not null references users(id),
    started_at integer not null,
    status     text    not null,
    winner     integer,                   -- player index, null for a draw or a live game
    ended_at   integer
  ) strict;
  create index matches_live   on matches(status) where status = 'playing';
  create index matches_recent on matches(ended_at desc) where ended_at is not null;

  -- The move log is the source of truth for a match: the position, both clocks and the
  -- result are all derived from it. Moves are stored in notation rather than as cell
  -- indices, because an index only means something relative to one board ordering.
  create table moves (
    match_id text    not null references matches(id),
    ply      integer not null,
    san      text    not null,
    at       integer not null,
    primary key (match_id, ply)
  ) strict;

  create table chat (
    id       text    primary key,
    match_id text    not null references matches(id),
    user_id  text    not null references users(id),
    body     text    not null,
    at       integer not null
  ) strict;
  create index chat_by_match on chat(match_id, at);
  `,
];
