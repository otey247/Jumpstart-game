-- Ground Truth live: initial schema (docs/architecture.md, "Database").
-- Applied by the migration runner inside a transaction; schema_migrations is created by the runner itself.

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL CHECK (email <> '' AND length(email) <= 320),
  name          text NOT NULL CHECK (length(name) <= 500),
  oidc_issuer   text,
  oidc_subject  text,
  is_admin      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz,
  CONSTRAINT users_oidc_identity_complete CHECK ((oidc_issuer IS NULL) = (oidc_subject IS NULL)),
  CONSTRAINT users_oidc_identity_key UNIQUE (oidc_issuer, oidc_subject)
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE workshops (
  id          text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  title       text NOT NULL DEFAULT '' CHECK (length(title) <= 500),
  date        date NOT NULL,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by  uuid REFERENCES users ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  purge_after timestamptz NOT NULL
);
-- Retention scans by purge date every hour.
CREATE INDEX workshops_purge_after_idx ON workshops (purge_after);

CREATE TABLE workshop_tables (
  workshop_id text NOT NULL REFERENCES workshops ON DELETE CASCADE,
  id          text NOT NULL CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 500),
  position    int NOT NULL CHECK (position >= 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workshop_id, id),
  -- Deferred so a reorder can renumber every table inside one transaction.
  CONSTRAINT workshop_tables_position_key UNIQUE (workshop_id, position) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE workshop_members (
  workshop_id text NOT NULL REFERENCES workshops ON DELETE CASCADE,
  -- Stored lower case, so the primary key is case-insensitive.
  email       text NOT NULL CHECK (email <> '' AND email = lower(email) AND length(email) <= 320),
  -- Null until the person signs in for the first time; bound by email then.
  user_id     uuid REFERENCES users ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('facilitator', 'scribe')),
  table_ids   text[] NOT NULL DEFAULT '{}',
  added_by    uuid REFERENCES users ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workshop_id, email)
);
CREATE INDEX workshop_members_user_idx ON workshop_members (user_id);
CREATE INDEX workshop_members_pending_email_idx ON workshop_members (email) WHERE user_id IS NULL;

CREATE TABLE join_codes (
  id          text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  workshop_id text NOT NULL REFERENCES workshops ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('room', 'scribe')),
  table_id    text,
  code_hmac   bytea NOT NULL UNIQUE CHECK (length(code_hmac) = 32),
  code_enc    bytea NOT NULL,
  label       text CHECK (length(label) <= 500),
  expires_at  timestamptz NOT NULL,
  max_uses    int CHECK (max_uses > 0),
  uses        int NOT NULL DEFAULT 0 CHECK (uses >= 0),
  revoked_at  timestamptz,
  created_by  uuid REFERENCES users ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- A scribe code belongs to exactly one table; a room code to none.
  CONSTRAINT join_codes_table_matches_kind CHECK ((kind = 'scribe') = (table_id IS NOT NULL)),
  -- Deleting a table deletes its scribe codes, and through them the guest sessions created with them.
  CONSTRAINT join_codes_table_fkey FOREIGN KEY (workshop_id, table_id)
    REFERENCES workshop_tables (workshop_id, id) ON DELETE CASCADE
);
CREATE INDEX join_codes_workshop_idx ON join_codes (workshop_id);
CREATE INDEX join_codes_expires_idx ON join_codes (expires_at);

CREATE TABLE sessions (
  -- SHA-256 of the cookie token. The token itself is never stored.
  id_hash      bytea PRIMARY KEY CHECK (length(id_hash) = 32),
  kind         text NOT NULL CHECK (kind IN ('staff', 'guest')),
  user_id      uuid REFERENCES users ON DELETE CASCADE,
  workshop_id  text REFERENCES workshops ON DELETE CASCADE,
  role         text CHECK (role IN ('scribe', 'participant')),
  table_id     text,
  display_name text CHECK (length(display_name) <= 500),
  join_code_id text REFERENCES join_codes ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  CONSTRAINT sessions_shape CHECK (
    (kind = 'staff' AND user_id IS NOT NULL AND workshop_id IS NULL AND role IS NULL
      AND table_id IS NULL AND display_name IS NULL AND join_code_id IS NULL)
    OR
    (kind = 'guest' AND user_id IS NULL AND workshop_id IS NOT NULL AND role IS NOT NULL
      AND display_name IS NOT NULL AND join_code_id IS NOT NULL
      AND (role = 'participant' OR table_id IS NOT NULL))
  )
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_workshop_idx ON sessions (workshop_id);
CREATE INDEX sessions_join_code_idx ON sessions (join_code_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE documents (
  name        text PRIMARY KEY CHECK (length(name) <= 200),
  workshop_id text NOT NULL REFERENCES workshops ON DELETE CASCADE,
  state       bytea NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX documents_workshop_idx ON documents (workshop_id);

-- No foreign key on workshop_id: the record of a deletion or purge outlives the workshop.
CREATE TABLE audit_events (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  workshop_id text,
  actor_kind  text CHECK (actor_kind IN ('staff', 'guest', 'system')),
  actor_id    text,
  actor_label text,
  action      text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(detail) = 'object')
);
CREATE INDEX audit_events_workshop_idx ON audit_events (workshop_id, id DESC);
CREATE INDEX audit_events_at_idx ON audit_events (at);
