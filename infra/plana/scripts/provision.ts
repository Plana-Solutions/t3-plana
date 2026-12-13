#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Terminal from "effect/Terminal";
import { Command, Flag, Prompt } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { Task, Block, type Receipt } from "../src/provisioning/model.ts";
import { deployStorage } from "./provisioning/storage.ts";
import { reconcileExecutor } from "./provisioning/executor.ts";
import { verify, type Consent } from "./provisioning/verify.ts";

const decodeTask = Schema.decodeUnknownEffect(Schema.NullOr(Task));
const decodeAck = Schema.decodeUnknownEffect(
  Schema.Struct({ accepted: Schema.Literal(true), blocked: Schema.NullOr(Block) }),
);
const runTask = Effect.fn("Provisioning.runTask")(function* (task: Task, consent?: Consent) {
  if (task.step === "storage") {
    const storage = yield* deployStorage(task).pipe(
      Effect.catchCause(() => Effect.fail("storage" as const)),
    );
    return { kind: "storage", storage } satisfies Receipt;
  }
  if (task.step === "executor")
    return { kind: "executor", executor: yield* reconcileExecutor(task) } satisfies Receipt;
  if (!consent) return yield* Effect.fail("consent" as const);
  return yield* verify(task, consent);
});

export const processNext = Effect.fn("Provisioning.processNext")(function* (
  stage: Task["stage"],
  consent?: Consent,
) {
  const origin = yield* Config.NonEmptyString("PLANA_POLICY_URL");
  const token = yield* Config.Redacted("PLANA_RUNNER_TOKEN");
  const url = new URL("/v1/internal/provision", origin);
  if (url.protocol !== "https:" || url.origin !== origin)
    return yield* Effect.fail("Invalid Policy origin");
  const request = Effect.fn("Provisioning.runnerRequest")(function* (body: unknown) {
    const res = yield* HttpClientRequest.post(url).pipe(
      HttpClientRequest.bearerToken(Redacted.value(token)),
      HttpClientRequest.bodyJsonUnsafe(body),
      HttpClient.execute,
    );
    if (res.status !== 200) return yield* Effect.fail("Runner request refused");
    return yield* res.json;
  });
  const task = yield* decodeTask(yield* request({ stage, action: "claim" }));
  if (!task) return false;
  if (task.stage !== stage) return yield* Effect.fail("Stage mismatch");
  const { orgId, step, lease } = task;
  const receipt = yield* runTask(task, consent).pipe(
    Effect.catch((reason) => Effect.succeed({ kind: "blocked", reason } satisfies Receipt)),
  );
  const ack = yield* decodeAck(
    yield* request({ action: "complete", stage, orgId, step, lease, receipt }),
  );
  yield* Console.log({ orgId, stage, step, outcome: ack.blocked ?? "submitted" });
  return true;
});

const command = Command.make(
  "provision",
  {
    stage: Flag.Literals("stage", ["dev", "staging", "prod"]),
    once: Flag.Boolean("once").pipe(Flag.withDefault(false)),
    interactive: Flag.Boolean("interactive").pipe(Flag.withDefault(false)),
  },
  Effect.fn("Provisioning.run")(function* ({ stage, once, interactive }) {
    const terminal = yield* Terminal.Terminal;
    const services = yield* Effect.context<Prompt.Environment>();
    const consent: Consent = (url, connection) =>
      terminal
        .display(
          `Authorize only ${connection} as its dedicated bot in a private browser.\n${url}\n`,
        )
        .pipe(
          Effect.andThen(Prompt.Password({ message: "Paste the loopback redirect URL here" })),
          Effect.provideContext(services),
          Effect.catchCause(() => Effect.fail("consent" as const)),
        );
    while (true) {
      const work = yield* processNext(stage, interactive ? consent : undefined).pipe(
        Effect.catchCause(() =>
          Effect.fail("Provisioning unavailable. Check status before resuming."),
        ),
      );
      if (once) return;
      if (!work) yield* Effect.sleep("5 seconds");
    }
  }),
);

if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  );
}
