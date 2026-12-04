-- No running Worker writes max_attempts since migration 0036 deployed.
ALTER TABLE opml_import_items DROP COLUMN max_attempts;
