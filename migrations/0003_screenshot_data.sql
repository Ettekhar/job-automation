-- Store review screenshots inline in D1 when R2 is not bound.
-- The worker writes a base64 copy (max ~1.4 MB) into data_base64 and serves it
-- from /api/screenshots/:id; R2 remains the preferred store when available.
ALTER TABLE screenshots ADD COLUMN data_base64 TEXT;