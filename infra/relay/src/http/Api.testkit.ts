import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { RelayApi, RelayClientAuth, RelayClientPrincipal } from "@t3tools/contracts/relay";

import * as RelayHttpApi from "./Api.ts";
import * as Devices from "../agentActivity/Devices.ts";
import * as RelayPolicyProxy from "../environments/RelayPolicyProxy.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinker from "../environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as ManagedTunnelLimits from "../environments/ManagedTunnelLimits.ts";
import * as SandboxWake from "../environments/SandboxWake.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";

export const relaySettings: RelayConfiguration.RelayConfiguration["Service"] = {
  relayIssuer: "https://relay.example.test",
  apns: {
    teamId: "apns-team",
    keyId: "apns-key",
    privateKey: Redacted.make("apns-private-key"),
    bundleId: "com.example.t3",
    environment: "sandbox",
  },
  clerkSecretKey: Redacted.make("clerk-secret-key"),
  clerkPublishableKey: "pk_test_test",
  planaAuthIssuer: "https://dashboard.plana.test",
  planaAuthAudience: "t3-code-relay",
  apnsDeliveryJobSigningSecret: Redacted.make("apns-delivery-secret"),
  cloudMintPrivateKey: Redacted.make("cloud-mint-private-key"),
  cloudMintPublicKey: "cloud-mint-public-key",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
};

const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const serve = (routes: Layer.Layer<never, never, HttpRouter.HttpRouter>) =>
  Effect.acquireRelease(
    Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
    (app) => Effect.promise(app.dispose),
  ).pipe(
    Effect.map(
      ({ handler }) =>
        (path: string, body?: unknown, headers?: Record<string, string>) =>
          Effect.promise(() =>
            handler(
              new Request(new URL(path, relaySettings.relayIssuer), {
                method: body === undefined ? "GET" : "POST",
                headers: { "content-type": "application/json", ...headers },
                ...(body !== undefined && { body: encodeBody(body) }),
              }),
            ),
          ),
    ),
  );

const enrollmentDb = (pending?: () => boolean, spent?: () => boolean) =>
  Layer.succeed(RelayDb.RelayDb, {
    select: (fields: object) => ({
      from: () => ({
        where: () => ({
          limit: () =>
            Effect.sync(() => (("jti" in fields ? spent?.() : pending?.()) ? [fields] : [])),
        }),
      }),
    }),
  } as unknown as RelayDb.RelayDb["Service"]);

export const clientApi = (input: {
  orgId?: string;
  deletionPending?: () => boolean;
  devices?: Partial<Devices.Devices["Service"]>;
  links?: Partial<EnvironmentLinks.EnvironmentLinks["Service"]>;
  linker?: Partial<EnvironmentLinker.EnvironmentLinker["Service"]>;
  wake?: Partial<SandboxWake.SandboxWake["Service"]>;
}) => {
  const handlers = RelayHttpApi.layerClientApi.pipe(
    HttpRouter.provideRequest(
      Layer.mergeAll(
        Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
        Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
        Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
        Layer.mock(RelayDb.RelayTransactions, {}),
        Layer.mock(HookInbox.HookInbox, {}),
      ),
    ),
    Layer.provide([
      Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
      NodeCryptoLayer.layer,
      Layer.mock(RelayTokens.RelayTokens, {
        resolveDpopAccessTokenScopes: () => null,
        issueLinkChallenge: ({ userId, environmentId }) =>
          Effect.succeed(`grant:${userId}:${environmentId}`),
      }),
      Layer.mock(EnvironmentLinker.EnvironmentLinker, input.linker ?? {}),
      Layer.mock(EnvironmentLinks.EnvironmentLinks, input.links ?? {}),
      Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
      Layer.mock(Devices.Devices, input.devices ?? {}),
      Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
      Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
      Layer.mock(HostRequests.HostRequests, {}),
      input.wake
        ? Layer.mock(SandboxWake.SandboxWake, {
            ...input.wake,
          })
        : SandboxWake.layerNoop,
      enrollmentDb(input.deletionPending),
    ]),
    Layer.provideMerge(
      Layer.succeed(RelayClientAuth, {
        clientBearer: (effect) =>
          Effect.provideService(effect, RelayClientPrincipal, {
            userId: "user-1",
            token: "test-token",
            ...(input.orgId && { orgId: input.orgId }),
          }),
      }),
    ),
  );
  return serve(
    HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
      Layer.provide([handlers, HttpServer.layerServices]),
    ),
  ).pipe(
    Effect.map(
      (request) => (path: string, body?: unknown) =>
        request(path, body, { authorization: "Bearer test-token" }),
    ),
  );
};

export const hostApi = (input: {
  spent?: () => boolean;
  verifyLinkChallenge?: RelayTokens.RelayTokens["Service"]["verifyLinkChallenge"];
  policy?: RelayPolicyProxy.RelayPolicyProxy["Service"]["getForUser"];
  deletionPending?: () => boolean;
  allowCreate: HostRequests.HostRequestRateLimiter["Service"]["allowCreate"];
  linker?: Partial<EnvironmentLinker.EnvironmentLinker["Service"]>;
  requests?: Partial<HostRequests.HostRequests["Service"]>;
}) =>
  serve(
    HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.hostEnrollment)).pipe(
      Layer.provide([
        HttpServer.layerServices,
        RelayHttpApi.layerHostEnrollmentApi.pipe(
          Layer.provide([
            Layer.mock(RelayTokens.RelayTokens, {
              resolveDpopAccessTokenScopes: () => null,
              verifyLinkChallenge: input.verifyLinkChallenge ?? (() => Effect.succeed(null)),
            }),
            enrollmentDb(input.deletionPending, input.spent),
            Layer.mock(RelayPolicyProxy.RelayPolicyProxy, {
              getForUser: input.policy ?? (() => Effect.succeed({ _tag: "NotFound" as const })),
            }),
            Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
            Layer.mock(HostRequests.HostRequests, input.requests ?? {}),
            Layer.succeed(HostRequests.HostRequestRateLimiter, { allowCreate: input.allowCreate }),
            Layer.mock(EnvironmentLinker.EnvironmentLinker, input.linker ?? {}),
          ]),
        ),
      ]),
    ),
  );
