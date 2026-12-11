-- The workshop's session deck, and whether a facilitator chose the deletion date (docs/architecture.md, "Database").
-- The realtime server mirrors the meta document's client, date, and session into the workshop row; the deletion
-- date follows the workshop date only while nobody has set it by hand.

ALTER TABLE workshops
  ADD COLUMN session text NOT NULL DEFAULT 'current-state'
    CONSTRAINT workshops_session_check CHECK (session IN ('current-state', 'use-cases', 'deep-dive', 'full')),
  ADD COLUMN purge_after_set boolean NOT NULL DEFAULT false;
