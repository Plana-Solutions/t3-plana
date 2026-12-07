import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Docker from "@alchemy.run/docker";
import * as Infisical from "@alchemy.run/infisical";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Random } from "alchemy/Random";
import { retain } from "alchemy/RemovalPolicy";
import * as Secrets from "alchemy/Secrets";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

// Upstream's published self-host image, run as upstream documents it. Every deploy pulls the newest beta.
const EXECUTOR_IMAGE = "ghcr.io/usefulsoftwareco/executor-selfhost";
const CLOUDFLARED_IMAGE = "cloudflare/cloudflared:2026.11.0";
const PORT = 4400;
const INFISICAL_PROJECT = "plana-policy-d-yib";
// Writing a secret needs the project's ID, reading accepts its slug.
const INFISICAL_PROJECT_ID = "44700023-a45c-40a7-9f95-2ca69713cce2";
const INFISICAL_PATH = "/executor-server";
// A network only Executor and the tunnel connector share, with the connector at a fixed address.
const SUBNET = "172.30.44.0/24";
const CONNECTOR_ADDRESS = "172.30.44.10";

export default Alchemy.Stack(
  "PlanaExecutor",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Docker.providers(), Infisical.providers()),
    state: Cloudflare.state(),
    secrets: [
      // "/" holds the Cloudflare login.
      Infisical.Secrets(({ stage }) => ({
        project: INFISICAL_PROJECT,
        environment: stage === "prod" ? "prod" : "dev",
        path: "/",
      })),
      Secrets.DotEnv(),
    ],
  },
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    const prod = stage === "prod";
    const name = prod ? "executor" : `executor-${stage}`;
    const hostname = yield* Config.NonEmptyString("EXECUTOR_HOSTNAME").pipe(
      Config.withDefault(`${prod ? "executor-next" : name}.planasolutions.ai`),
    );
    const zoneName = yield* Config.NonEmptyString("EXECUTOR_ZONE_NAME").pipe(
      Config.withDefault("planasolutions.ai"),
    );
    // A tailnet name, so only machines on the tailnet can deploy.
    const sshTarget = yield* Config.NonEmptyString("EXECUTOR_DOCKER_SSH").pipe(
      Config.withDefault("root@plana-cognee-hel1"),
    );
    const url = `https://${hostname}`;

    // Executor would make its own keys in the volume. We make them here so Infisical holds a copy
    // that survives the volume, which upstream asks for with supplied keys.
    const authSecret = yield* Random("AuthSecret");
    const encryptionKey = yield* Random("EncryptionKey");
    for (const [id, key, value] of [
      ["AuthSecretCopy", "BETTER_AUTH_SECRET", authSecret.text],
      ["EncryptionKeyCopy", "EXECUTOR_ENCRYPTION_KEY", encryptionKey.text],
    ] as const) {
      yield* Infisical.Secret(id, {
        project: INFISICAL_PROJECT_ID,
        environment: prod ? "prod" : "dev",
        path: INFISICAL_PATH,
        name: key,
        value,
      });
    }

    // The Docker engine on the server, reached over SSH.
    const host = yield* Docker.Context("ExecutorHost", {
      docker: `host=ssh://${sshTarget}`,
    });
    const network = yield* Docker.Network("ExecutorNetwork", {
      context: host,
      name: `${name}-net`,
      ipam: { config: [{ subnet: SUBNET }] },
    });
    // Executor's data. Kept if the stack is destroyed.
    const data = yield* Docker.Volume("ExecutorVolume", {
      context: host,
      name: `${name}-data-v2`,
    }).pipe(retain());

    // Public address: a Cloudflare Tunnel into the private network. No port is open on the server.
    const tunnel = yield* Cloudflare.Tunnel.Tunnel("ExecutorTunnel", {
      ingress: [{ hostname, service: `http://${name}:${PORT}` }, { service: "http_status:404" }],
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
      name,
      image,
      init: true,
      restart: "unless-stopped",
      start: true,
      networks: [{ name: network.name }],
      volumes: [{ hostPath: data.name, containerPath: "/app/data" }],
      environment: {
        BETTER_AUTH_URL: url,
        BETTER_AUTH_SECRET: authSecret.text,
        EXECUTOR_ENCRYPTION_KEY: encryptionKey.text,
        EXECUTOR_APPS_PLATFORM: "true",
        // Only the tunnel connector may speak for visitors' addresses.
        EXECUTOR_TRUSTED_PROXIES: CONNECTOR_ADDRESS,
      },
    });
    yield* Docker.Container("ExecutorTunnelConnector", {
      context: host,
      name: `${name}-cloudflared`,
      image: CLOUDFLARED_IMAGE,
      restart: "unless-stopped",
      start: true,
      networks: [{ name: network.name, ipv4Address: CONNECTOR_ADDRESS }],
      command: ["tunnel", "--no-autoupdate", "run"],
      environment: { TUNNEL_TOKEN: tunnel.token },
    });

    return { url, containerName: executor.name };
  }),
);
