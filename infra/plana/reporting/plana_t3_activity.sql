SELECT
    timestamp,
    event,
    toString(properties.reporting_id) AS reporting_id,
    toString(properties.organization_id) AS organization_id,
    distinct_id AS user_key,
    toString(properties.project_id) AS project_key,
    toString(properties.question_id) AS question_key,
    toString(properties.assessment_id) AS assessment_key,
    toInt(properties.revision) AS revision_number,
    toInt(properties.active_minutes) AS active_minutes,
    toString(properties.new_use_explored) AS new_use_explored,
    toString(properties.municipal_review) AS municipal_review,
    toString(properties.tenant_notified_on) AS tenant_notified_on,
    toString(properties.vacant_since) AS vacant_since,
    toString(properties.lease_signed_on) AS lease_signed_on,
    toString(properties.rent_started_on) AS rent_started_on
FROM events
WHERE properties.source = 'plana_t3'
  AND toInt(properties.schema_version) = 1
  AND match(toString(properties.reporting_id), '^[0-9a-f]{64}$')
  AND match(toString(properties.organization_id), '^[0-9a-f]{64}$')
  AND event IN ('chat_message_sent', 'case_created', 'assessment_saved', 'assessment_outcome_recorded')
