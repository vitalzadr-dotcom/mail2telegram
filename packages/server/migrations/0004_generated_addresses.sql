-- Addresses handed out by the bot's /new command.
--
-- Email Routing's catch-all already delivers every address on the domain, so
-- this table is a ledger, not a mailbox list: it records who generated which
-- address, an optional label, and whether the address has been switched off.
-- Mail to a disabled address is rejected in the email handler.
CREATE TABLE IF NOT EXISTS generated_addresses (
    address TEXT PRIMARY KEY,
    label TEXT,
    created_by TEXT,
    chat_id TEXT NOT NULL,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_generated_addresses_created ON generated_addresses (created_at);
