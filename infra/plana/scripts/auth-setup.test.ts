import { Memory } from "@alchemy.run/better-auth";
import { assert, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import {
  selectTemplate,
  reportingIdFor,
  type ProvisioningSelection,
} from "../src/provisioning/model.ts";
import type { PlanaEmail } from "../src/auth/email.ts";
import * as PlanaAuth from "../src/auth/planaAuth.ts";
import { parseCustomerFlag, setupCustomer, type CustomerSetup } from "./auth-setup.ts";

const BASE_URL = "https://dashboard.plana.test";
const sent: PlanaEmail[] = [];

const connected = new Set<string>();
const verified = new Set<string>();
const templates = {
  property: { source: "property", commit: "p1" },
  municipality: { source: "municipality", commit: "m1" },
};
const started = new Map<string, ProvisioningSelection>();
const submittedConsent: Array<{ orgId: string; callback: string }> = [];
const testLayer = PlanaAuth.layer({
  baseURL: BASE_URL,
  audience: "https://relay.plana.test",
  setup: {
    stage: "dev",
    municipalityEnabled: true,
    files: () => true,
    executor: (id) => connected.has(id),
    email: true,
    provisioning: async (id, action, consentCallback, selection) => {
      if (action === "start" && !started.has(id)) started.set(id, selection ?? {});
      const current = started.get(id);
      if (action === "consent" && consentCallback) {
        submittedConsent.push({ orgId: id, callback: consentCallback });
        verified.add(id);
      }
      return verified.has(id)
        ? {
            step: "ready",
            generation: 1,
            template: selectTemplate(templates, current?.municipalityCode),
            reportingId: current?.reportingId ?? null,
            outcomeProfile: current?.outcomeProfile ?? "standard",
            blocked: null,
            verifiedAt: 1,
            storage: null,
            executor: null,
            consentUrl: null,
          }
        : started.has(id)
          ? {
              step: "verify",
              generation: 1,
              template: selectTemplate(templates, current?.municipalityCode),
              reportingId: current?.reportingId ?? null,
              outcomeProfile: current?.outcomeProfile ?? "standard",
              blocked: "consent",
              verifiedAt: null,
              storage: null,
              executor: null,
              consentUrl:
                "https://executor-next.planasolutions.ai/api/auth/oauth2/authorize?state=test",
            }
          : null;
    },
  },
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
  stage: "dev",
  baseURL: BASE_URL,
  setupToken: Redacted.make("setup-token"),
});

/** Runs the script against the auth handler in place of the deployed Worker. */
const runSetup = Effect.fn("test.runSetup")(function* (
  apply: boolean,
  options: Partial<CustomerSetup> = {},
) {
  const raw = yield* (yield* PlanaAuth.PlanaAuth).auth;
  return yield* setupCustomer({ ...setup(apply), ...options }).pipe(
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

  it.effect("pins a municipal selection, preserves leading zeros and rejects reassignment", () =>
    Effect.gen(function* () {
      const company = { slug: "municipal-dev", name: "Municipal Dev" };
      const start = { ...company, action: "start-municipality" as const, municipalityCode: "0181" };
      const dry = yield* runSetup(false, start);
      assert.isNull(dry.organizationId);
      assert.equal(dry.baseApp, "municipality");
      assert.isTrue(
        yield* Effect.isFailure(runSetup(true, { ...company, action: "start-municipality" })),
      );
      assert.isTrue(yield* Effect.isFailure(runSetup(true, { ...start, municipalityCode: "181" })));
      assert.isTrue(yield* Effect.isFailure(runSetup(true, { ...start, action: "start" })));
      const created = yield* runSetup(true, start);
      assert.isTrue(created.created);
      const organizationId = created.organizationId!;
      assert.deepEqual(created.progress?.template, {
        kind: "municipality",
        source: "municipality",
        commit: "m1",
        municipalityCode: "0181",
      });
      assert.isFalse((yield* runSetup(true, { ...start, organizationId })).created);
      assert.isTrue(
        yield* Effect.isFailure(
          runSetup(true, { ...start, organizationId, municipalityCode: "0180" }),
        ),
      );
      assert.isTrue(
        yield* Effect.isFailure(runSetup(true, { ...company, organizationId, action: "start" })),
      );
      const status = yield* runSetup(false, { ...company, organizationId, action: "status" });
      assert.deepEqual(status.progress?.template, created.progress?.template);
      assert.isNull(selectTemplate({ ...templates, municipality: null }, "0181"));
      assert.isNull(selectTemplate({ ...templates, municipality: templates.property }, "0181"));
    }),
  );

  it.effect("pins mutations and never combines a workflow transition with an invitation", () =>
    Effect.gen(function* () {
      const identity = { slug: "fresh", name: "Fresh" };
      const before = sent.length;
      const reportKey = "22c74704-93bc-4153-9bf1-496dd7daec8d";
      const created = yield* runSetup(true, {
        ...identity,
        action: "start",
        reportKey,
        outcomeProfile: "property",
      });
      assert.equal(created.progress?.outcomeProfile, "property");
      assert.equal(created.baseApp, "property");
      assert.equal(created.progress?.reportingId, reportingIdFor("dev", identity.slug, reportKey));
      assert.notEqual(
        created.progress?.reportingId,
        reportingIdFor("prod", identity.slug, reportKey),
      );
      assert.notEqual(created.progress?.reportingId, reportingIdFor("dev", "other", reportKey));
      assert.isTrue(created.created);
      assert.equal(created.progress?.blocked, "consent");
      const organizationId = created.organizationId!;
      const duplicate = yield* runSetup(true, { ...identity, action: "start" });
      assert.equal(duplicate.organizationId, organizationId);
      assert.isFalse(duplicate.created);
      assert.equal(duplicate.progress?.reportingId, created.progress?.reportingId);
      assert.isTrue(
        yield* Effect.isFailure(
          runSetup(true, {
            ...identity,
            organizationId,
            action: "resume",
            outcomeProfile: "property",
          }),
        ),
      );
      const invitation = {
        action: "invite",
        adminEmail: "one@fresh.test",
        inviterEmail: "sender@plana.test",
      } as const;
      for (const action of ["resume", "verify", "consent"] as const) {
        assert.isTrue(yield* Effect.isFailure(runSetup(true, { ...identity, action })));
        assert.isTrue(
          yield* Effect.isFailure(
            runSetup(true, { ...identity, organizationId, invitation, action }),
          ),
        );
      }
      assert.isTrue(
        yield* Effect.isFailure(runSetup(true, { ...identity, organizationId, action: "consent" })),
      );
      assert.isTrue(
        yield* Effect.isFailure(
          runSetup(true, {
            ...identity,
            organizationId,
            action: "resume",
            consentCallback: "http://127.0.0.1:49217/callback?code=abc&state=test",
          }),
        ),
      );
      connected.add(organizationId);
      assert.isTrue(
        yield* Effect.isFailure(runSetup(true, { ...identity, organizationId, invitation })),
      );
      assert.equal(sent.length, before);
      const consented = yield* runSetup(true, {
        ...identity,
        organizationId,
        action: "consent",
        consentCallback: "http://127.0.0.1:49217/callback?code=abc&state=test",
      });
      assert.equal(consented.progress?.step, "ready");
      assert.equal(consented.progress?.reportingId, created.progress?.reportingId);
      assert.equal(consented.progress?.outcomeProfile, "property");
      assert.deepEqual(submittedConsent, [
        {
          orgId: organizationId,
          callback: "http://127.0.0.1:49217/callback?code=abc&state=test",
        },
      ]);
    }),
  );

  it.effect("creates the organization and invites the admin as owner, once", () =>
    Effect.gen(function* () {
      const created = yield* runSetup(true);
      assert.isTrue(created.created);
      assert.isFalse(created.invited);
      assert.equal(sent.length, 0);
      const owner = {
        organizationId: created.organizationId!,
        invitation: {
          action: "invite",
          adminEmail: "anna@genova.test",
          inviterEmail: "noreply@plana.test",
        },
      } as const;
      assert.isFalse((yield* runSetup(false, owner)).executor);
      assert.isTrue(yield* Effect.isFailure(runSetup(true, owner)));
      assert.equal((yield* runSetup(false)).owner, "absent");
      const raw = yield* (yield* PlanaAuth.PlanaAuth).auth;
      const context = yield* Effect.promise(() => raw.$context);
      yield* Effect.promise(() =>
        context.internalAdapter.createUser(
          {
            email: owner.invitation.adminEmail,
            name: "Anna",
            emailVerified: false,
          },
          { method: "plana-invite" },
        ),
      );
      connected.add(owner.organizationId);
      assert.isTrue(yield* Effect.isFailure(runSetup(true, owner)));
      assert.equal(sent.length, 0);
      verified.add(owner.organizationId);
      assert.isFalse((yield* runSetup(false, owner)).invited);
      assert.isTrue((yield* runSetup(true, owner)).invited);
      assert.isFalse((yield* runSetup(true, owner)).invited);
      assert.equal(sent.length, 1);
      assert.include(sent[0]?.text, "Din roll är Ägare.");

      const again = yield* runSetup(true);
      assert.equal(again.organizationId, created.organizationId);
      assert.isFalse(again.created);
      assert.equal(again.owner, "pending");
      assert.equal(sent.length, 1);
      yield* runSetup(true, { ...owner, invitation: { ...owner.invitation, action: "resend" } });
      assert.equal(sent.length, 2);
    }),
  );
});
