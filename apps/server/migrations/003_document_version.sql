-- Every write of a document row gives it a new version (docs/architecture.md, "Persistence"). The realtime server
-- remembers the version it last read or wrote: while the row still has it, the server writes its document as it
-- is, and only when another process wrote the row in between does it merge the two. Versions come from one
-- sequence, so a row that is deleted and written again never repeats a version a server remembers.

CREATE SEQUENCE document_versions;

ALTER TABLE documents ADD COLUMN version bigint NOT NULL DEFAULT nextval('document_versions');

CREATE FUNCTION documents_next_version() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := nextval('document_versions');
  RETURN NEW;
END;
$$;

CREATE TRIGGER documents_version BEFORE UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION documents_next_version();
