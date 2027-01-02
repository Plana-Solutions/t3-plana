-- Existing installations retain the property assignment in their Executor record.
ALTER TABLE plana_provisioning ADD COLUMN template TEXT CHECK (template IS NULL OR json_valid(template));
