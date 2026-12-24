-- When a device of the operators' app first took each notice (specs/033-app-notices). NULL: none has, so the cron goes on trying.
ALTER TABLE reservations
ADD COLUMN app_request_pushed_at TEXT;

ALTER TABLE reservations
ADD COLUMN app_expiring_pushed_at TEXT;
