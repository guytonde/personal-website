-- Metadata schema.
--
-- Read this file as the definitive statement of what the server knows.
-- There is no column here that holds a coordinate, a place name, a member's
-- real name, or any key that could decrypt one. Names and places live inside
-- the encrypted roster blob in R2; keys live on devices.
--
-- Apply locally:   npm run db:migrate:local
-- Apply remotely:  npm run db:migrate

-- --------------------------------------------------------------- identity

CREATE TABLE accounts (
  id            TEXT PRIMARY KEY,
  -- Login handle, not an email. Storing email addresses would create a
  -- breach liability for no functional gain: passkeys do not need one.
  handle        TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  created_at    INTEGER NOT NULL,
  disabled_at   INTEGER
) STRICT;

CREATE TABLE credentials (
  -- base64url credential ID from the authenticator.
  id           TEXT PRIMARY KEY,
  account_id   TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- COSE algorithm: -7 = ES256, -8 = EdDSA, -257 = RS256.
  alg          INTEGER NOT NULL,
  -- SPKI public key, base64url. Public material only — there is no private
  -- key here or anywhere else on the server.
  public_key   TEXT NOT NULL,
  -- Authenticator signature counter. A decrease signals a cloned credential.
  sign_count   INTEGER NOT NULL DEFAULT 0,
  transports   TEXT NOT NULL DEFAULT '[]',
  backed_up    INTEGER NOT NULL DEFAULT 0,
  label        TEXT NOT NULL DEFAULT 'passkey',
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
) STRICT;

CREATE INDEX idx_credentials_account ON credentials(account_id);

-- Short-lived WebAuthn ceremony state. Rows are single-use and expire in
-- minutes; a cron or the next ceremony sweeps them.
CREATE TABLE webauthn_challenges (
  challenge  TEXT PRIMARY KEY,
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('registration', 'authentication')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_challenges_expiry ON webauthn_challenges(expires_at);

-- Sessions are opaque random tokens. Only a SHA-256 of the token is stored,
-- so a dump of this table does not yield usable session cookies.
CREATE TABLE sessions (
  token_hash    TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- JSON array: which halves of the site this session may reach.
  scopes        TEXT NOT NULL DEFAULT '[]',
  user_verified INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  revoked_at    INTEGER,
  -- Coarse client fingerprint for the "your sessions" list. Hashed, because
  -- a full user-agent string is a tracking vector in a breach.
  client_hash   TEXT
) STRICT;

CREATE INDEX idx_sessions_account ON sessions(account_id);
CREATE INDEX idx_sessions_expiry ON sessions(expires_at);

-- ----------------------------------------------------------------- family

CREATE TABLE families (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL REFERENCES accounts(id),
  -- The epoch clients should encrypt under right now.
  current_epoch INTEGER NOT NULL DEFAULT 0,
  -- A rotation that has been allocated but not yet committed. Clients keep
  -- using current_epoch until every device has an envelope for the new one.
  pending_epoch INTEGER,
  created_at    INTEGER NOT NULL,
  -- Retention in days. Enforced by deleting whole hour buckets from R2;
  -- no object is ever read to apply it.
  retention_days INTEGER NOT NULL DEFAULT 30
) STRICT;

CREATE TABLE family_members (
  family_id  TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  joined_at  INTEGER NOT NULL,
  -- Set rather than deleting the row, so a rejoin gets a new epoch and the
  -- audit trail survives.
  removed_at INTEGER,
  PRIMARY KEY (family_id, account_id)
) STRICT;

CREATE INDEX idx_members_account ON family_members(account_id);

CREATE TABLE devices (
  id             TEXT PRIMARY KEY,
  account_id     TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  family_id      TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  -- X25519 public key, raw 32 bytes base64url. Epoch keys are wrapped to this.
  kem_public_key TEXT NOT NULL,
  -- Ed25519 public key. Every uploaded object is verified against it.
  sig_public_key TEXT NOT NULL,
  label          TEXT NOT NULL,
  -- 'device' is a real device; 'recovery' is the virtual device derived from
  -- the account recovery key, which every epoch is also wrapped to.
  kind           TEXT NOT NULL DEFAULT 'device' CHECK (kind IN ('device', 'recovery')),
  enrolled_at    INTEGER NOT NULL,
  revoked_at     INTEGER,
  last_seen_at   INTEGER
) STRICT;

CREATE INDEX idx_devices_family ON devices(family_id, revoked_at);
CREATE INDEX idx_devices_account ON devices(account_id);

-- Pointers to the wrapped epoch keys in R2. The bodies are ciphertext the
-- server cannot open; this table only records that they exist, so a rotation
-- can be checked for completeness before it is committed.
CREATE TABLE epoch_envelopes (
  family_id  TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  epoch      INTEGER NOT NULL,
  device_id  TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (family_id, epoch, device_id)
) STRICT;

-- Index over R2, so the sync manifest is a cheap paginated query rather than
-- a bucket listing. This is the reason D1 is in the architecture at all.
CREATE TABLE vault_objects (
  object_key  TEXT PRIMARY KEY,
  family_id   TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  device_id   TEXT NOT NULL,
  epoch       INTEGER NOT NULL,
  -- Padded size. Reveals only which of seven buckets the plaintext fell into.
  size        INTEGER NOT NULL,
  uploaded_at INTEGER NOT NULL,
  -- Hour bucket from the object key, duplicated for cheap retention sweeps.
  bucket      TEXT NOT NULL
) STRICT;

CREATE INDEX idx_objects_sync ON vault_objects(family_id, uploaded_at);
CREATE INDEX idx_objects_retention ON vault_objects(family_id, bucket);

CREATE TABLE invites (
  id           TEXT PRIMARY KEY,
  family_id    TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  created_by   TEXT NOT NULL REFERENCES accounts(id),
  -- SHA-256 of the invite code. The code itself is shown once and never stored.
  code_hash    TEXT NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  max_uses     INTEGER NOT NULL DEFAULT 1,
  uses         INTEGER NOT NULL DEFAULT 0,
  revoked_at   INTEGER
) STRICT;

CREATE INDEX idx_invites_family ON invites(family_id);

-- ---------------------------------------------------------------- homelab

CREATE TABLE agents (
  id             TEXT PRIMARY KEY,
  label          TEXT NOT NULL,
  -- Ed25519 public key. Snapshots are rejected unless they verify against it.
  sig_public_key TEXT NOT NULL,
  enrolled_at    INTEGER NOT NULL,
  revoked_at     INTEGER,
  last_seen_at   INTEGER
) STRICT;

-- ------------------------------------------------------------------ audit

-- Security-relevant events only. No request bodies, no location data, no
-- anything that would make this table worth stealing.
CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  account_id TEXT,
  action     TEXT NOT NULL,
  subject    TEXT,
  detail     TEXT
) STRICT;

CREATE INDEX idx_audit_at ON audit_log(at);
