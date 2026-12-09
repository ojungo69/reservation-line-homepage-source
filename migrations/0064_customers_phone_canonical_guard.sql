-- Match normalizePhone() in src/admin/shared.ts for compact Japanese numbers.
-- Keep existing rows editable unless the write supplies phone_normalized.
-- SQLite length() and GLOB stop at NUL, so check for NUL explicitly.
CREATE TRIGGER trg_customers_phone_canonical_insert
BEFORE INSERT ON customers
WHEN typeof(NEW.phone_normalized) = 'text'
  AND instr(NEW.phone_normalized, char(0)) = 0
  AND (
    (NEW.phone_normalized GLOB '+81*'
      AND length(NEW.phone_normalized) BETWEEN 12 AND 17
      AND substr(NEW.phone_normalized, 2) NOT GLOB '*[^0-9]*'
      AND length(ltrim(substr(NEW.phone_normalized, 4), '0')) IN (9, 10))
    OR (NEW.phone_normalized GLOB '0081*'
      AND length(NEW.phone_normalized) BETWEEN 13 AND 16
      AND NEW.phone_normalized NOT GLOB '*[^0-9]*'
      AND length(ltrim(substr(NEW.phone_normalized, 5), '0')) IN (9, 10))
    OR (NEW.phone_normalized GLOB '81*'
      AND length(NEW.phone_normalized) BETWEEN 12 AND 16
      AND NEW.phone_normalized NOT GLOB '*[^0-9]*'
      AND ltrim(substr(NEW.phone_normalized, 3), '0')
        GLOB '[56789]0[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]')
  )
BEGIN
  SELECT RAISE(ABORT, 'phone_not_canonical');
END;

CREATE TRIGGER trg_customers_phone_canonical_update
BEFORE UPDATE OF phone_normalized ON customers
WHEN typeof(NEW.phone_normalized) = 'text'
  AND instr(NEW.phone_normalized, char(0)) = 0
  AND (
    (NEW.phone_normalized GLOB '+81*'
      AND length(NEW.phone_normalized) BETWEEN 12 AND 17
      AND substr(NEW.phone_normalized, 2) NOT GLOB '*[^0-9]*'
      AND length(ltrim(substr(NEW.phone_normalized, 4), '0')) IN (9, 10))
    OR (NEW.phone_normalized GLOB '0081*'
      AND length(NEW.phone_normalized) BETWEEN 13 AND 16
      AND NEW.phone_normalized NOT GLOB '*[^0-9]*'
      AND length(ltrim(substr(NEW.phone_normalized, 5), '0')) IN (9, 10))
    OR (NEW.phone_normalized GLOB '81*'
      AND length(NEW.phone_normalized) BETWEEN 12 AND 16
      AND NEW.phone_normalized NOT GLOB '*[^0-9]*'
      AND ltrim(substr(NEW.phone_normalized, 3), '0')
        GLOB '[56789]0[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]')
  )
BEGIN
  SELECT RAISE(ABORT, 'phone_not_canonical');
END;
