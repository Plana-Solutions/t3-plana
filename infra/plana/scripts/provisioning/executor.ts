import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import type * as Cookies from "effect/http/Cookies";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { companyFileId, orgPrefix } from "../../src/projectFiles.ts";
import {
  executorNextOrigin,
  projectId,
  type Task,
  type Block,
  Executor,
} from "../../src/provisioning/model.ts";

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
const apps = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      slug: Schema.String,
      name: Schema.String,
      repository: Schema.NullOr(Schema.String),
      hostDeployment: Schema.optional(Schema.NullOr(Schema.String)),
      copiedFrom: Schema.NullOr(
        Schema.Struct({ reference: Schema.String, commit: Schema.NullOr(Schema.String) }),
      ),
    }),
  ),
);
const access = Schema.decodeUnknownEffect(
  Schema.Struct({
    app: Schema.String,
    revision: Schema.String,
    creator: Schema.NullOr(Schema.String),
    audience: Schema.Struct({
      kind: Schema.String,
      groups: Schema.optional(Schema.Array(Schema.String)),
    }),
  }),
);
const settings = Schema.decodeUnknownEffect(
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
const scope = Schema.Struct({
  kind: Schema.Literal("selected"),
  names: Schema.Array(Schema.String),
});
const connections = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      policy: Schema.Struct({
        apps: Schema.Array(
          Schema.Struct({
            app: Schema.String,
            runsAs: Schema.Array(Schema.Struct({ kind: Schema.String })),
            tools: scope,
            events: scope,
          }),
        ),
      }),
    }),
  ),
);
const Reader = Schema.Struct({
  R2_BUCKET: Schema.NonEmptyString,
  R2_ENDPOINT: Schema.NonEmptyString,
  R2_ORG_PREFIX: Schema.NonEmptyString,
  R2_ACCESS_KEY_ID: Schema.NonEmptyString,
  R2_SECRET_ACCESS_KEY: Schema.NonEmptyString,
});
const reader = Schema.decodeUnknownEffect(Schema.fromJsonString(Reader));
const secretResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ secret: Schema.Struct({ secretValue: Schema.NonEmptyString }) }),
);
const signedIn = Schema.decodeUnknownEffect(
  Schema.Struct({ user: Schema.Struct({ id: Schema.String, email: Schema.String }) }),
);
const decodeExecutor = Schema.decodeUnknownEffect(Executor);
export const assessmentTools = [
  "assessments.list",
  "assessments.save",
  "assessments.recordOutcome",
];
const propertyTools = [
  "list_items",
  "overview",
  "show_files",
  "show_case",
  "show_property",
  "files.list",
  "files.presign",
  "cases.list",
  "cases.get",
  "cases.create",
  "cases.update",
  "cases.setState",
  "cases.comment",
  "cases.candidates",
  "properties.list",
  "properties.get",
  "properties.create",
  "properties.update",
  "desks.list",
  "desks.create",
];

const vault = Effect.fn("Provisioning.vault")(function* (task: Task) {
  const auth = yield* Config.Redacted("INFISICAL_TOKEN");
  return Effect.fn("Provisioning.secret")(function* (path: string, name: string, create?: string) {
    const params = { projectId, environment: task.stage, secretPath: path };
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
      HttpClientRequest.bearerToken(Redacted.value(auth)),
      HttpClient.execute,
    );
    if (response.status === 404 && create === undefined) return null;
    if (response.status !== 200 && response.status !== 201)
      return yield* Effect.fail("Secret unavailable");
    return (yield* secretResponse(yield* response.json)).secret.secretValue;
  });
});

export const nextOrigin = Effect.fn("Provisioning.nextOrigin")(function* (stage: Task["stage"]) {
  const url = yield* Config.String("PLANA_NEXT_ORIGIN").pipe(
    Config.withDefault(executorNextOrigin),
  );
  if (url !== executorNextOrigin && !(stage === "dev" && /^http:\/\/127\.0\.0\.1:\d+$/.test(url)))
    return yield* Effect.fail("Invalid Executor Next origin");
  return url;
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
    // Better Auth rate-limits successive logins from the same runner. Only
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

const reconcile = Effect.fn("Provisioning.reconcile")(function* (
  task: Task,
  setStep: (step: Block) => void,
) {
  const { stage, orgId, storage, executor: expected } = task;
  if (!storage) return yield* Effect.fail("Storage missing");
  const origin = yield* nextOrigin(stage);
  const org = yield* Config.NonEmptyString("PLANA_NEXT_ORG");
  const developers = yield* Config.NonEmptyString("PLANA_NEXT_DEVELOPERS");
  const source = expected?.source ?? (yield* Config.NonEmptyString("PLANA_PROPERTY_BASE"));
  const commit = expected?.commit ?? (yield* Config.NonEmptyString("PLANA_PROPERTY_COMMIT"));
  const id = yield* companyFileId(orgId);
  const key = `plana-${stage}-${id}`;
  const email = key + "@bots.plana.invalid";
  const api = "/api/organizations/" + encodeURIComponent(org);
  const secret = yield* vault(task);
  const admin = yield* session(origin, org);
  const owner = yield* login(
    admin,
    yield* Config.NonEmptyString("PLANA_NEXT_MAINTAINER"),
    Redacted.value(yield* Config.Redacted("PLANA_NEXT_PASSWORD")),
  );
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
      const bytes = yield* (yield* SecureRandom.SecureRandom).randomBytes(32);
      yield* secret("/executor-bots", botKey, Hex.encode(bytes));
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
  const list = () => admin(api + "/apps").pipe(Effect.flatMap(apps));
  let available = yield* list();
  const base = available.find((a) => a.id === source);
  if (!base?.hostDeployment || !base.repository) return yield* Effect.fail("Base unavailable");
  let copies = available.filter((a) => a.name === key);
  const copyKey = "COPY_" + id.toUpperCase();
  const intent = yield* secret("/executor-bots", copyKey);
  if (!expected && !copies.length && !intent) {
    // Refuse an incompatible template before recording the irreversible copy intent.
    const template = yield* settings(
      yield* admin("/dashboard/api/apps-host/apps/" + source + "/settings"),
    );
    const required = Object.keys(Reader.fields);
    if (task.reportingId) required.push("ASSESSMENT_OUTCOMES");
    if (required.some((name) => !template.settings.some((field) => field.name === name)))
      return yield* Effect.fail("Incompatible property template");
    // The copy endpoint has no idempotency key. A lost response can only
    // be reconciled by observing the copy, never by repeating the POST.
    yield* secret("/executor-bots", copyKey, source + "/" + commit);
    yield* admin(api + "/apps/copies", { name: key, from: { app: source } });
    available = yield* list();
    copies = available.filter((a) => a.name === key);
  } else if (intent !== source + "/" + commit) return yield* Effect.fail("Check copy intent");
  const copy = copies[0];
  if (
    copies.length !== 1 ||
    !copy?.hostDeployment ||
    copy.id === source ||
    !copy.repository ||
    copy.repository === base.repository ||
    copy.copiedFrom?.reference !== "app:" + source ||
    copy.copiedFrom.commit !== commit ||
    (expected &&
      (expected.app !== copy.id ||
        expected.deployment !== copy.hostDeployment ||
        expected.slug !== copy.slug))
  )
    return yield* Effect.fail("Check independent copy");

  setStep("audience");
  const path = api + "/apps/" + copy.id + "/access";
  let acl = yield* access(yield* admin(path));
  if (acl.creator !== owner || acl.app !== copy.id)
    return yield* Effect.fail("Unexpected app owner");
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

  setStep("settings");
  const entry = yield* reader(yield* secret("/executor-files", storage.secret));
  if (
    entry.R2_BUCKET !== storage.bucket ||
    entry.R2_ACCESS_KEY_ID !== storage.reader ||
    entry.R2_ORG_PREFIX !== orgPrefix(orgId) ||
    entry.R2_ENDPOINT !== `https://${storage.account}.eu.r2.cloudflarestorage.com`
  )
    return yield* Effect.fail("Wrong company reader");
  const settingsPath = "/dashboard/api/apps-host/apps/" + copy.id + "/settings";
  const fields = (yield* settings(yield* admin(settingsPath))).settings;
  const assessments = fields.some((field) => field.name === "ASSESSMENT_OUTCOMES");
  if (!assessments && (task.reportingId || task.outcomeProfile === "property"))
    return yield* Effect.fail("Upgrade the property template before provisioning");
  const values = { ...entry, ...(assessments && { ASSESSMENT_OUTCOMES: task.outcomeProfile }) };
  for (const [name, value] of Object.entries(values)) {
    const field = fields.find((f) => f.name === name);
    const kind = name.includes("KEY") ? "secret" : "text";
    if (
      field?.kind !== kind ||
      (field.set && kind === "text" && field.value !== value) ||
      (expected && !field.set)
    )
      return yield* Effect.fail("Wrong app settings");
    if (!field.set) yield* admin(settingsPath + "/" + name, { value }, "PUT");
  }
  setStep("connection");
  const connection = key;
  const policy = {
    app: copy.id,
    runsAs: [{ kind: "app" }],
    tools: {
      kind: "selected",
      names: assessments ? [...propertyTools, ...assessmentTools] : propertyTools,
    },
    events: { kind: "selected", names: ["case.changed", "property.changed"] },
  };
  const url = api + "/mcp-connections";
  let scoped = yield* connections(yield* bot(url));
  if (!expected && !scoped.length) {
    yield* bot(url, { id: connection, name: key, apps: [policy] });
    scoped = yield* connections(yield* bot(url));
  }
  if (
    scoped.length !== 1 ||
    scoped[0]?.id !== connection ||
    !Equal.equals(scoped[0].policy.apps, [policy]) ||
    (expected && expected.connection !== connection)
  )
    return yield* Effect.fail("Wrong connection");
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

export const reconcileExecutor = Effect.fn("Provisioning.reconcileExecutor")(function* (
  task: Task,
) {
  let phase: Block = "directory";
  return yield* reconcile(task, (p) => {
    phase = p;
  }).pipe(Effect.catchCause(() => Effect.fail(phase)));
});
