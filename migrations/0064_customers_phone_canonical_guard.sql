-- Share the compact Japanese phone predicate between both customer write triggers.
-- SQLite length() and GLOB stop at NUL, so check for NUL explicitly.
ALTER TABLE customers ADD COLUMN phone_requires_canonicalization INTEGER
GENERATED ALWAYS AS (
  typeof(phone_normalized) = 'text'
    AND instr(phone_normalized, char(0)) = 0
    AND (
      (phone_normalized GLOB '+81*'
        AND length(phone_normalized) BETWEEN 12 AND 17
        AND substr(phone_normalized, 2) NOT GLOB '*[^0-9]*'
        AND length(ltrim(substr(phone_normalized, 4), '0')) IN (9, 10))
      OR (phone_normalized GLOB '0081*'
        AND length(phone_normalized) BETWEEN 13 AND 16
        AND phone_normalized NOT GLOB '*[^0-9]*'
        AND length(ltrim(substr(phone_normalized, 5), '0')) IN (9, 10))
      OR (phone_normalized GLOB '81*'
        AND length(phone_normalized) BETWEEN 12 AND 16
        AND phone_normalized NOT GLOB '*[^0-9]*'
        AND ltrim(substr(phone_normalized, 3), '0')
          GLOB '[56789]0[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]')
    )
) VIRTUAL;

CREATE TRIGGER trg_customers_phone_canonical_insert
BEFORE INSERT ON customers
WHEN NEW.phone_requires_canonicalization
BEGIN
  SELECT RAISE(ABORT, 'phone_not_canonical');
END;

-- Existing rows stay editable unless the write supplies phone_normalized.
CREATE TRIGGER trg_customers_phone_canonical_update
BEFORE UPDATE OF phone_normalized ON customers
WHEN NEW.phone_requires_canonicalization
BEGIN
  SELECT RAISE(ABORT, 'phone_not_canonical');
END;
