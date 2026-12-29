import * as Credentials from "@distilled.cloud/cloudflare/Credentials";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Redacted from "effect/Redacted";
import { promoteDevPolicy } from "./policyRollout.ts";

it.effect("only promotes a healthy staging candidate newer than the live deployment", () =>
  Effect.gen(function* () {
    const scriptName = "plana-policy-api-dev";
    const versionId = "12345678-0000-0000-0000-000000000000";
    const preview = "https://plana-policy-api-dev.example.workers.dev";
    const input = { accountId: "test", scriptName, versionId, urls: [preview] };
    const writes: unknown[] = [];
    const run = ({
      status = 401,
      liveDate = "2026-12-28T09:00:00Z",
      latest = versionId,
      active = "old",
    } = {}) =>
      promoteDevPolicy(input).pipe(
        Effect.provide([
          Credentials.fromApiToken({ apiToken: Redacted.make("test") }),
          FetchHttpClient.layer,
        ]),
        Effect.provideService(FetchHttpClient.Fetch, async (url, init) => {
          const request = new Request(url, init);
          const { origin, pathname } = new URL(request.url);
          if (origin === preview) {
            assert.isFalse(request.headers.has("authorization"));
            assert.equal(
              request.headers.get("cloudflare-workers-version-overrides"),
              `${scriptName}="${versionId}"`,
            );
            const headers = { "x-plana-version": versionId };
            return pathname === "/health"
              ? Response.json({ ok: true }, { headers })
              : Response.json({ error: "Unauthorized" }, { status, headers });
          }
          const api = (result: unknown) =>
            Response.json({ success: true, errors: [], messages: [], result });
          if (pathname.endsWith("/versions"))
            return api({
              items: [{ id: latest, metadata: { created_on: "2026-12-28T10:00:00Z" } }],
            });
          const deployment = {
            id: "deployment",
            created_on: liveDate,
            source: "api",
            strategy: "percentage",
            versions: [{ version_id: active, percentage: 100 }],
          };
          if (request.method === "GET") return api({ deployments: [deployment] });
          writes.push(await request.json());
          return api(deployment);
        }),
      );
    const afterUpload = "2026-12-28T11:00:00Z";

    assert.isTrue(Exit.isFailure(yield* Effect.exit(run({ latest: "newer" }))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(run({ liveDate: afterUpload }))));
    yield* run({ liveDate: afterUpload, active: versionId });
    assert.isEmpty(writes);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(run({ status: 400 }))));
    assert.lengthOf(writes, 1);
    assert.deepInclude(writes[0], {
      versions: [
        { version_id: "old", percentage: 100 },
        { version_id: versionId, percentage: 0 },
      ],
    });
    writes.length = 0;
    yield* run();
    assert.lengthOf(writes, 2);
    assert.deepInclude(writes[1], { versions: [{ version_id: versionId, percentage: 100 }] });
  }),
);
