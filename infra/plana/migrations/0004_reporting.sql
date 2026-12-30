ALTER TABLE plana_provisioning ADD COLUMN reporting_id TEXT;
ALTER TABLE plana_provisioning ADD COLUMN outcome_profile TEXT NOT NULL DEFAULT 'standard'
  CHECK (outcome_profile IN ('standard', 'property'));
CREATE UNIQUE INDEX plana_reporting_owner ON plana_provisioning(reporting_id);
