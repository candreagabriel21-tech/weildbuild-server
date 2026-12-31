-- WeildBuild database schema (Postgres).
-- Column names are IDENTICAL to the tables the previous version created, so an existing
-- database on a computer keeps working without any data migration. Everything here is
-- idempotent (IF NOT EXISTS) and is applied at every boot by whoever holds the SQL
-- connection (the Laptop Bridge, or the server itself when it connects directly).

CREATE TABLE IF NOT EXISTS users (
  username          text PRIMARY KEY,
  password          text NOT NULL,
  salt              text NOT NULL,
  hash_version      integer NOT NULL DEFAULT 1,
  user_key          text UNIQUE,
  avatar            jsonb NOT NULL DEFAULT '{}'::jsonb,
  description       text NOT NULL DEFAULT '',
  language          text NOT NULL DEFAULT 'en',
  profile_visible   boolean NOT NULL DEFAULT true,
  webuy             integer NOT NULL DEFAULT 0,
  items_owned       text[] NOT NULL DEFAULT '{}',
  friends           text[] NOT NULL DEFAULT '{}',
  friend_requests   text[] NOT NULL DEFAULT '{}',
  sent_requests     text[] NOT NULL DEFAULT '{}',
  blocked_users     text[] NOT NULL DEFAULT '{}',
  admin_role        text NOT NULL DEFAULT 'none',
  banned            jsonb NOT NULL DEFAULT '{"is_banned":false,"reason":""}'::jsonb,
  warnings          integer NOT NULL DEFAULT 0,
  is_guest          boolean NOT NULL DEFAULT false,
  notify_friends    boolean NOT NULL DEFAULT true,
  notify_purchases  boolean NOT NULL DEFAULT true,
  notify_games      boolean NOT NULL DEFAULT true,
  notify_toasts     boolean NOT NULL DEFAULT true,
  notifications     text[] NOT NULL DEFAULT '{}',
  visual_settings   jsonb NOT NULL DEFAULT '{"dark_mode":false,"ui_scale":1,"animations":true,"reduce_motion":false}'::jsonb,
  created           timestamp NOT NULL DEFAULT now(),
  last_login        timestamp NOT NULL DEFAULT now(),
  email             text NOT NULL DEFAULT '',
  unread_messages   integer NOT NULL DEFAULT 0,
  user_id           integer NOT NULL DEFAULT 0,
  messages          jsonb NOT NULL DEFAULT '{}'::jsonb,
  inventory         jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX IF NOT EXISTS users_user_key_idx ON users (user_key);

CREATE TABLE IF NOT EXISTS items (
  id            text PRIMARY KEY,
  display_name  text NOT NULL DEFAULT '',
  item_type     text NOT NULL DEFAULT '',
  price         integer NOT NULL DEFAULT 0,
  description   text NOT NULL DEFAULT '',
  creator       text NOT NULL DEFAULT 'WeildBuild',
  color         text NOT NULL DEFAULT '#888',
  date_created  timestamp NOT NULL DEFAULT now(),
  data          text
);
CREATE INDEX IF NOT EXISTS items_item_type_idx ON items (item_type);

CREATE TABLE IF NOT EXISTS games (
  id           text PRIMARY KEY,
  name         text NOT NULL DEFAULT '',
  description  text NOT NULL DEFAULT '',
  creator      text NOT NULL DEFAULT '',
  plays        integer NOT NULL DEFAULT 0,
  created      timestamp NOT NULL DEFAULT now(),
  last_update  timestamp NOT NULL DEFAULT now(),
  extra_data   jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS games_creator_idx ON games (creator);
CREATE INDEX IF NOT EXISTS games_created_idx ON games (created DESC);

CREATE TABLE IF NOT EXISTS game_worlds (
  game_id    text PRIMARY KEY,
  world      bytea NOT NULL,
  bytes_len  integer NOT NULL DEFAULT 0,
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notifications (
  id           text PRIMARY KEY,
  username     text NOT NULL,
  type         text NOT NULL DEFAULT '',
  title        text NOT NULL DEFAULT '',
  category     text NOT NULL DEFAULT '',
  message      text NOT NULL DEFAULT '',
  game_id      text NOT NULL DEFAULT '',
  instance_id  text NOT NULL DEFAULT '',
  from_user    text NOT NULL DEFAULT '',
  read         boolean NOT NULL DEFAULT false,
  timestamp    timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_username_idx ON notifications (username);
CREATE INDEX IF NOT EXISTS notifications_timestamp_idx ON notifications (timestamp DESC);

CREATE TABLE IF NOT EXISTS sessions (
  token       text PRIMARY KEY,
  username    text NOT NULL,
  created_at  timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_username_idx ON sessions (username);
CREATE INDEX IF NOT EXISTS sessions_created_at_idx ON sessions (created_at);

CREATE TABLE IF NOT EXISTS transaction_logs (
  id               text PRIMARY KEY,
  log_date         timestamp NOT NULL DEFAULT now(),
  timestamp        timestamp NOT NULL DEFAULT now(),
  type             text NOT NULL,
  username         text NOT NULL,
  item_id          text NOT NULL DEFAULT '',
  amount           integer NOT NULL DEFAULT 0,
  balance_before   integer NOT NULL DEFAULT 0,
  balance_after    integer NOT NULL DEFAULT 0,
  description      text NOT NULL DEFAULT '',
  performed_by     text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS transaction_logs_log_date_idx ON transaction_logs (log_date);
CREATE INDEX IF NOT EXISTS transaction_logs_username_idx ON transaction_logs (username);

CREATE TABLE IF NOT EXISTS reports (
  id               text PRIMARY KEY,
  type             text NOT NULL,
  reporter         text NOT NULL DEFAULT '',
  target_type      text NOT NULL DEFAULT '',
  target_id        text NOT NULL DEFAULT '',
  content          text NOT NULL DEFAULT '',
  attachment_key   text,
  status           text NOT NULL DEFAULT 'open',
  created_at       timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reports_status_idx ON reports (status);
CREATE INDEX IF NOT EXISTS reports_created_at_idx ON reports (created_at DESC);

CREATE TABLE IF NOT EXISTS server_settings (
  id                    text PRIMARY KEY,
  client_latest_version text NOT NULL DEFAULT '',
  client_min_version    text NOT NULL DEFAULT '',
  download_windows      text NOT NULL DEFAULT '',
  download_macos        text NOT NULL DEFAULT '',
  download_linux        text NOT NULL DEFAULT '',
  download_android      text NOT NULL DEFAULT '',
  download_web          text NOT NULL DEFAULT '',
  maintenance_mode      boolean NOT NULL DEFAULT false,
  updated_at            timestamp NOT NULL DEFAULT now(),
  updated_by            text NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS vote_ideas (
  id          text PRIMARY KEY,
  title       text NOT NULL DEFAULT '',
  message     text NOT NULL DEFAULT '',
  created_by  text NOT NULL DEFAULT '',
  closed      boolean NOT NULL DEFAULT false,
  stamp       text NOT NULL DEFAULT '',
  stamped_by  text NOT NULL DEFAULT '',
  stamped_at  timestamp,
  open_until  timestamp,
  closed_at   timestamp,
  created_at  timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vote_ideas_created_at_idx ON vote_ideas (created_at DESC);

CREATE TABLE IF NOT EXISTS vote_votes (
  id         text PRIMARY KEY,
  idea_id    text NOT NULL,
  username   text NOT NULL,
  value      integer NOT NULL DEFAULT 0,
  timestamp  timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS vote_votes_idea_id_username_key ON vote_votes (idea_id, username);
CREATE INDEX IF NOT EXISTS vote_votes_idea_id_idx ON vote_votes (idea_id);

-- Kept so rows written by earlier versions can still be cleaned up; the new server does not write to them.
CREATE TABLE IF NOT EXISTS dms (
  id                text PRIMARY KEY,
  "from"            text NOT NULL,
  "to"              text NOT NULL,
  conversation_key  text NOT NULL,
  content           text NOT NULL DEFAULT '',
  timestamp         timestamp NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS messages (
  id          text PRIMARY KEY,
  sender      text NOT NULL,
  content     text NOT NULL DEFAULT '',
  receiver    text NOT NULL DEFAULT 'all',
  timestamp   timestamp NOT NULL DEFAULT now(),
  read        boolean NOT NULL DEFAULT false
);

-- Columns added after the first release (each one is safe to run on an old database).
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_toasts boolean NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS sent_requests text[] NOT NULL DEFAULT '{}';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS title text NOT NULL DEFAULT '';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT '';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS instance_id text NOT NULL DEFAULT '';
ALTER TABLE vote_ideas ADD COLUMN IF NOT EXISTS stamp text NOT NULL DEFAULT '';
ALTER TABLE vote_ideas ADD COLUMN IF NOT EXISTS stamped_by text NOT NULL DEFAULT '';
ALTER TABLE vote_ideas ADD COLUMN IF NOT EXISTS stamped_at timestamp;
ALTER TABLE vote_ideas ADD COLUMN IF NOT EXISTS open_until timestamp;
ALTER TABLE vote_ideas ADD COLUMN IF NOT EXISTS closed_at timestamp;
