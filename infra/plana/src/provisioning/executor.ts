import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";
import type * as Cookies from "effect/http/Cookies";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { companyFileId } from "../projectFiles.ts";
import { readFileCredential } from "./storage.ts";
import { ensureCopy } from "./copy.ts";
import {
  Executor,
  Storage,
  type ExistingDevConfig,
  executorNextOrigin,
  projectId,
  type Block,
  type ProvisioningConfig,
  type OutcomeProfile,
  type Stage,
} from "./model.ts";

const directory = Schema.decodeUnknownEffect(
  Schema.Struct({
    groups: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        description: Schema.String,
        memberIds: Schema.Array(Schema.String),
      }),
    ),
    members: Schema.Array(
      Schema.Struct({ id: Schema.String, email: Schema.String, userId: Schema.String }),
    ),
  }),
);
const members = Schema.decodeUnknownEffect(
  Schema.Struct({
    members: Schema.Array(Schema.Struct({ id: Schema.String, role: Schema.String })),
  }),
);
const invitations = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      email: Schema.String,
      role: Schema.String,
      status: Schema.String,
    }),
  ),
);
const withId = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }));
const appAccess = Schema.Struct({
  app: Schema.String,
  revision: Schema.String,
  creator: Schema.NullOr(Schema.String),
  audience: Schema.Struct({
    kind: Schema.String,
    groups: Schema.optional(Schema.Array(Schema.String)),
  }),
});
const access = Schema.decodeUnknownEffect(appAccess);
const devAccess = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...appAccess.fields,
    canManage: Schema.Boolean,
    canUse: Schema.Boolean,
  }),
);
const decodeSettings = Schema.decodeUnknownEffect(
  Schema.Struct({
    settings: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        kind: Schema.String,
        set: Schema.Boolean,
        value: Schema.NullOr(Schema.String),
      }),
    ),
  }),
);
const settingsPath = (app: string) => "/dashboard/api/apps-host/apps/" + app + "/settings";
const connections = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      policy: Schema.Struct({ apps: Schema.Array(Schema.Struct({ app: Schema.String })) }),
    }),
  ),
);
const secretResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ secret: Schema.Struct({ secretValue: Schema.NonEmptyString }) }),
);
const signedIn = Schema.decodeUnknownEffect(
  Schema.Struct({ user: Schema.Struct({ id: Schema.String, email: Schema.String }) }),
);
const decodeExecutor = Schema.decodeUnknownEffect(Executor);

export type ExecutorConfig = Pick<
  ProvisioningConfig,
  | "infisicalToken"
  | "nextOrigin"
  | "nextOrg"
  | "nextDevelopers"
  | "nextMaintainer"
  | "nextPassword"
  | "propertyBase"
  | "propertyCommit"
>;

export const validateNextOrigin = Effect.fn("Provisioning.nextOrigin")(function* (
  stage: Stage,
  origin: string,
) {
  if (
    origin !== executorNextOrigin &&
    !(stage === "dev" && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
  ) {
    return yield* Effect.fail("Invalid Executor Next origin");
  }
  return origin;
});

const vault = (token: Redacted.Redacted<string>, stage: Stage) =>
  Effect.fn("Provisioning.secret")(function* (path: string, name: string, create?: string) {
    const params = { projectId, environment: stage, secretPath: path };
    const url = `https://eu.infisical.com/api/v4/secrets/${name}`;
    const request =
      create === undefined
        ? HttpClientRequest.get(url).pipe(
            HttpClientRequest.setUrlParams({ ...params, expandSecretReferences: false }),
          )
        : HttpClientRequest.post(url).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              ...params,
              secretValue: create,
              skipMultilineEncoding: true,
            }),
          );
    const response = yield* request.pipe(
      HttpClientRequest.bearerToken(Redacted.value(token)),
      HttpClient.execute,
    );
    if (response.status === 404 && create === undefined) return null;
    if (response.status !== 200 && response.status !== 201)
      return yield* Effect.fail("Secret unavailable");
    return (yield* secretResponse(yield* response.json)).secret.secretValue;
  });

const session = Effect.fn("Provisioning.session")(function* (origin: string, org: string) {
  const cookies = yield* Ref.make<ReadonlyArray<Cookies.Cookie>>([]);
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.withCookiesRef(cookies));
  return Effect.fn("Provisioning.request")(function* (
    path: string,
    body?: unknown,
    method: "POST" | "GET" | "PATCH" | "PUT" = body ? "POST" : "GET",
  ) {
    const request = HttpClientRequest.make(method)(origin + path).pipe(
      HttpClientRequest.setHeaders({ origin, "x-executor-organization": org }),
    );
    const send = client.execute(body ? HttpClientRequest.bodyJsonUnsafe(request, body) : request);
    let res = yield* send;
    // Better Auth rate-limits successive logins from the same host. Only
    // retry an explicitly refused sign-in, never a provisioning mutation.
    if (path === "/api/auth/sign-in/email" && res.status === 429) {
      const seconds = Number(res.headers["retry-after"] ?? res.headers["x-retry-after"]);
      if (Number.isInteger(seconds) && seconds >= 0 && seconds <= 60) {
        yield* Effect.sleep((seconds + 1) * 1000);
        res = yield* send;
      }
    }
    if (res.status !== 200 && res.status !== 201)
      return yield* Effect.fail("Executor request refused");
    return yield* res.json;
  });
});

const login = Effect.fn("Provisioning.login")(function* (
  request: Effect.Success<ReturnType<typeof session>>,
  email: string,
  password: string,
) {
  const { user } = yield* signedIn(yield* request("/api/auth/sign-in/email", { email, password }));
  if (user.email !== email) return yield* Effect.fail("Unexpected account");
  return user.id;
});

export const ensureCompanyConnection = Effect.fn("Provisioning.ensureCompanyConnection")(function* (
  bot: Effect.Success<ReturnType<typeof session>>,
  input: {
    readonly api: string;
    readonly key: string;
    readonly app: string;
    readonly source: string;
    readonly expected: string | undefined;
  },
) {
  const { api, key, app, source, expected } = input;
  if (expected !== undefined && expected !== key) return yield* Effect.fail("Wrong connection");
  const url = api + "/mcp-connections";
  const find = Effect.gen(function* () {
    const list = yield* connections(yield* bot(url));
    return list.find((entry) => entry.id === key);
  });
  let connection = yield* find;
  if (!connection && expected === undefined) {
    yield* bot(url, {
      id: key,
      name: key,
      apps: [
        {
          app,
          runsAs: [{ kind: "app" }],
          tools: { kind: "all" },
          events: { kind: "all" },
        },
      ],
    });
    connection = yield* find;
  }
  const grants = connection?.policy.apps;
  if (!grants?.some((grant) => grant.app === app) || grants.some((grant) => grant.app === source))
    return yield* Effect.fail("Wrong connection");
  return key;
});

const randomHex = (byteLength: number) =>
  Effect.sync(() => {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return Hex.encode(bytes);
  });

const reconcile = Effect.fn("Provisioning.reconcile")(function* (
  config: ExecutorConfig,
  input: {
    readonly stage: Stage;
    readonly orgId: string;
    readonly storage: Storage;
    readonly executor: Executor | null;
    readonly displayName?: string;
    readonly outcomeProfile: OutcomeProfile | null;
  },
  setStep: (step: Block) => void,
) {
  const { stage, orgId, storage, executor: expected } = input;
  const origin = yield* validateNextOrigin(stage, config.nextOrigin);
  const org = config.nextOrg;
  const developers = config.nextDevelopers;
  const source = expected?.source ?? config.propertyBase;
  const commit = expected?.commit ?? config.propertyCommit;
  const id = yield* companyFileId(orgId);
  const key = `plana-${stage}-${id}`;
  const email = key + "@bots.plana.invalid";
  const api = "/api/organizations/" + encodeURIComponent(org);
  const secret = vault(config.infisicalToken, stage);
  const admin = yield* session(origin, org);
  const owner = yield* login(admin, config.nextMaintainer, Redacted.value(config.nextPassword));
  const bot = yield* session(origin, org);
  const groups = () => admin(api + "/groups").pipe(Effect.flatMap(directory));
  let view = yield* groups();
  if (
    !view.groups.some((g) => g.id === developers) ||
    !view.members.some((m) => m.userId === owner)
  )
    return yield* Effect.fail("Wrong Executor directory");

  setStep("bot");
  let member = view.members.find((m) => m.email === email);
  const botKey = "BOT_" + id.toUpperCase();
  let password = yield* secret("/executor-bots", botKey);
  if (!member && !expected) {
    if (!password) {
      yield* secret("/executor-bots", botKey, yield* randomHex(32));
      password = yield* secret("/executor-bots", botKey);
    }
    if (!password) return yield* Effect.fail("Bot password unavailable");
    const pending = (yield* invitations(
      yield* admin("/api/auth/organization/list-invitations?organizationId=" + org),
    )).filter((i) => i.email === email && i.status === "pending");
    if (pending.length > 1 || (pending[0] && pending[0].role !== "member"))
      return yield* Effect.fail("Unexpected invitation");
    const invitation =
      pending[0] ??
      (yield* withId(
        yield* admin("/api/auth/organization/invite-member", {
          organizationId: org,
          email,
          role: "member",
        }),
      ));
    yield* bot("/api/auth/self-host/register", {
      name: key,
      email,
      password,
      invitation: invitation.id,
    });
    view = yield* groups();
    member = view.members.find((m) => m.email === email);
  }
  if (
    !member ||
    !password ||
    (expected && member.id !== expected.bot) ||
    member.userId !== (yield* login(bot, email, password))
  )
    return yield* Effect.fail("Bot mismatch");
  const roles = yield* members(
    yield* admin(
      `/api/auth/organization/list-members?organizationId=${org}&filterField=userId&filterValue=${member.userId}&filterOperator=eq`,
    ),
  );
  const membership = member.id;
  if (!roles.members.some((m) => m.id === membership && m.role === "member"))
    return yield* Effect.fail("Expected plain member");

  setStep("audience");
  const description = `${stage}/${orgId}`;
  if (!expected && !view.groups.some((g) => g.name === key || g.memberIds.includes(membership))) {
    yield* admin(api + "/groups", { name: key, description, memberIds: [membership] });
    view = yield* groups();
  }
  const matches = view.groups.filter((g) => g.memberIds.includes(membership) || g.name === key);
  const group = matches[0];
  if (
    matches.length !== 1 ||
    !group ||
    group.name !== key ||
    group.description !== description ||
    group.memberIds.length !== 1 ||
    group.memberIds[0] !== membership ||
    group.id === developers ||
    (expected && group.id !== expected.group)
  )
    return yield* Effect.fail("Unexpected group");

  setStep("copy");
  const copyKey = "COPY_" + id.toUpperCase();
  const intent = yield* secret("/executor-bots", copyKey);
  const profile = input.outcomeProfile;
  if (profile && !expected && !intent) {
    // Check compatibility before recording a copy intent that cannot be replayed.
    setStep("settings");
    const { settings } = yield* decodeSettings(yield* admin(settingsPath(source)));
    if (
      !settings.some((s) => s.name === "ASSESSMENT_OUTCOMES" && s.kind === "text") ||
      !settings.some((s) => s.name === "PLANA_FILE_SIGNING_SEED" && s.kind === "generated")
    )
      return yield* Effect.fail("Incompatible property template");
  }
  setStep("copy");
  const copy = yield* ensureCopy(admin, (value) => secret("/executor-bots", copyKey, value), {
    api,
    key,
    source,
    commit,
    expected: expected ?? undefined,
    stage,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    intent,
  });

  setStep("audience");
  const path = api + "/apps/" + copy.id + "/access";
  let acl = yield* access(yield* admin(path));
  if (acl.creator !== owner || acl.app !== copy.id)
    return yield* Effect.fail("Unexpected app owner");
  if (profile) {
    setStep("settings");
    const path = settingsPath(copy.id);
    const { settings } = yield* decodeSettings(yield* admin(path));
    const field = settings.find((s) => s.name === "ASSESSMENT_OUTCOMES");
    if (field?.kind !== "text" || (field.set ? field.value !== profile : expected !== null))
      return yield* Effect.fail("Wrong assessment profile");
    if (!field.set) {
      yield* admin(path + "/ASSESSMENT_OUTCOMES", { value: profile }, "PUT");
    }
  }

  setStep("audience");
  if (!expected && acl.audience.kind === "private") {
    yield* admin(
      path,
      { revision: acl.revision, audience: { kind: "groups", groups: [group.id, developers] } },
      "PATCH",
    );
    acl = yield* access(yield* admin(path));
  }
  const audience = acl.audience.groups ?? [];
  if (
    acl.audience.kind !== "groups" ||
    audience.length !== 2 ||
    !audience.includes(group.id) ||
    !audience.includes(developers)
  )
    return yield* Effect.fail("Unexpected audience");

  setStep("storage");
  yield* readFileCredential(config.infisicalToken, stage, orgId, storage);

  setStep("connection");
  const connection = yield* ensureCompanyConnection(bot, {
    api,
    key,
    app: copy.id,
    source,
    expected: expected?.connection,
  });
  return yield* decodeExecutor({
    group: group.id,
    bot: membership,
    app: copy.id,
    slug: copy.slug,
    source,
    commit,
    deployment: copy.hostDeployment,
    connection,
  });
});

const sameStorage = Schema.toEquivalence(Storage);
const sameExecutor = Schema.toEquivalence(Executor);

export const verifyDevAssignment = Effect.fn("Provisioning.verifyDevAssignment")(function* (
  config: ExistingDevConfig,
  input: Parameters<typeof reconcile>[1],
) {
  const { storage, executor, orgId } = config.assignment;
  const id = yield* companyFileId(orgId);
  if (
    input.stage !== "dev" ||
    input.orgId !== orgId ||
    storage.bucket !== "plana-files-dev-" + id ||
    storage.secret !== "R2_" + id.toUpperCase() ||
    storage.reader === storage.parent ||
    storage.account !== config.accountId ||
    !sameStorage(storage, input.storage) ||
    executor.connection !== "plana-dev-" + id ||
    executor.source !== config.propertyBase ||
    executor.commit !== config.propertyCommit ||
    executor.app === executor.source ||
    executor.slug === "property-base" ||
    (input.executor && !sameExecutor(executor, input.executor))
  )
    return yield* Effect.fail("conflict" as const);
  if (input.outcomeProfile && input.outcomeProfile !== config.assignment.assessment.profile)
    return yield* Effect.fail("settings" as const);
  return executor;
});

const deployedApp = Schema.decodeUnknownEffect(
  Schema.Struct({
    id: Schema.String,
    slug: Schema.String,
    hostDeployment: Schema.String,
  }),
);

export const verifyDevAccess = Effect.fn("Provisioning.verifyDevAccess")(function* (
  read: Effect.Success<ReturnType<typeof session>>,
  org: string,
  user: string,
  executor: Executor,
) {
  const roles = yield* members(
    yield* read(
      `/api/auth/organization/list-members?organizationId=${encodeURIComponent(org)}&filterField=userId&filterValue=${encodeURIComponent(user)}&filterOperator=eq`,
    ),
  );
  if (!roles.members.some((m) => m.id === executor.bot && m.role === "member"))
    return yield* Effect.fail("bot");
  const acl = yield* devAccess(
    yield* read(
      "/api/organizations/" + encodeURIComponent(org) + "/apps/" + executor.app + "/access",
    ),
  );
  if (acl.app !== executor.app || acl.canManage || !acl.canUse) return yield* Effect.fail("bot");
  return acl;
});

const checkDevBot = Effect.fn("Provisioning.checkDevBot")(function* (
  config: ExistingDevConfig,
  executor: Executor,
) {
  const { orgId } = config.assignment;
  const api = "/api/organizations/" + encodeURIComponent(config.nextOrg);
  const bot = yield* session(executorNextOrigin, config.nextOrg);
  const id = yield* companyFileId(orgId);
  const email = executor.connection + "@bots.plana.invalid";
  const password = yield* vault(config.infisicalToken, "dev")(
    "/executor-bots",
    "BOT_" + id.toUpperCase(),
  );
  if (!password) return yield* Effect.fail("bot");
  const user = yield* login(bot, email, password);
  const acl = yield* verifyDevAccess(bot, config.nextOrg, user, executor);
  const view = yield* directory(yield* bot(api + "/groups"));
  const groups = view.groups.filter((g) => g.memberIds.includes(executor.bot));
  const group = groups[0];
  if (
    !view.members.some((m) => m.id === executor.bot && m.userId === user && m.email === email) ||
    groups.length !== 1 ||
    !group ||
    group.id !== executor.group ||
    group.name !== executor.connection ||
    group.description !== "dev/" + orgId ||
    group.memberIds.length !== 1 ||
    group.id === config.nextDevelopers
  )
    return yield* Effect.fail("bot");
  const path = api + "/apps/" + executor.app;
  const current = yield* deployedApp(yield* bot(path));
  const audience = acl.audience.groups ?? [];
  const list = yield* connections(yield* bot(api + "/mcp-connections"));
  const link = list[0];
  if (
    current.id !== executor.app ||
    current.slug !== executor.slug ||
    current.hostDeployment !== executor.deployment ||
    acl.audience.kind !== "groups" ||
    audience.length !== 2 ||
    !audience.includes(group.id) ||
    !audience.includes(config.nextDevelopers) ||
    list.length !== 1 ||
    link?.id !== executor.connection ||
    link.policy.apps.length !== 1 ||
    link.policy.apps[0]?.app !== executor.app
  )
    return yield* Effect.fail("connection");
  yield* readFileCredential(config.infisicalToken, "dev", orgId, config.assignment.storage);
});

export const reconcileExecutor = Effect.fn("Provisioning.reconcileExecutor")(function* (
  config: ExecutorConfig | ExistingDevConfig,
  input: {
    readonly stage: Stage;
    readonly orgId: string;
    readonly storage: Storage;
    readonly executor: Executor | null;
    readonly displayName?: string;
    readonly outcomeProfile: OutcomeProfile | null;
  },
) {
  if ("assignment" in config) {
    const executor = yield* verifyDevAssignment(config, input);
    yield* checkDevBot(config, executor).pipe(
      Effect.mapError((error): Block => (error === "bot" ? "bot" : "connection")),
    );
    return executor;
  }
  let phase: Block = "directory";
  return yield* reconcile(config, input, (p) => {
    phase = p;
  }).pipe(Effect.catchCause(() => Effect.fail(phase)));
});
