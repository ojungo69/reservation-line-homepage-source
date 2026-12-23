-- One row per device of the operators' app. Access lets the device's own service token through; this row says whose
-- device it is and which key must have signed the request. A device only moves forward: waiting for its key, key
-- received, paired, stopped. Only a paired device that is not stopped may do anything. Single digits of rows, so
-- no index beyond the unique ones.
CREATE TABLE app_devices (
  id TEXT NOT NULL PRIMARY KEY,
  admin_user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  -- The common_name Access puts in its assertion. The token has a second ID, which is the one that deletes it.
  access_client_id TEXT NOT NULL UNIQUE CHECK (length(access_client_id) BETWEEN 1 AND 128 AND instr(access_client_id, char(0)) = 0),
  access_token_id TEXT NOT NULL UNIQUE CHECK (length(access_token_id) BETWEEN 1 AND 64 AND instr(access_token_id, char(0)) = 0),
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 60 AND instr(label, char(0)) = 0),
  pair_code_hash TEXT NOT NULL UNIQUE CHECK (length(pair_code_hash) = 64 AND pair_code_hash NOT GLOB '*[^0-9a-f]*'),
  pair_expires_at TEXT NOT NULL,
  -- X9.63 point, base64url without padding.
  public_key TEXT UNIQUE CHECK (length(public_key) = 87 AND public_key NOT GLOB '*[^A-Za-z0-9_-]*'),
  model TEXT CHECK (length(model) <= 60),
  app_version TEXT CHECK (length(app_version) <= 60),
  app_expires_at TEXT,
  push_token TEXT CHECK (length(push_token) BETWEEN 1 AND 200 AND push_token NOT GLOB '*[^0-9a-f]*'),
  push_environment TEXT CHECK (push_environment IN ('production', 'sandbox')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  paired_at TEXT,
  last_seen_at TEXT,
  stopped_at TEXT,
  CHECK (paired_at IS NULL OR public_key IS NOT NULL),
  CHECK ((push_token IS NULL) = (push_environment IS NULL)),
  CHECK (stopped_at IS NULL OR push_token IS NULL)
);

CREATE TRIGGER trg_app_devices_owner
BEFORE INSERT ON app_devices
BEGIN
  SELECT RAISE(ABORT, 'app_device_owner') WHERE NOT EXISTS (
    SELECT 1 FROM admin_users
    WHERE id = NEW.admin_user_id AND active = 1 AND is_service_token = 0 AND role = 'system_admin'
  );
END;

-- Whoever holds a write path to this table still cannot swap a key, move a device to another person or restart it.
CREATE TRIGGER trg_app_devices_forward_only
BEFORE UPDATE ON app_devices
WHEN NEW.id IS NOT OLD.id OR NEW.admin_user_id IS NOT OLD.admin_user_id
  OR NEW.access_client_id IS NOT OLD.access_client_id OR NEW.access_token_id IS NOT OLD.access_token_id
  OR NEW.pair_code_hash IS NOT OLD.pair_code_hash OR NEW.pair_expires_at IS NOT OLD.pair_expires_at
  OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.public_key IS NOT NULL AND NEW.public_key IS NOT OLD.public_key)
  OR (OLD.paired_at IS NOT NULL AND NEW.paired_at IS NOT OLD.paired_at)
  -- First the key, then a person's word that it is the right one, while the code was still good.
  OR (OLD.paired_at IS NULL AND NEW.paired_at IS NOT NULL AND (
    OLD.public_key IS NULL OR julianday(NEW.paired_at) IS NULL OR julianday(NEW.paired_at) > julianday(OLD.pair_expires_at)
  ))
  OR (OLD.stopped_at IS NOT NULL AND (
    NEW.stopped_at IS NOT OLD.stopped_at OR NEW.public_key IS NOT OLD.public_key OR NEW.paired_at IS NOT OLD.paired_at OR NEW.push_token IS NOT NULL
  ))
BEGIN
  SELECT RAISE(ABORT, 'app_device_forward_only');
END;

-- Turning a person off, or changing what they may do, stops every device of theirs for good.
CREATE TRIGGER trg_admin_users_stop_app_devices
AFTER UPDATE OF active, role, is_service_token ON admin_users
WHEN NEW.active IS NOT 1 OR NEW.role IS NOT OLD.role OR NEW.is_service_token IS NOT OLD.is_service_token
BEGIN
  UPDATE app_devices
  SET stopped_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      push_token = NULL,
      push_environment = NULL,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE admin_user_id = NEW.id AND stopped_at IS NULL;
END;
