-- An empty view lets both customer write triggers use the same predicate.
CREATE VIEW customer_phone_canonical_check AS
SELECT CAST(NULL AS TEXT) AS phone_normalized WHERE 0;

-- Match normalizePhone() in src/admin/shared.ts for compact Japanese numbers.
-- SQLite length() and GLOB stop at NUL, so check for NUL explicitly.
CREATE TRIGGER trg_customer_phone_canonical_check
INSTEAD OF INSERT ON customer_phone_canonical_check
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

CREATE TRIGGER trg_customers_phone_canonical_insert
BEFORE INSERT ON customers
BEGIN
  INSERT INTO customer_phone_canonical_check (phone_normalized) VALUES (NEW.phone_normalized);
END;

-- Existing rows stay editable unless the write supplies phone_normalized.
CREATE TRIGGER trg_customers_phone_canonical_update
BEFORE UPDATE OF phone_normalized ON customers
BEGIN
  INSERT INTO customer_phone_canonical_check (phone_normalized) VALUES (NEW.phone_normalized);
END;
