-- Per-user ownership of generated addresses.
--
-- `owner_id` is the Telegram user id of whoever ran /new. Mail to the address
-- is delivered to that user's private chat (plus the admins), and only the
-- owner or an admin can list, disable or re-enable it. Rows created before
-- this migration have no owner, so their mail goes to the admins only.
ALTER TABLE generated_addresses ADD COLUMN owner_id TEXT;

CREATE INDEX IF NOT EXISTS idx_generated_addresses_owner ON generated_addresses (owner_id);
