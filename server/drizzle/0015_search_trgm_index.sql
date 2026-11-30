-- Phase 6a: make "search my messages" fast on big tables.
-- pg_trgm chops text into 3-letter pieces; the GIN index maps each piece to the rows containing it,
-- so ILIKE '%word%' no longer has to read every message.
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "messages_content_trgm_idx" ON "messages" USING gin ("content" gin_trgm_ops);
