SELECT
    reporting_id,
    organization_id,
    run_key,
    latest.1 AS timestamp,
    latest.2 AS project_key,
    latest.3 AS result,
    latest.4 AS elapsed_ms,
    latest.5 AS usd,
    latest.6 AS question_key
FROM (
    SELECT
        toString(properties.reporting_id) AS reporting_id,
        toString(properties.organization_id) AS organization_id,
        toString(properties.run_id) AS run_key,
        argMax(tuple(
            timestamp,
            toString(properties.project_id),
            event,
            toFloat(properties.durationMs),
            if(properties.cost_source = 'estimated', toFloat(properties.estimated_cost_usd), null),
            toString(properties.question_id)
        ), timestamp) AS latest
    FROM events
    WHERE properties.source = 'plana_t3'
      AND toInt(properties.schema_version) = 1
      AND match(toString(properties.reporting_id), '^[0-9a-f]{64}$')
      AND match(toString(properties.organization_id), '^[0-9a-f]{64}$')
      AND event IN ('chat_reply_completed', 'chat_reply_incomplete')
      AND properties.cost_scope = 'main_agent'
      AND notEmpty(toString(properties.run_id))
    GROUP BY reporting_id, organization_id, run_key
)
