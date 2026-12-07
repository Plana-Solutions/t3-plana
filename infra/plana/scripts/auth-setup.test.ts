import { Memory } from "@alchemy.run/better-auth";
import { assert, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import type { PlanaEmail } from "../src/auth/email.ts";
import * as PlanaAuth from "../src/auth/planaAuth.ts";
import { setupCustomer, type CustomerSetup } from "./auth-setup.ts";

const sent: PlanaEmail[] = [];
const sendEmail: CustomerSetup["sendEmail"] = (email) => Effect.sync(() => void sent.push(email));

const settings: PlanaAuth.PlanaAuthSettings = {
  baseURL: "https://dashboard.plana.test",
  audience: "https://relay.plana.test",
  sendEmail,
  secret: Redacted.make("plana-auth-test-secret-with-enough-entropy"),
};

const testLayer = PlanaAuth.layer(settings).pipe(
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
  adminEmail: "Anna@Genova.test",
  inviter: { name: "Plana", email: "noreply@plana.test" },
  sendEmail,
  baseURL: "https://dashboard.plana.test",
});

const organizationCount = Effect.gen(function* () {
  const raw = yield* (yield* PlanaAuth.PlanaAuth).auth;
  const context = yield* Effect.promise(() => raw.$context);
  return (yield* Effect.promise(() => context.adapter.findMany({ model: "organization" }))).length;
});

it.layer(testLayer)("auth-setup", (it) => {
  it.effect("writes and sends nothing without --apply", () =>
    Effect.gen(function* () {
      yield* setupCustomer(setup(false));
      assert.equal(yield* organizationCount, 0);
      assert.equal(sent.length, 0);
    }),
  );

  it.effect(
    "creates the organization, invites the admin, and resends until they set a password",
    () =>
      Effect.gen(function* () {
        yield* setupCustomer(setup(true));
        assert.equal(yield* organizationCount, 1);
        assert.equal(sent.length, 1);
        assert.equal(sent[0]?.to, "anna@genova.test");
        assert.equal(sent[0]?.template === "invitation" && sent[0].variables.role, "Ägare");

        yield* setupCustomer(setup(true));
        assert.equal(yield* organizationCount, 1);
        assert.equal(sent.length, 2);

        const raw = yield* (yield* PlanaAuth.PlanaAuth).auth;
        const context = yield* Effect.promise(() => raw.$context);
        const found = yield* Effect.promise(() =>
          context.internalAdapter.findUserByEmail("anna@genova.test"),
        );
        assert.isNotNull(found);
        yield* Effect.promise(() =>
          context.internalAdapter.createAccount({
            userId: found!.user.id,
            providerId: "credential",
            accountId: found!.user.id,
            password: "hashed",
          }),
        );
        yield* setupCustomer(setup(true));
        assert.equal(sent.length, 2);
      }),
  );
});
