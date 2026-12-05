-- 2026-12-05 (W49): chat_canned_responses — staff canned replies for the
-- unified support inbox. Seeded EMPTY on purpose: canned responses are real
-- staff content, never fabricated defaults.

CREATE TABLE IF NOT EXISTS chat_canned_responses (
  id serial PRIMARY KEY,
  title varchar(128) NOT NULL,
  content text NOT NULL,
  created_by varchar(64),
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ccr_title_idx ON chat_canned_responses (title);
