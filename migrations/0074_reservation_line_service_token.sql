-- The key for LINE's free notices of a booking made in the mini app (specs/032-line-mini-app).
-- NULL: none was ever asked for. '': there is no usable key, or none any more. Otherwise "<entrance>:<key>", because a key
-- works only with the channel of the entrance that gave it.
ALTER TABLE reservations
ADD COLUMN line_service_token TEXT;
