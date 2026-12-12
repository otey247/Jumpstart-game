-- What each stored document holds, kept with its state (docs/architecture.md, "Workshop bounds"): its cost, its
-- notes, and the bytes they take up in a backup. A workshop's totals add up its rows without reading their states.
-- A row written before this migration has none until it is written again, and is counted from its state.

ALTER TABLE documents
  ADD COLUMN cost double precision CHECK (cost >= 0),
  ADD COLUMN notes integer CHECK (notes >= 0),
  ADD COLUMN note_bytes bigint CHECK (note_bytes >= 0);
