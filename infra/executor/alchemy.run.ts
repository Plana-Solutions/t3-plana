import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Docker from "@alchemy.run/docker";
import * as Infisical from "@alchemy.run/infisical";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { retain } from "alchemy/RemovalPolicy";
import * as Secrets from "alchemy/Secrets";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

// Upstream's published self-host image. Every deploy pulls the newest beta.
const EXECUTOR_IMAGE = "ghcr.io/usefulsoftwareco/executor-selfhost";
const CLOUDFLARED_IMAGE = "cloudflare/cloudflared:2026.11.0";
const PORT = 4400;

export default Alchemy.Stack(
  "PlanaExecutor",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Docker.providers()),
    state: Cloudflare.state(),
    secrets: [
      // "/" holds the Cloudflare login, "/executor-server" this stack's own values.
      ...["/", "/executor-server"].map((path) =>
        Infisical.Secrets(({ stage }) => ({
          project: "plana-policy-d-yib",
          environment: stage === "prod" ? "prod" : "dev",
          path,
        })),
      ),
      Secrets.DotEnv(),
    ],
  },
  Effect.gen(function* () {
    const hostname = yield* Config.NonEmptyString("EXECUTOR_HOSTNAME").pipe(
      Config.withDefault("executor-next.planasolutions.ai"),
    );
    const zoneName = yield* Config.NonEmptyString("EXECUTOR_ZONE_NAME").pipe(
      Config.withDefault("planasolutions.ai"),
    );
    // A tailnet name, so only machines on the tailnet can deploy.
    const sshTarget = yield* Config.NonEmptyString("EXECUTOR_DOCKER_SSH").pipe(
      Config.withDefault("root@plana-cognee-hel1"),
    );
    const authSecret = yield* Config.Redacted("BETTER_AUTH_SECRET");
    const encryptionKey = yield* Config.Redacted("EXECUTOR_ENCRYPTION_KEY");
    const url = `https://${hostname}`;

    // The Docker engine on the server, reached over SSH.
    const host = yield* Docker.Context("ExecutorHost", {
      docker: `host=ssh://${sshTarget}`,
    });

    // Executor's data. Kept if the stack is destroyed.
    const data = yield* Docker.Volume("ExecutorData", {
      context: host,
      name: "executor-data",
    }).pipe(retain());

    // Public address: a Cloudflare Tunnel, so no port is open on the server.
    const tunnel = yield* Cloudflare.Tunnel.Tunnel("ExecutorTunnel", {
      ingress: [{ hostname, service: `http://127.0.0.1:${PORT}` }, { service: "http_status:404" }],
    });
    const zone = Cloudflare.Zone.Zone.lookup({ name: zoneName });
    yield* Cloudflare.DNS.Record("ExecutorDns", {
      zoneId: zone.zoneId,
      name: hostname,
      type: "CNAME",
      content: Output.interpolate`${tunnel.tunnelId}.cfargotunnel.com`,
      proxied: true,
    });

    const image = yield* Docker.RemoteImage("ExecutorImage", {
      context: host,
      name: EXECUTOR_IMAGE,
      tag: "beta",
    });

    const executor = yield* Docker.Container("Executor", {
      context: host,
      name: "executor",
      image,
      init: true,
      restart: "unless-stopped",
      start: true,
      ports: [{ external: `127.0.0.1:${PORT}`, internal: PORT }],
      volumes: [{ hostPath: data.name, containerPath: "/app/data" }],
      environment: {
        BETTER_AUTH_URL: url,
        BETTER_AUTH_SECRET: authSecret,
        EXECUTOR_ENCRYPTION_KEY: encryptionKey,
        EXECUTOR_APPS_PLATFORM: "true",
        EXECUTOR_TRUSTED_PROXIES: "127.0.0.1",
      },
    });

    yield* Docker.Container("ExecutorTunnelConnector", {
      context: host,
      name: "executor-cloudflared",
      image: CLOUDFLARED_IMAGE,
      restart: "unless-stopped",
      start: true,
      networkMode: "host",
      command: ["tunnel", "--no-autoupdate", "run"],
      environment: { TUNNEL_TOKEN: tunnel.token },
    });

    return { url, containerName: executor.name };
  }),
);
