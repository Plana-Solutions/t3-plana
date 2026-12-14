import { McpServer, Session, Settings } from "apps";
import { Effect, Layer, Redacted, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";
import { HttpClient, HttpClientRequest, HttpClientResponse, FetchHttpClient } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import {
  Api,
  type Command,
  Reporting,
  Identity,
  Invitation,
  Pinned,
  PolicyStatus,
  Status,
} from "./api.ts";
import skill from "./skills/plana-onboard/SKILL.md" with { type: "text" };

export const settings = Settings.declare({
  MAINTAINER_ORG: Settings.text("Internal Executor organization ID"),
  STAGE: Settings.text("Policy stage"),
  POLICY_ORIGIN: Settings.text("Policy HTTPS origin"),
  SETUP_TOKEN: Settings.secret("Customer setup only"),
});

const command = Effect.fn("Operations.command")(
  function* (input: Command) {
    const session = yield* Session.current;
    if (
      (session.role !== "owner" && session.role !== "admin") ||
      session.organization.id !== (yield* settings.MAINTAINER_ORG)
    ) {
      return yield* Effect.fail("Maintainer access required.");
    }
    const stage = yield* settings.STAGE;
    const origin = yield* settings.POLICY_ORIGIN;
    if (
      !(
        (stage === "prod" && origin === "https://policy.planasolutions.ai") ||
        ((stage === "dev" || stage === "staging") &&
          (origin === "https://plana-policy-api-" + stage + ".plana-marketing-site.workers.dev" ||
            (stage === "dev" &&
              /^https:\/\/plana-onboard-[a-z0-9-]+-dev\.plana-marketing-site\.workers\.dev$/.test(
                origin,
              ))))
      )
    ) {
      return yield* Effect.fail("Check the configured Policy origin and stage.");
    }
    const { name, slug, organizationId, action } = input;
    const response = yield* HttpClientRequest.post(
      origin + "/api/plana-auth/plana/customer-setup",
    ).pipe(
      HttpClientRequest.bearerToken(Redacted.value(yield* settings.SETUP_TOKEN)),
      HttpClientRequest.bodyJsonUnsafe({
        stage,
        name,
        slug,
        organizationId,
        apply: action !== "status",
        ...(action === "start" && {
          reportKey: input.reportKey,
          outcomeProfile: input.outcomeProfile,
        }),
        ...("adminEmail" in input
          ? {
              invitation: {
                action,
                adminEmail: input.adminEmail,
                inviterEmail: "noreply@planasolutions.ai",
              },
            }
          : action === "status" && !organizationId
            ? {}
            : { action }),
      }),
      HttpClient.execute,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    );
    if (response.status !== 200)
      return yield* Effect.fail(
        response.status === 409
          ? "Policy refused the action. Check the stage, company ID, owner and readiness."
          : "Policy is unavailable. Check status before retrying.",
      );
    return { ...(yield* HttpClientResponse.schemaBodyJson(PolicyStatus)(response)), stage };
  },
  Effect.catchCause((cause) => {
    const first = cause.reasons[0];
    return Effect.fail(
      first?._tag === "Fail" && typeof first.error === "string"
        ? first.error
        : "Check maintainer access and Policy settings.",
    );
  }),
);

const common = { success: Status, failure: Schema.String, dependencies: [HttpClient.HttpClient] };
const lookup = Schema.Struct({
  ...Identity,
  organizationId: Schema.optionalKey(Schema.NonEmptyString),
});
const tools = Toolkit.make(
  Tool.make("status", {
    ...common,
    parameters: lookup,
    description: "Check the company, provisioning step and owner without making changes.",
  }).annotate(Tool.Readonly, true),
  Tool.make("start", {
    ...common,
    parameters: Schema.Struct({ ...lookup.fields, ...Reporting }),
    description: "Start approved company provisioning. No invitation is sent.",
  }),
  Tool.make("resume", {
    ...common,
    parameters: Schema.Struct(Pinned),
    description: "Resume the failed step after resolving its blocker.",
  }),
  Tool.make("verify", {
    ...common,
    parameters: Schema.Struct(Pinned),
    description:
      "Recheck a ready company with fresh bot consent. Invitations wait for verification.",
  }),
  Tool.make("invite", {
    ...common,
    parameters: Schema.Struct(Invitation),
    description: "Send the first owner invitation only after explicit approval of the exact email.",
  }),
  Tool.make("resend", {
    ...common,
    parameters: Schema.Struct(Invitation),
    description: "Send a new link to a pending owner only after explicit resend approval.",
  }),
);
const handlers = tools.toLayer(
  Effect.succeed({
    status: (input) => command({ ...input, action: "status" }),
    start: (input) => command({ ...input, action: "start" }),
    resume: (input) => command({ ...input, action: "resume" }),
    verify: (input) => command({ ...input, action: "verify" }),
    invite: (input) => command({ ...input, action: "invite" }),
    resend: (input) => command({ ...input, action: "resend" }),
  }),
);
const mcp = Layer.mergeAll(
  // oxlint-disable-next-line t3code/no-raw-mcp-registration -- Executor Apps v2 owns this endpoint. Every handler checks Session.current in command.
  McpServer.toolkit(tools).pipe(Layer.provide(handlers)),
  McpServer.skill({ uri: "skill://plana-onboard/SKILL.md", files: { "SKILL.md": skill } }),
).pipe(
  Layer.provide(
    McpServer.layerHttpRequestScoped({
      name: "plana-operations",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
    }),
  ),
);
const group = HttpApiBuilder.group(Api, "operations", (handlers) =>
  handlers.handle("command", ({ payload }) =>
    command(payload).pipe(Effect.catch((error) => Effect.succeed({ error }))),
  ),
);
export const app = Layer.mergeAll(mcp, HttpApiBuilder.layer(Api).pipe(Layer.provide(group)));
