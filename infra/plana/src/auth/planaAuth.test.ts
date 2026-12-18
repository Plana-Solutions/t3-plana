import { Memory } from "@alchemy.run/better-auth";
import { assert, it } from "@effect/vitest";
import type { StoredOrgPolicy } from "@t3tools/contracts";
import { RuntimeContext } from "alchemy";
import { getSchema } from "better-auth/db";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as PolicyHttp from "../http.ts";
import { PolicyStorage, layer as policyLayer } from "../service.ts";
import { AccountEventNotDelivered, type AccountEvent } from "./accountWebhook.ts";
import type { PlanaEmail } from "./email.ts";
import { inviteMember, isInviteError, type InviteContext } from "./invite.ts";
import * as PlanaAuth from "./planaAuth.ts";
import { makePlanaTokenVerifier } from "./planaToken.ts";

const AUTH_URL = "https://dashboard.plana.test";
const AUDIENCE = "https://relay.plana.test";
const PASSWORD = "a-long-enough-passphrase";

const SETUP_TOKEN = "plana-setup-token";

const sentEmails: PlanaEmail[] = [];
const accountEvents: AccountEvent[] = [];
let relayDown = false;

const settings: PlanaAuth.PlanaAuthSettings = {
  baseURL: AUTH_URL,
  audience: AUDIENCE,
  setup: {
    stage: "dev",
    files: () => true,
    executor: () => true,
    email: true,
    provisioning: async () => ({
      step: "ready",
      generation: 1,
      reportingId: null,
      outcomeProfile: "standard",
      blocked: null,
      verifiedAt: 1,
      storage: null,
      executor: null,
    }),
  },
  sendEmail: (email) => Effect.sync(() => void sentEmails.push(email)),
  sendAccountEvent: (event) => {
    if (
      event.type === "member.check" &&
      accountEvents.some(
        (past) =>
          past.type === "member.removed" &&
          past.data.id === event.data.id &&
          past.data.orgId !== event.data.orgId,
      )
    ) {
      return Effect.fail(
        new AccountEventNotDelivered({ type: event.type, status: 409, cause: "company mismatch" }),
      );
    }
    return relayDown
      ? Effect.fail(new AccountEventNotDelivered({ type: event.type, cause: "relay down" }))
      : Effect.sync(() => void accountEvents.push(event));
  },
  setupToken: Redacted.make(SETUP_TOKEN),
  secret: Redacted.make("plana-auth-test-secret-with-enough-entropy"),
};

const policies = new Map<string, StoredOrgPolicy>();
const policyStorage = Layer.succeed(
  PolicyStorage,
  PolicyStorage.of({
    getPolicy: (orgId) => Effect.succeed(policies.get(orgId) ?? null),
    writePolicyAndAudit: ({
      orgId,
      expectedEtag,
      startingEtag,
      etag,
      document,
      actor,
      timestamp,
    }) =>
      Effect.sync(() => {
        const existing = policies.get(orgId) ?? null;
        if (expectedEtag === "*") {
          if (existing === null) return { _tag: "conflict" as const };
        } else if (expectedEtag === null) {
          if (existing !== null) return { _tag: "conflict" as const };
        } else if (typeof expectedEtag === "string") {
          const currentEtag = existing === null ? startingEtag : existing.etag;
          if (currentEtag !== expectedEtag) return { _tag: "conflict" as const };
        }
        const nextPolicy: StoredOrgPolicy = {
          orgId,
          version: (existing?.version ?? 0) + 1,
          etag,
          document,
          updatedBy: actor,
          updatedAt: timestamp,
        };
        policies.set(orgId, nextPolicy);
        return { _tag: "ok" as const, policy: nextPolicy };
      }),
    listAuditLog: () => Effect.succeed([]),
  }),
);

const requestRuntime = RuntimeContext.of({
  Type: "worker",
  id: "plana-auth-test",
  env: {},
  get: () => Effect.undefined,
  set: (id) => Effect.succeed(id),
});

const testLayer = Layer.mergeAll(
  PlanaAuth.layer(settings).pipe(Layer.provide(Memory())),
  Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
).pipe(Layer.provideMerge(Layer.succeed(RuntimeContext, requestRuntime)));

const withRequest = (url: string, init: RequestInit) =>
  Effect.provideService(
    HttpServerRequest.HttpServerRequest,
    HttpServerRequest.fromWeb(new Request(url, init)),
  );

const callAuth = Effect.fn("test.callAuth")(function* (path: string, init: RequestInit = {}) {
  const auth = yield* PlanaAuth.PlanaAuth;
  const response = yield* auth.fetch.pipe(withRequest(`${AUTH_URL}${path}`, init));
  return HttpServerResponse.toWeb(response);
});

// Rate limits count per client address, so every simulated person gets their own.
let nextClient = 1;
const newClient = () => `203.0.113.${nextClient++}`;

const authHeaders = (clientIp: string, cookie?: string) => ({
  "content-type": "application/json",
  origin: AUTH_URL,
  "cf-connecting-ip": clientIp,
  "x-forwarded-for": clientIp,
  ...(cookie === undefined ? {} : { cookie }),
});

const postJson = (body: unknown, clientIp: string, cookie?: string): RequestInit => ({
  method: "POST",
  headers: authHeaders(clientIp, cookie),
  body: JSON.stringify(body),
});

const readJson = (response: Response) => Effect.promise(() => response.json() as Promise<unknown>);

const lastEmailTo = (to: string, template: PlanaEmail["template"]) => {
  const email = sentEmails.findLast((entry) => entry.to === to && entry.template === template);
  assert.isDefined(email);
  return email!;
};

/** The emailed link opens the web app's set-password page, never a `?token=` T3 reads as pairing. */
const tokenFromEmailedLink = (email: PlanaEmail) => {
  const link = new URL(email.text.split("\n").find((line) => line.startsWith(AUTH_URL)) ?? "");
  assert.equal(link.origin + link.pathname, `${AUTH_URL}/set-password`);
  assert.isFalse(link.searchParams.has("token"));
  const token = link.searchParams.get("reset");
  assert.isNotNull(token);
  return token!;
};

const signIn = Effect.fn("test.signIn")(function* (email: string, password: string) {
  const clientIp = newClient();
  const response = yield* callAuth(
    "/api/plana-auth/sign-in/email",
    postJson({ email, password }, clientIp),
  );
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  return { status: response.status, cookie, clientIp };
});

/** An invited person sets their password from the emailed link, then signs in. */
const acceptInvitation = Effect.fn("test.acceptInvitation")(function* (email: string) {
  const clientIp = newClient();
  const token = tokenFromEmailedLink(lastEmailTo(email, "invitation"));
  const reset = yield* callAuth(
    "/api/plana-auth/reset-password",
    postJson({ newPassword: PASSWORD, token }, clientIp),
  );
  assert.equal(reset.status, 200);
  const session = yield* signIn(email, PASSWORD);
  assert.equal(session.status, 200);
  return session;
});

const tokenFor = Effect.fn("test.tokenFor")(function* (cookie: string) {
  const clientIp = newClient();
  const response = yield* callAuth("/api/plana-auth/token", {
    headers: { cookie, "cf-connecting-ip": clientIp, "x-forwarded-for": clientIp },
  });
  assert.equal(response.status, 200);
  return ((yield* readJson(response)) as { token: string }).token;
});

const inviteMemberAs = Effect.fn("test.inviteMemberAs")(function* (
  cookie: string,
  body: { email: string; role: "admin" | "member" },
) {
  return yield* callAuth(
    "/api/plana-auth/plana/invite-member",
    postJson(body, newClient(), cookie),
  );
});

const provisionRequest = (body: Record<string, unknown>, token = SETUP_TOKEN): RequestInit => ({
  method: "POST",
  headers: { ...authHeaders(newClient()), authorization: `Bearer ${token}` },
  body: JSON.stringify(body),
});

const provision = Effect.fn("test.provision")(function* (
  slug: string,
  adminEmail: string,
  name = slug,
) {
  const response = yield* callAuth(
    "/api/plana-auth/plana/customer-setup",
    provisionRequest({ stage: "dev", slug, name, apply: true }),
  );
  assert.equal(response.status, 200);
  const { organizationId } = (yield* readJson(response)) as { organizationId: string };
  const invited = yield* callAuth(
    "/api/plana-auth/plana/customer-setup",
    provisionRequest({
      stage: "dev",
      slug,
      name,
      organizationId,
      apply: true,
      invitation: { action: "invite", adminEmail, inviterEmail: "noreply@plana.test" },
    }),
  );
  assert.equal(invited.status, 200);
  return organizationId;
});

const userIdOf = Effect.fn("test.userIdOf")(function* (email: string) {
  const raw = yield* (yield* PlanaAuth.PlanaAuth).auth;
  const context = yield* Effect.promise(() => raw.$context);
  const found = yield* Effect.promise(() => context.internalAdapter.findUserByEmail(email));
  assert.isNotNull(found);
  return found!.user.id;
});

const liveOrgRole = Effect.gen(function* () {
  const auth = yield* PlanaAuth.PlanaAuth;
  return ({ userId, orgId }: { readonly userId: string; readonly orgId: string }) =>
    Effect.gen(function* () {
      const raw = yield* auth.auth;
      const context = yield* Effect.promise(() => raw.$context);
      const member = yield* Effect.promise(() =>
        context.adapter.findOne<{ role: string }>({
          model: "member",
          where: [
            { field: "userId", value: userId },
            { field: "organizationId", value: orgId },
          ],
        }),
      );
      return member?.role ?? null;
    }).pipe(Effect.provideService(RuntimeContext, requestRuntime), Effect.scoped);
});

const RELAY_KEY = "relay-internal-key";

const inspection = Effect.fn("test.inspection")(function* (
  userId: string,
  token: string | undefined = RELAY_KEY,
) {
  const auth = yield* PlanaAuth.PlanaAuth;
  const verifyPlanaToken = yield* makePlanaTokenVerifier({ issuer: AUTH_URL, audience: AUDIENCE });
  const { handler, dispose } = HttpRouter.toWebHandler(
    PolicyHttp.layer({
      verifyPlanaToken,
      resolveUserOrgRole: yield* liveOrgRole,
      policySigningKey: Redacted.make(RELAY_KEY),
      canInspect: (id) =>
        auth.canInspect(id).pipe(Effect.provideService(RuntimeContext, requestRuntime)),
    }).pipe(
      Layer.provide([policyLayer.pipe(Layer.provide(policyStorage)), HttpServer.layerServices]),
    ),
    { disableLogger: true },
  );
  const response = yield* Effect.promise(() =>
    handler(
      new Request(`https://policy.plana.test/v1/internal/users/${userId}/inspection`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      }),
    ),
  );
  const result = { status: response.status, body: yield* readJson(response) };
  yield* Effect.promise(dispose);
  return result;
});

const memberOf = Effect.fn("test.memberOf")(function* (email: string) {
  const userId = yield* userIdOf(email);
  const raw = yield* (yield* PlanaAuth.PlanaAuth).auth;
  const context = yield* Effect.promise(() => raw.$context);
  const member = yield* Effect.promise(() =>
    context.adapter.findOne<{ id: string; role: string }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
    }),
  );
  assert.isNotNull(member);
  return { ...member!, userId, context };
});

const setPlatform = Effect.fn("test.setPlatform")(function* (email: string, role: string) {
  const { userId, context } = yield* memberOf(email);
  yield* Effect.promise(() =>
    context.adapter.update({
      model: "user",
      where: [{ field: "id", value: userId }],
      update: { role },
    }),
  );
});

const callPolicy = Effect.fn("test.callPolicy")(function* (
  method: "GET" | "PUT",
  orgId: string,
  token?: string,
) {
  const verifyPlanaToken = yield* makePlanaTokenVerifier({ issuer: AUTH_URL, audience: AUDIENCE });
  const resolveUserOrgRole = yield* liveOrgRole;
  const { handler, dispose } = HttpRouter.toWebHandler(
    PolicyHttp.layer({ verifyPlanaToken, resolveUserOrgRole }).pipe(
      Layer.provide([policyLayer.pipe(Layer.provide(policyStorage)), HttpServer.layerServices]),
    ),
    { disableLogger: true },
  );
  const response = yield* Effect.promise(() =>
    handler(
      new Request(`https://policy.plana.test/v1/orgs/${orgId}/policy`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        ...(method === "PUT"
          ? { body: JSON.stringify({ schemaVersion: 1, organization: "Genova" }) }
          : {}),
      }),
    ),
  );
  yield* Effect.promise(dispose);
  return response;
});

const decodeKeySet = Schema.decodeUnknownEffect(Jwks.KeySet);
const Claims = Schema.Struct({
  act: Schema.optionalKey(Schema.Struct({ sub: Schema.String })),
  sub: Schema.String,
  email: Schema.String,
  org_id: Schema.NullOr(Schema.String),
  org_role: Schema.NullOr(Schema.String),
});

const verifyFromJwks = Effect.fn("test.verifyFromJwks")(function* (
  token: string,
  audience: string,
) {
  // What the relay does: fetch the published keys and check issuer, audience and signature.
  const jwks = yield* callAuth("/api/plana-auth/jwks");
  const keySet = yield* decodeKeySet(yield* readJson(jwks));
  return yield* Jwt.verifyWithKeySet(Claims, token, {
    issuer: AUTH_URL,
    audience,
    algorithms: ["EdDSA"],
  }).pipe(Effect.provideServiceEffect(Jwks.Jwks, Jwks.makeLocal(keySet)));
});

it.effect("rejects unassigned dev setup before reserving a slug", () =>
  Effect.gen(function* () {
    const request = (extra: Record<string, unknown>) =>
      callAuth(
        "/api/plana-auth/plana/customer-setup",
        provisionRequest({
          stage: "dev",
          slug: "unassigned",
          name: "Unassigned",
          apply: true,
          ...extra,
        }),
      );
    assert.equal((yield* request({ action: "start" })).status, 409);
    assert.equal((yield* request({})).status, 409);
    assert.deepInclude(yield* readJson(yield* request({ apply: false })), { organizationId: null });
  }).pipe(
    Effect.provide(
      PlanaAuth.layer({
        ...settings,
        setup: { ...settings.setup, assignedDevOrgId: "internal" },
      }).pipe(Layer.provide(Memory())),
    ),
    Effect.provideService(RuntimeContext, requestRuntime),
  ),
);

it.layer(testLayer)("BetterAuth for Plana", (it) => {
  it.effect(
    "invites an admin, who sets a password, signs in and gets a token naming the organization",
    () =>
      Effect.gen(function* () {
        const orgId = yield* provision("genova", "anna@genova.test", "Genova");
        const invitation = lastEmailTo("anna@genova.test", "invitation");
        assert.equal(invitation.subject, "Du har blivit inbjuden till Genova på Plana");

        const beforePassword = yield* signIn("anna@genova.test", PASSWORD);
        assert.notEqual(beforePassword.status, 200);

        const session = yield* acceptInvitation("anna@genova.test");
        const current = yield* callAuth("/api/plana-auth/get-session", {
          headers: authHeaders(newClient(), session.cookie),
        });
        assert.isString(current.headers.get("set-auth-jwt"));
        const verified = yield* verifyFromJwks(yield* tokenFor(session.cookie), AUDIENCE);
        assert.equal(verified.claims.email, "anna@genova.test");
        assert.equal(verified.claims.org_id, orgId);
        assert.equal(verified.claims.org_role, "owner");

        const reused = yield* callAuth(
          "/api/plana-auth/reset-password",
          postJson({ newPassword: PASSWORD, token: "reused-or-forged" }, newClient()),
        );
        assert.equal(reused.status, 400);
      }),
  );

  it.effect("sends a reset email on forgot password", () =>
    Effect.gen(function* () {
      yield* provision("forgetful", "fia@forgetful.test");
      yield* acceptInvitation("fia@forgetful.test");
      const requested = yield* callAuth(
        "/api/plana-auth/request-password-reset",
        postJson(
          { email: "fia@forgetful.test", redirectTo: `${AUTH_URL}/set-password` },
          newClient(),
        ),
      );
      assert.equal(requested.status, 200);
      const reset = lastEmailTo("fia@forgetful.test", "reset-password");
      assert.equal(reset.subject, "Återställ ditt lösenord för Plana");
      const newPassword = PASSWORD + "-new";
      const changed = yield* callAuth(
        "/api/plana-auth/reset-password",
        postJson({ newPassword, token: tokenFromEmailedLink(reset) }, newClient()),
      );
      assert.equal(changed.status, 200);
      assert.equal((yield* signIn(reset.to, newPassword)).status, 200);
    }),
  );

  it.effect("lets an admin write the policy and keeps a member out of it", () =>
    Effect.gen(function* () {
      const orgId = yield* provision("acme", "owner@acme.test");
      const owner = yield* acceptInvitation("owner@acme.test");

      const invited = yield* inviteMemberAs(owner.cookie, {
        email: "member@acme.test",
        role: "member",
      });
      assert.equal(invited.status, 200);
      const member = yield* acceptInvitation("member@acme.test");
      const memberInvitation = lastEmailTo("member@acme.test", "invitation");
      assert.include(memberInvitation.text, "Din roll är Medlem.");

      const ownerToken = yield* tokenFor(owner.cookie);
      const memberToken = yield* tokenFor(member.cookie);
      assert.equal((yield* callPolicy("PUT", orgId, ownerToken)).status, 200);
      assert.equal((yield* callPolicy("GET", orgId, ownerToken)).status, 200);
      assert.equal((yield* callPolicy("GET", orgId, memberToken)).status, 403);
      assert.equal((yield* callPolicy("PUT", orgId, memberToken)).status, 403);

      const memberInvites = yield* inviteMemberAs(member.cookie, {
        email: "friend@acme.test",
        role: "member",
      });
      assert.equal(memberInvites.status, 403);
      assert.isUndefined(sentEmails.find((entry) => entry.to === "friend@acme.test"));

      const promoted = yield* inviteMemberAs(owner.cookie, {
        email: "admin@acme.test",
        role: "admin",
      });
      assert.equal(promoted.status, 200);
      const admin = yield* acceptInvitation("admin@acme.test");
      const adminToken = yield* tokenFor(admin.cookie);
      assert.equal((yield* callPolicy("PUT", orgId, adminToken)).status, 200);
    }),
  );

  it.effect("refuses people outside the organization and anonymous requests", () =>
    Effect.gen(function* () {
      const orgId = yield* provision("north", "owner@north.test");
      yield* provision("south", "owner@south.test");
      const outsider = yield* acceptInvitation("owner@south.test");
      const outsiderToken = yield* tokenFor(outsider.cookie);

      assert.equal((yield* callPolicy("GET", orgId, outsiderToken)).status, 403);
      assert.equal((yield* callPolicy("PUT", orgId, outsiderToken)).status, 403);
      assert.equal((yield* callPolicy("GET", orgId)).status, 401);
      assert.equal((yield* callPolicy("GET", orgId, "not-a-token")).status, 401);

      const owner = yield* acceptInvitation("owner@north.test");
      const invited = yield* inviteMemberAs(owner.cookie, {
        email: "owner@south.test",
        role: "member",
      });
      assert.equal(invited.status, 409);
    }),
  );

  it.effect("does not let a signed-in person sign up, create or rename an organization", () =>
    Effect.gen(function* () {
      yield* provision("initech", "owner@initech.test");
      const owner = yield* acceptInvitation("owner@initech.test");

      const signUp = yield* callAuth(
        "/api/plana-auth/sign-up/email",
        postJson(
          { email: "walk-in@elsewhere.test", password: PASSWORD, name: "Walk In" },
          newClient(),
        ),
      );
      assert.isAtLeast(signUp.status, 400);
      assert.equal((yield* signIn("walk-in@elsewhere.test", PASSWORD)).status, 401);

      const created = yield* callAuth(
        "/api/plana-auth/organization/create",
        postJson({ name: "Globex", slug: "globex" }, newClient(), owner.cookie),
      );
      assert.equal(created.status, 403);

      const renamed = yield* callAuth(
        "/api/plana-auth/organization/update",
        postJson({ data: { slug: "globex" } }, newClient(), owner.cookie),
      );
      assert.equal(renamed.status, 400);

      const deleted = yield* callAuth(
        "/api/plana-auth/organization/delete",
        postJson({ organizationId: "anything" }, newClient(), owner.cookie),
      );
      assert.equal(deleted.status, 404);

      const invitedByStandardRoute = yield* callAuth(
        "/api/plana-auth/organization/invite-member",
        postJson({ email: "x@y.test", role: "member" }, newClient(), owner.cookie),
      );
      assert.equal(invitedByStandardRoute.status, 404);
    }),
  );

  it.effect("rejects a token for another audience, and ends a removed member's access", () =>
    Effect.gen(function* () {
      const orgId = yield* provision("umbrella", "owner@umbrella.test");
      const owner = yield* acceptInvitation("owner@umbrella.test");
      yield* inviteMemberAs(owner.cookie, { email: "temp@umbrella.test", role: "admin" });
      const temp = yield* acceptInvitation("temp@umbrella.test");
      const token = yield* tokenFor(temp.cookie);

      const wrongAudience = yield* verifyFromJwks(token, "https://some-other-service.test").pipe(
        Effect.exit,
      );
      assert.equal(wrongAudience._tag, "Failure");
      assert.equal((yield* callPolicy("PUT", orgId, token)).status, 200);

      const membersClientIp = newClient();
      const members = yield* callAuth("/api/plana-auth/organization/get-full-organization", {
        headers: {
          cookie: owner.cookie,
          "cf-connecting-ip": membersClientIp,
          "x-forwarded-for": membersClientIp,
        },
      });
      const full = (yield* readJson(members)) as {
        members: ReadonlyArray<{ id: string; user: { email: string } }>;
      };
      const tempMember = full.members.find((entry) => entry.user.email === "temp@umbrella.test");
      assert.isDefined(tempMember);
      const remove = () =>
        callAuth(
          "/api/plana-auth/organization/remove-member",
          postJson({ memberIdOrEmail: tempMember!.id }, newClient(), owner.cookie),
        );
      relayDown = true;
      const refused = yield* remove().pipe(
        Effect.ensuring(
          Effect.sync(() => {
            relayDown = false;
          }),
        ),
      );
      assert.equal(refused.status, 503);
      const removed = yield* remove();
      assert.deepInclude(accountEvents, {
        type: "member.removed",
        data: { id: yield* userIdOf("temp@umbrella.test"), orgId, memberId: tempMember!.id },
      });
      assert.equal(removed.status, 200);

      const clientIp = newClient();
      const afterRemoval = yield* callAuth("/api/plana-auth/token", {
        headers: { cookie: temp.cookie, "cf-connecting-ip": clientIp, "x-forwarded-for": clientIp },
      });
      assert.equal(afterRemoval.status, 401);
      yield* provision("otherumbrella", "owner@otherumbrella.test");
      const other = yield* acceptInvitation("owner@otherumbrella.test");
      const invite = { email: "temp@umbrella.test", role: "member" } as const;
      const before = sentEmails.length;
      assert.equal((yield* inviteMemberAs(other.cookie, invite)).status, 409);
      relayDown = true;
      const unavailable = yield* inviteMemberAs(owner.cookie, invite).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            relayDown = false;
          }),
        ),
      );
      assert.equal(unavailable.status, 503);
      assert.equal(sentEmails.length, before);
      assert.equal((yield* inviteMemberAs(owner.cookie, invite)).status, 200);
    }),
  );

  it.effect("immediately rejects a pre-issued admin JWT after demotion or removal", () =>
    Effect.gen(function* () {
      const orgId = yield* provision("revokejwt", "owner@revokejwt.test");
      const owner = yield* acceptInvitation("owner@revokejwt.test");
      assert.equal(
        (yield* inviteMemberAs(owner.cookie, { email: "admin@revokejwt.test", role: "admin" }))
          .status,
        200,
      );
      const admin = yield* acceptInvitation("admin@revokejwt.test");
      const preChangeJwt = yield* tokenFor(admin.cookie);
      assert.equal((yield* callPolicy("PUT", orgId, preChangeJwt)).status, 200);

      const list = yield* callAuth("/api/plana-auth/organization/list-members", {
        headers: authHeaders(newClient(), owner.cookie),
      });
      const members = (
        (yield* readJson(list)) as { members: { id: string; user: { email: string } }[] }
      ).members;
      const adminMember = members.find((entry) => entry.user.email === "admin@revokejwt.test");
      assert.isDefined(adminMember);

      // Demoting to member invalidates the already-issued admin JWT immediately.
      const demoted = yield* callAuth(
        "/api/plana-auth/organization/update-member-role",
        postJson({ memberId: adminMember!.id, role: "member" }, newClient(), owner.cookie),
      );
      assert.equal(demoted.status, 200);
      assert.equal((yield* callPolicy("PUT", orgId, preChangeJwt)).status, 403);

      // Sign in as a member, mint a member JWT, then promote: the pre-promotion member JWT must
      // stay denied (both signed role and live role must grant admin access).
      const asMember = yield* signIn("admin@revokejwt.test", PASSWORD);
      assert.equal(asMember.status, 200);
      const prePromotionMemberJwt = yield* tokenFor(asMember.cookie);
      assert.equal((yield* callPolicy("PUT", orgId, prePromotionMemberJwt)).status, 403);

      const promoted = yield* callAuth(
        "/api/plana-auth/organization/update-member-role",
        postJson({ memberId: adminMember!.id, role: "admin" }, newClient(), owner.cookie),
      );
      assert.equal(promoted.status, 200);
      assert.equal((yield* callPolicy("PUT", orgId, prePromotionMemberJwt)).status, 403);

      const adminAgain = yield* signIn("admin@revokejwt.test", PASSWORD);
      assert.equal(adminAgain.status, 200);
      const preRemovalJwt = yield* tokenFor(adminAgain.cookie);
      assert.equal((yield* callPolicy("PUT", orgId, preRemovalJwt)).status, 200);

      const removed = yield* callAuth(
        "/api/plana-auth/organization/remove-member",
        postJson({ memberIdOrEmail: adminMember!.id }, newClient(), owner.cookie),
      );
      assert.equal(removed.status, 200);
      assert.equal((yield* callPolicy("PUT", orgId, preRemovalJwt)).status, 403);
    }),
  );

  it.effect("disables self-service /organization/leave", () =>
    Effect.gen(function* () {
      const orgId = yield* provision("noleave", "owner@noleave.test");
      const owner = yield* acceptInvitation("owner@noleave.test");
      const left = yield* callAuth(
        "/api/plana-auth/organization/leave",
        postJson({ organizationId: orgId }, newClient(), owner.cookie),
      );
      assert.equal(left.status, 404);
    }),
  );

  it.effect("tells the relay when someone joins an organization", () =>
    Effect.gen(function* () {
      const orgId = yield* provision("relaytest", "owner@relaytest.test");
      const ownerId = yield* userIdOf("owner@relaytest.test");
      assert.deepInclude(accountEvents, { type: "user.created", data: { id: ownerId, orgId } });

      const owner = yield* acceptInvitation("owner@relaytest.test");
      yield* inviteMemberAs(owner.cookie, { email: "new@relaytest.test", role: "member" });
      const newId = yield* userIdOf("new@relaytest.test");
      assert.deepInclude(accountEvents, { type: "user.created", data: { id: newId, orgId } });

      const before = accountEvents.length;
      yield* inviteMemberAs(owner.cookie, { email: "new@relaytest.test", role: "admin" });
      assert.equal(accountEvents.length, before);
    }),
  );

  it.effect("provisions only for the setup token, and a dry run writes nothing", () =>
    Effect.gen(function* () {
      const body = { stage: "dev", slug: "dryrun", name: "dryrun", apply: true };
      const setup = (extra: Record<string, unknown>, token?: string) =>
        callAuth(
          "/api/plana-auth/plana/customer-setup",
          provisionRequest({ ...body, ...extra }, token),
        );
      assert.equal((yield* setup({}, "wrong-token")).status, 404);
      assert.equal((yield* setup({ stage: "prod" })).status, 409);
      const dry = yield* setup({ apply: false });
      assert.equal(dry.status, 200);
      assert.deepInclude(yield* readJson(dry), {
        organizationId: null,
        created: false,
        invited: false,
      });
      const organizationId = yield* provision("dryrun", "owner@dryrun.test");
      const invitation = {
        action: "resend",
        adminEmail: "owner@dryrun.test",
        inviterEmail: "noreply@plana.test",
      };
      assert.equal((yield* setup({ organizationId: "wrong", invitation })).status, 409);
      assert.equal(
        (yield* setup({
          organizationId,
          invitation: { ...invitation, adminEmail: "other@dryrun.test" },
        })).status,
        409,
      );
      yield* acceptInvitation("owner@dryrun.test");
      assert.deepInclude(yield* readJson(yield* setup({ organizationId, invitation })), {
        owner: "active",
        invited: false,
      });
    }),
  );

  it.effect("keeps a pending owner as owner when an admin invites them again", () =>
    Effect.gen(function* () {
      const organizationId = yield* provision("keepowner", "owner@keepowner.test");
      const raw = yield* (yield* PlanaAuth.PlanaAuth).auth;
      const context = yield* Effect.promise(() => raw.$context);
      yield* Effect.promise(() =>
        inviteMember(
          context,
          {
            sendEmail: settings.sendEmail,
            sendAccountEvent: settings.sendAccountEvent,
            setPasswordLink: (token) => PlanaAuth.setPasswordLink(AUTH_URL, token),
          },
          {
            organizationId,
            email: "admin@keepowner.test",
            role: "admin",
            inviter: { name: "Plana", email: "noreply@plana.test" },
          },
        ),
      );
      const admin = yield* acceptInvitation("admin@keepowner.test");
      const resent = yield* inviteMemberAs(admin.cookie, {
        email: "owner@keepowner.test",
        role: "member",
      });
      assert.equal(resent.status, 200);
      const ownerId = yield* userIdOf("owner@keepowner.test");
      const membership = yield* Effect.promise(() =>
        context.adapter.findOne<{ role: string }>({
          model: "member",
          where: [{ field: "userId", value: ownerId }],
        }),
      );
      assert.equal(membership?.role, "owner");
    }),
  );

  it.effect(
    "enforces a unique member.userId index and recovers from concurrent invite conflicts",
    () =>
      Effect.gen(function* () {
        const orgA = yield* provision("racea", "owner@racea.test");
        const orgB = yield* provision("raceb", "owner@raceb.test");
        const raw = yield* (yield* PlanaAuth.PlanaAuth).auth;
        const context = yield* Effect.promise(() => raw.$context);

        // Verify the BetterAuth migration schema declares a unique index on member(userId).
        const schema = getSchema(context.options);
        const uniqueIndex = schema.member?.indexes?.find(
          (index) =>
            index.unique === true && index.columns.length === 1 && index.columns[0] === "userId",
        );
        assert.isDefined(uniqueIndex);

        // Simulate a unique-constraint collision where orgB inserted the membership first.
        const racedEmail = "contested@race.test";
        const createdUser = yield* Effect.promise(() =>
          context.internalAdapter.createUser(
            { email: racedEmail, name: "contested", emailVerified: false },
            { method: "plana-invite" },
          ),
        );
        let firstRead = true;
        const racingContext: InviteContext = {
          baseURL: context.baseURL,
          internalAdapter: context.internalAdapter,
          adapter: {
            findOne: context.adapter.findOne.bind(context.adapter),
            update: context.adapter.update.bind(context.adapter),
            findMany: async <T>(query: Parameters<InviteContext["adapter"]["findMany"]>[0]) => {
              if (query.model === "member" && firstRead) {
                firstRead = false;
                return [] as T[];
              }
              return context.adapter.findMany<T>(query);
            },
            create: async <T extends Record<string, unknown>, R = T>(
              input: Parameters<InviteContext["adapter"]["create"]>[0],
            ): Promise<R> => {
              if (input.model === "member") {
                await context.adapter.create({
                  model: "member",
                  data: {
                    organizationId: orgB,
                    userId: createdUser.id,
                    role: "member",
                    createdAt: DateTime.toDate(DateTime.nowUnsafe()),
                  },
                });
                throw new Error("UNIQUE constraint failed: member.userId");
              }
              return context.adapter.create(input) as Promise<R>;
            },
          },
        };

        const conflictResult = yield* Effect.promise(() =>
          inviteMember(
            racingContext,
            {
              sendEmail: settings.sendEmail,
              sendAccountEvent: settings.sendAccountEvent,
              setPasswordLink: (token) => PlanaAuth.setPasswordLink(AUTH_URL, token),
            },
            {
              organizationId: orgA,
              email: racedEmail,
              role: "admin",
              inviter: { name: "Owner", email: "owner@racea.test" },
            },
          ).then(
            () => null,
            (error: unknown) => error,
          ),
        );
        if (!isInviteError(conflictResult)) {
          assert.fail(`Expected InviteError, received ${String(conflictResult)}`);
        }
        assert.equal(conflictResult.reason, "in_other_organization");
      }),
  );

  it.effect(
    "deletes a user only once the relay has recorded it, preserving sign-in on failure",
    () =>
      Effect.gen(function* () {
        yield* provision("deleteme", "owner@deleteme.test");
        yield* acceptInvitation("owner@deleteme.test");
        const userId = yield* userIdOf("owner@deleteme.test");
        const auth = yield* PlanaAuth.PlanaAuth;
        const raw = yield* auth.auth;
        const context = yield* Effect.promise(() => raw.$context);

        relayDown = true;
        const failedExit = yield* Effect.exit(auth.deleteUser(userId));
        relayDown = false;
        assert.isTrue(Exit.isFailure(failedExit));
        assert.isNotNull(yield* Effect.promise(() => context.internalAdapter.findUserById(userId)));
        // Because the relay was notified before BetterAuth removed sessions or credential accounts,
        // the user's password is still intact and sign-in continues to work.
        assert.equal((yield* signIn("owner@deleteme.test", PASSWORD)).status, 200);

        yield* auth.deleteUser(userId);
        assert.isNull(yield* Effect.promise(() => context.internalAdapter.findUserById(userId)));
        assert.deepInclude(accountEvents, {
          type: "user.deleted",
          data: { id: userId, email: "owner@deleteme.test" },
        });
      }),
  );

  it.effect("checks the live platform permission independently of company roles", () =>
    Effect.gen(function* () {
      const internal = yield* provision("internal", "owner@internal.test");
      yield* provision("outside", "owner@outside.test");
      const owner = yield* acceptInvitation("owner@internal.test");
      yield* inviteMemberAs(owner.cookie, { email: "dev@internal.test", role: "member" });
      yield* acceptInvitation("dev@internal.test");
      const dev = yield* memberOf("dev@internal.test");
      const inspect = (userId: string) =>
        inspection(userId).pipe(Effect.map((response) => response.body));

      assert.deepEqual(yield* inspect(dev.userId), { inspect: false });
      assert.deepEqual(yield* inspect(yield* userIdOf("owner@internal.test")), { inspect: false });
      assert.deepEqual(yield* inspect("nobody"), { inspect: false });

      yield* setPlatform("dev@internal.test", "developer");
      yield* setPlatform("owner@outside.test", "support");
      assert.deepEqual(yield* inspect(dev.userId), { inspect: true });
      assert.deepEqual(yield* inspect(yield* userIdOf("owner@outside.test")), { inspect: false });
      const devSession = yield* signIn("dev@internal.test", PASSWORD);
      const devToken = yield* tokenFor(devSession.cookie);
      assert.equal((yield* inspection(dev.userId, "")).status, 401);
      assert.equal((yield* inspection(dev.userId, devToken)).status, 401);
      assert.equal((yield* callPolicy("PUT", internal, devToken)).status, 403);

      yield* setPlatform("dev@internal.test", "user");
      assert.deepEqual(yield* inspect(dev.userId), { inspect: false });
    }),
  );

  it.effect("grants the customer workspace only while the original admin login is valid", () =>
    Effect.gen(function* () {
      const organizationId = yield* provision("preview", "customer@preview.test");
      const customer = yield* acceptInvitation("customer@preview.test");
      const { context, userId: targetId } = yield* memberOf("customer@preview.test");
      const email = "staff@preview.test";
      const { id: actorId } = yield* Effect.promise(() =>
        context.internalAdapter.createUser(
          { email, name: "Staff", emailVerified: false },
          { method: "staff-bootstrap" },
        ),
      );
      const role = (role: string) =>
        Effect.promise(() =>
          context.adapter.update({
            model: "user",
            where: [{ field: "id", value: actorId }],
            update: { role },
          }),
        );
      yield* role("pending");
      assert.equal((yield* inviteMemberAs(customer.cookie, { email, role: "member" })).status, 409);
      const requested = yield* callAuth(
        "/api/plana-auth/request-password-reset",
        postJson({ email, redirectTo: `${AUTH_URL}/set-password` }, newClient()),
      );
      assert.equal(requested.status, 200);
      const reset = yield* callAuth(
        "/api/plana-auth/reset-password",
        postJson(
          {
            newPassword: PASSWORD,
            token: tokenFromEmailedLink(lastEmailTo(email, "reset-password")),
          },
          newClient(),
        ),
      );
      assert.equal(reset.status, 200);
      assert.isTrue(
        (yield* Effect.promise(() => context.internalAdapter.findUserById(actorId)))?.emailVerified,
      );
      const get = (path: string, cookie: string) =>
        callAuth("/api/plana-auth/" + path, { headers: authHeaders(newClient(), cookie) });
      const post = (path: string, cookie: string, body: unknown) =>
        callAuth("/api/plana-auth/" + path, postJson(body, newClient(), cookie));
      yield* role("support");
      assert.equal((yield* inviteMemberAs(customer.cookie, { email, role: "member" })).status, 409);
      const staff = yield* signIn("staff@preview.test", PASSWORD);
      assert.equal(staff.status, 200);
      assert.equal((yield* get("get-session", staff.cookie)).headers.get("set-auth-jwt"), null);
      assert.equal((yield* get("token", staff.cookie)).status, 403);
      assert.equal((yield* get("admin/list-users", staff.cookie)).status, 403);
      assert.equal(
        (yield* get(
          "admin/list-users?filterField=email&filterOperator=eq&filterValue=customer%40preview.test",
          "",
        )).status,
        401,
      );
      const lookup = yield* get(
        "admin/list-users?filterField=email&filterOperator=eq&filterValue=customer%40preview.test",
        staff.cookie,
      );
      assert.equal(lookup.status, 200);
      assert.deepInclude(yield* readJson(lookup), { total: 1 });
      const impersonate = () => post("admin/impersonate-user", staff.cookie, { userId: targetId });
      assert.equal((yield* impersonate()).status, 403);
      assert.equal(
        (yield* post("admin/set-role", staff.cookie, { userId: actorId, role: "admin" })).status,
        403,
      );
      yield* role("admin");
      assert.equal((yield* get("admin/list-users", staff.cookie)).status, 200);
      assert.equal((yield* post("admin/ban-user", staff.cookie, { userId: targetId })).status, 200);
      assert.equal((yield* signIn("customer@preview.test", PASSWORD)).status, 403);
      assert.equal(
        (yield* post("admin/unban-user", staff.cookie, { userId: targetId })).status,
        200,
      );
      const signedIn = yield* signIn("customer@preview.test", PASSWORD);
      assert.equal(signedIn.status, 200);
      assert.equal(
        (yield* post("admin/revoke-user-sessions", staff.cookie, { userId: targetId })).status,
        200,
      );
      assert.equal(yield* readJson(yield* get("get-session", signedIn.cookie)), null);
      const switched = yield* impersonate();
      assert.equal(switched.status, 200);
      const cookies = (response: Response) =>
        response.headers
          .getSetCookie()
          .map((header) => header.split(";")[0])
          .filter((pair) => pair && !pair.endsWith("="))
          .join("; ");
      const acting = cookies(switched);
      const active = yield* get("get-session", acting);
      assert.isNull(active.headers.get("set-auth-jwt"));
      const data = (yield* readJson(active)) as {
        session: {
          impersonatedBy: string;
          activeOrganizationId: string;
          expiresAt: string;
          createdAt: string;
        };
      };
      assert.equal(data.session.impersonatedBy, actorId);
      assert.equal(data.session.activeOrganizationId, organizationId);
      assert.isAtMost(
        Date.parse(data.session.expiresAt) - Date.parse(data.session.createdAt),
        601000,
      );
      const renewed = yield* verifyFromJwks(yield* tokenFor(acting), AUDIENCE);
      assert.equal(renewed.claims.sub, targetId);
      assert.equal(renewed.claims.act?.sub, actorId);
      assert.equal(renewed.claims.org_id, organizationId);
      assert.equal(renewed.claims.org_role, "owner");
      assert.isAtMost(renewed.registeredClaims.exp! - renewed.registeredClaims.iat!, 60);
      assert.isAtMost(renewed.registeredClaims.exp! * 1000, Date.parse(data.session.expiresAt));
      const detached = acting
        .split("; ")
        .filter((cookie) => !cookie.includes("admin_session"))
        .join("; ");
      assert.equal((yield* get("token", detached)).status, 403);
      const detachedSession = yield* get("get-session", detached);
      assert.equal(detachedSession.status, 403);
      assert.isNull(detachedSession.headers.get("set-auth-jwt"));
      const auth = yield* PlanaAuth.PlanaAuth;
      const viewer = auth.getSession(new Headers({ cookie: acting }));
      assert.equal((yield* viewer)?.user.id, targetId);
      assert.equal((yield* get("admin/list-users", acting)).status, 403);
      assert.equal((yield* post("update-user", acting, { name: "Changed" })).status, 403);
      assert.equal((yield* get("organization/get-full-organization", acting)).status, 200);
      yield* role("support");
      assert.equal((yield* get("token", acting)).status, 403);
      assert.equal((yield* get("get-session", acting)).status, 403);
      assert.isTrue(yield* Effect.isFailure(viewer));
      assert.equal((yield* get("organization/get-full-organization", acting)).status, 403);
      const stopped = yield* post("admin/stop-impersonating", acting, {});
      assert.equal(stopped.status, 200);
      const restored = yield* get("get-session", cookies(stopped));
      assert.equal(((yield* readJson(restored)) as { user: { id: string } }).user.id, actorId);
      assert.equal((yield* get("organization/get-full-organization", acting)).status, 401);
      yield* role("admin");
      const secondSwitch = yield* impersonate();
      assert.equal(secondSwitch.status, 200);
      const second = cookies(secondSwitch);
      assert.equal((yield* get("token", second)).status, 200);
      yield* Effect.promise(() =>
        context.adapter.updateMany({
          model: "session",
          where: [{ field: "userId", value: actorId }],
          update: { expiresAt: DateTime.toDate(DateTime.makeUnsafe(0)) },
        }),
      );
      assert.equal((yield* get("token", second)).status, 403);
      const audit = yield* Effect.promise(() =>
        context.adapter.findMany<{ action: string }>({
          model: "platformAudit",
          where: [
            { field: "actorId", value: actorId },
            { field: "targetId", value: targetId },
          ],
        }),
      );
      assert.sameMembers(
        audit.map((row) => row.action),
        ["impersonate", "impersonate"],
      );
    }),
  );

  it.effect("keeps the developer role out of reach of organization administration", () =>
    Effect.gen(function* () {
      yield* provision("grants", "owner@grants.test");
      const owner = yield* acceptInvitation("owner@grants.test");
      yield* inviteMemberAs(owner.cookie, { email: "admin@grants.test", role: "admin" });
      const admin = yield* acceptInvitation("admin@grants.test");
      const ownerRow = yield* memberOf("owner@grants.test");
      const adminRow = yield* memberOf("admin@grants.test");
      const setRole = (cookie: string, memberId: string, role: string | ReadonlyArray<string>) =>
        callAuth(
          "/api/plana-auth/organization/update-member-role",
          postJson({ memberId, role }, newClient(), cookie),
        ).pipe(Effect.map((response) => response.status));

      assert.equal(yield* setRole(admin.cookie, adminRow.id, "admin,developer"), 400);
      assert.equal(yield* setRole(owner.cookie, ownerRow.id, ["owner", "developer"]), 400);
      assert.equal(yield* setRole(owner.cookie, adminRow.id, ["admin", "member"]), 403);
      const invited = yield* inviteMemberAs(owner.cookie, {
        email: "new@grants.test",
        role: "developer" as "member",
      });
      assert.equal(invited.status, 400);
      assert.equal((yield* memberOf("admin@grants.test")).role, "admin");

      yield* setPlatform("admin@grants.test", "developer");
      assert.equal(yield* setRole(owner.cookie, adminRow.id, "member"), 200);
      assert.equal((yield* memberOf("admin@grants.test")).role, "member");
    }),
  );

  it.effect("counts a person as active on verified evidence, with or without a password", () =>
    Effect.gen(function* () {
      const organizationId = yield* provision("activate", "owner@activate.test");
      const { userId, context } = yield* memberOf("owner@activate.test");
      const setVerified = (emailVerified: boolean) =>
        Effect.promise(() => context.internalAdapter.updateUser(userId, { emailVerified }));
      const ownerState = callAuth(
        "/api/plana-auth/plana/customer-setup",
        provisionRequest({
          stage: "dev",
          slug: "activate",
          name: "activate",
          organizationId,
          apply: true,
          invitation: {
            action: "resend",
            adminEmail: "owner@activate.test",
            inviterEmail: "noreply@plana.test",
          },
        }),
      ).pipe(Effect.flatMap(readJson));
      const found = Effect.promise(() =>
        context.internalAdapter.findUserByEmail("owner@activate.test"),
      );

      yield* setVerified(true);
      const before = sentEmails.length;
      assert.deepInclude(yield* ownerState, { owner: "active", invited: false });
      assert.equal(sentEmails.length, before);

      yield* setVerified(false);
      assert.deepInclude(yield* ownerState, { owner: "pending", invited: true });

      yield* acceptInvitation("owner@activate.test");
      assert.isTrue((yield* found)!.user.emailVerified);

      yield* setVerified(false);
      assert.deepInclude(yield* ownerState, { owner: "active", invited: false });
    }),
  );
});
