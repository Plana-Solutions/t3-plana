import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import {
  applyInstanceConfig,
  ensureCliOAuthApplication,
  ensureJwtTemplate,
  relayJwtTemplateClaims,
  type ClerkTarget,
} from "./clerk-setup.ts";

/** Answers `clerk api` reads from a fixed instance and records every call. */
const fakeClerk = (responses: Readonly<Record<string, unknown>>) => {
  const calls: Array<ReadonlyArray<string>> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      // Drop `npx --yes clerk@<version>`; the rest is what the Clerk CLI sees.
      const args = ("args" in command ? command.args : [])
        .filter((arg) => typeof arg === "string")
        .slice(2);
      calls.push(args);
      const endpoint = args[args.indexOf("api") + 1] ?? "";
      const isRead = args.includes("api") && !args.includes("-X");
      const stdout = isRead ? JSON.stringify(responses[endpoint] ?? []) : '{"client_id":"new"}';
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  const layer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  return { calls, layer };
};

const writesOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter((args) => args.includes("-X") || args.includes("patch"));

const target = (apply: boolean): ClerkTarget => ({
  app: { appId: "app_test", instance: "prod" },
  apply,
});

it.effect("sends no write without --apply", () => {
  const clerk = fakeClerk({
    "/jwt_templates": [{ id: "jtmp_1", name: "t3-relay", claims: { aud: "t3-code-relay" } }],
  });
  return Effect.gen(function* () {
    yield* applyInstanceConfig(target(false));
    yield* ensureJwtTemplate(target(false), "t3-relay", "t3-code-relay");
    yield* ensureCliOAuthApplication(target(false), "Plana CLI");

    const writes = writesOf(clerk.calls);
    assert.lengthOf(writes, 3);
    for (const args of writes) {
      assert.include(args, "--dry-run");
      assert.notInclude(args, "--yes");
    }
    for (const args of clerk.calls) {
      assert.deepEqual(args.slice(-6), [
        "--app",
        "app_test",
        "--instance",
        "prod",
        "--mode",
        "agent",
      ]);
    }
  }).pipe(Effect.scoped, Effect.provide(clerk.layer));
});

it.effect("patches only organization settings with a secret key", () => {
  const clerk = fakeClerk({});
  return Effect.gen(function* () {
    yield* applyInstanceConfig({ app: null, apply: false });
    const [args] = clerk.calls;
    assert.notInclude(args!, "--app");
    const body = JSON.parse(args![args!.indexOf("--json") + 1]!);
    assert.deepEqual(Object.keys(body), ["organization_settings"]);
  }).pipe(Effect.scoped, Effect.provide(clerk.layer));
});

it.effect("leaves an up-to-date template alone and updates the existing OAuth app", () => {
  const clerk = fakeClerk({
    "/jwt_templates": {
      data: [{ id: "jtmp_1", name: "t3-relay", claims: relayJwtTemplateClaims("t3-code-relay") }],
    },
    "/oauth_applications": {
      data: [{ id: "oa_1", name: "Plana CLI", client_id: "public_client" }],
    },
  });
  return Effect.gen(function* () {
    yield* ensureJwtTemplate(target(true), "t3-relay", "t3-code-relay");
    yield* ensureCliOAuthApplication(target(true), "Plana CLI");

    const writes = writesOf(clerk.calls);
    assert.lengthOf(writes, 1);
    assert.includeMembers([...writes[0]!], ["/oauth_applications/oa_1", "PATCH", "--yes"]);
    const body = JSON.parse(writes[0]![writes[0]!.indexOf("-d") + 1]!);
    assert.isTrue(body.device_authorization_grant_enabled);
    assert.isTrue(body.public);
  }).pipe(Effect.scoped, Effect.provide(clerk.layer));
});
