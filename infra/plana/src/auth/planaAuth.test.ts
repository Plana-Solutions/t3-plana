import { Memory } from "@alchemy.run/better-auth";
import { assert, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { makePolicyHttpHandler } from "../http.ts";
import { PolicyKek, layerMemory } from "../service.ts";
import { provisionCustomer } from "./customers.ts";
import type { PlanaEmail } from "./email.ts";
import * as PlanaAuth from "./planaAuth.ts";
import { makePlanaTokenVerifier } from "./planaToken.ts";

const AUTH_URL = "https://dashboard.plana.test";
const AUDIENCE = "https://relay.plana.test";
const PASSWORD = "a-long-enough-passphrase";

const sentEmails: PlanaEmail[] = [];

const settings: PlanaAuth.PlanaAuthSettings = {
  baseURL: AUTH_URL,
  audience: AUDIENCE,
  sendEmail: (email) => Effect.sync(() => void sentEmails.push(email)),
  secret: Redacted.make("plana-auth-test-secret-with-enough-entropy"),
};

const requestRuntime = RuntimeContext.of({
  Type: "worker",
  id: "plana-auth-test",
  env: {},
  get: () => Effect.undefined,
  set: (id) => Effect.succeed(id),
});

const testLayer = Layer.mergeAll(
  PlanaAuth.layer(settings).pipe(Layer.provide(Memory())),
  layerMemory.pipe(
    Layer.provide(
      Layer.succeed(PolicyKek, {
        kek: Redacted.make("test-master-kek-32-bytes-minimum-entropy"),
        keyVersion: 1,
      }),
    ),
  ),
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

/** Follows the emailed link like a browser would, and returns the token it lands on. */
const tokenFromEmailedLink = Effect.fn("test.tokenFromEmailedLink")(function* (
  email: PlanaEmail,
  clientIp: string,
) {
  const link = new URL(
    email.template === "invitation" ? email.variables.inviteLink : email.variables.resetLink,
  );
  const landed = yield* callAuth(`${link.pathname}${link.search}`, {
    headers: { "x-forwarded-for": clientIp },
  });
  assert.equal(landed.status, 302);
  const location = new URL(landed.headers.get("location") ?? "");
  assert.equal(location.origin + location.pathname, `${AUTH_URL}/set-password`);
  const token = location.searchParams.get("token");
  assert.isNotNull(token);
  return token!;
});

const signIn = Effect.fn("test.signIn")(function* (email: string, password: string) {
  const clientIp = newClient();
  const response = yield* callAuth(
    "/api/auth/sign-in/email",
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
  const token = yield* tokenFromEmailedLink(lastEmailTo(email, "invitation"), clientIp);
  const reset = yield* callAuth(
    "/api/auth/reset-password",
    postJson({ newPassword: PASSWORD, token }, clientIp),
  );
  assert.equal(reset.status, 200);
  const session = yield* signIn(email, PASSWORD);
  assert.equal(session.status, 200);
  return session;
});

const tokenFor = Effect.fn("test.tokenFor")(function* (cookie: string) {
  const response = yield* callAuth("/api/auth/token", {
    headers: { cookie, "x-forwarded-for": newClient() },
  });
  assert.equal(response.status, 200);
  return ((yield* readJson(response)) as { token: string }).token;
});

const inviteMemberAs = Effect.fn("test.inviteMemberAs")(function* (
  cookie: string,
  body: { email: string; role: "admin" | "member" },
) {
  return yield* callAuth("/api/auth/plana/invite-member", postJson(body, newClient(), cookie));
});

const provision = Effect.fn("test.provision")(function* (
  slug: string,
  adminEmail: string,
  name = slug,
) {
  const auth = yield* PlanaAuth.PlanaAuth;
  const raw = yield* auth.auth;
  const result = yield* Effect.promise(() =>
    provisionCustomer(
      raw,
      { sendEmail: settings.sendEmail, redirectTo: `${AUTH_URL}/set-password` },
      { slug, name, adminEmail, inviter: { name: "Plana", email: "noreply@plana.test" } },
    ),
  );
  return result.organizationId;
});

const callPolicy = Effect.fn("test.callPolicy")(function* (
  method: "GET" | "PUT",
  orgId: string,
  token?: string,
) {
  const verifyPlanaToken = yield* makePlanaTokenVerifier({ issuer: AUTH_URL, audience: AUDIENCE });
  const response = yield* makePolicyHttpHandler({ verifyPlanaToken }).pipe(
    withRequest(`https://policy.plana.test/v1/orgs/${orgId}/policy`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      ...(method === "PUT"
        ? { body: JSON.stringify({ schemaVersion: 1, organization: "Genova" }) }
        : {}),
    }),
  );
  return HttpServerResponse.toWeb(response);
});

const decodeKeySet = Schema.decodeUnknownEffect(Jwks.KeySet);
const Claims = Schema.Struct({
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
  const jwks = yield* callAuth("/api/auth/jwks");
  const keySet = yield* decodeKeySet(yield* readJson(jwks));
  return yield* Jwt.verifyWithKeySet(Claims, token, {
    issuer: AUTH_URL,
    audience,
    algorithms: ["EdDSA"],
  }).pipe(Effect.provideServiceEffect(Jwks.Jwks, Jwks.makeLocal(keySet)));
});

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
        const verified = yield* verifyFromJwks(yield* tokenFor(session.cookie), AUDIENCE);
        assert.equal(verified.claims.email, "anna@genova.test");
        assert.equal(verified.claims.org_id, orgId);
        assert.equal(verified.claims.org_role, "owner");

        const reused = yield* callAuth(
          "/api/auth/reset-password",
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
        "/api/auth/request-password-reset",
        postJson(
          { email: "fia@forgetful.test", redirectTo: `${AUTH_URL}/set-password` },
          newClient(),
        ),
      );
      assert.equal(requested.status, 200);
      const reset = lastEmailTo("fia@forgetful.test", "reset-password");
      assert.equal(reset.subject, "Återställ ditt lösenord för Plana");
    }),
  );

  it.effect("lets an admin write the policy and a member only read it", () =>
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
      assert.equal(
        memberInvitation.template === "invitation" && memberInvitation.variables.role,
        "Medlem",
      );

      const ownerToken = yield* tokenFor(owner.cookie);
      const memberToken = yield* tokenFor(member.cookie);
      assert.equal((yield* callPolicy("PUT", orgId, ownerToken)).status, 200);
      assert.equal((yield* callPolicy("GET", orgId, memberToken)).status, 200);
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
        "/api/auth/sign-up/email",
        postJson(
          { email: "walk-in@elsewhere.test", password: PASSWORD, name: "Walk In" },
          newClient(),
        ),
      );
      assert.isAtLeast(signUp.status, 400);
      assert.equal((yield* signIn("walk-in@elsewhere.test", PASSWORD)).status, 401);

      const created = yield* callAuth(
        "/api/auth/organization/create",
        postJson({ name: "Globex", slug: "globex" }, newClient(), owner.cookie),
      );
      assert.equal(created.status, 403);

      const renamed = yield* callAuth(
        "/api/auth/organization/update",
        postJson({ data: { slug: "globex" } }, newClient(), owner.cookie),
      );
      assert.equal(renamed.status, 400);

      const deleted = yield* callAuth(
        "/api/auth/organization/delete",
        postJson({ organizationId: "anything" }, newClient(), owner.cookie),
      );
      assert.equal(deleted.status, 404);

      const invitedByStandardRoute = yield* callAuth(
        "/api/auth/organization/invite-member",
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

      const members = yield* callAuth("/api/auth/organization/get-full-organization", {
        headers: { cookie: owner.cookie, "x-forwarded-for": newClient() },
      });
      const full = (yield* readJson(members)) as {
        members: ReadonlyArray<{ id: string; user: { email: string } }>;
      };
      const tempMember = full.members.find((entry) => entry.user.email === "temp@umbrella.test");
      assert.isDefined(tempMember);
      const removed = yield* callAuth(
        "/api/auth/organization/remove-member",
        postJson({ memberIdOrEmail: tempMember!.id }, newClient(), owner.cookie),
      );
      assert.equal(removed.status, 200);

      const afterRemoval = yield* callAuth("/api/auth/token", {
        headers: { cookie: temp.cookie, "x-forwarded-for": newClient() },
      });
      assert.equal(afterRemoval.status, 401);
    }),
  );
});
