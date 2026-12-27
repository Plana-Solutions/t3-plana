import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keep the expression and predicate identical to listLinkedIssueThreads.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_issue_key_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_type(payload_json, '$.issues[1]') IS NULL
        THEN json_extract(payload_json, '$.issues[0].key')
        ELSE 0
      END
    )
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_array_length(payload_json, '$.issues') END) > 0
  `;
});
