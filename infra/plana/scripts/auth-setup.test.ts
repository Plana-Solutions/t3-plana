import { Memory } from "@alchemy.run/better-auth";
import { assert, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import type { PlanaEmail } from "../src/auth/email.ts";
import * as PlanaAuth from "../src/auth/planaAuth.ts";
import { parseCustomerFlag, setupCustomer, type CustomerSetup } from "./auth-setup.ts";

const BASE_URL = "https://dashboard.plana.test";
const sent: PlanaEmail[] = [];

const testLayer = PlanaAuth.layer({
  baseURL: BASE_URL,
  audience: "https://relay.plana.test",
  sendEmail: (email) => Effect.sync(() => void sent.push(email)),
  sendAccountEvent: () => Effect.void,
  setupToken: Redacted.make("setup-token"),
  secret: Redacted.make("plana-auth-test-secret-with-enough-entropy"),
}).pipe(
  Layer.provide(Memory()),
  Layer.provideMerge(
    Layer.succeed(
      RuntimeContext,
      RuntimeContext.of({
        Type: "worker",
        id: "auth-setup-test",
        env: {},
        get: () => Effect.undefined,
        set: (id) => Effect.succeed(id),
      }),
    ),
  ),
);

const setup = (apply: boolean): CustomerSetup => ({
  apply,
  slug: "genova",
  name: "Genova",
  adminEmail: "anna@genova.test",
  inviterEmail: "noreply@plana.test",
  baseURL: BASE_URL,
  setupToken: Redacted.make("setup-token"),
});

/** Runs the script against the auth handler in place of the deployed Worker. */
const runSetup = Effect.fn("test.runSetup")(function* (apply: boolean) {
  const raw = yield* (yield* PlanaAuth.PlanaAuth).auth;
  return yield* setupCustomer(setup(apply)).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
      raw.handler(new Request(input, init)),
    ),
  );
});

it("parses --customer as slug=Name", () => {
  assert.deepEqual(parseCustomerFlag("genova=Genova AB"), { slug: "genova", name: "Genova AB" });
  assert.isNull(parseCustomerFlag("Genova"));
});

it.layer(testLayer)("auth-setup", (it) => {
  it.effect("writes and sends nothing on a dry run", () =>
    Effect.gen(function* () {
      const result = yield* runSetup(false);
      assert.isNull(result.organizationId);
      assert.equal(sent.length, 0);
    }),
  );

  it.effect("creates the organization and invites the admin as owner, once", () =>
    Effect.gen(function* () {
      const created = yield* runSetup(true);
      assert.isTrue(created.created);
      assert.isTrue(created.invited);
      assert.equal(sent.length, 1);
      assert.equal(sent[0]?.template === "invitation" && sent[0].variables.role, "Ägare");

      const again = yield* runSetup(true);
      assert.equal(again.organizationId, created.organizationId);
      assert.isFalse(again.created);
    }),
  );
});
