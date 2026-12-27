import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import * as SandboxEnsure from "../relay/sandboxEnsure.ts";
import { createRuntimeCommand } from "./runtime.ts";

export function createSandboxEnsureAtoms<R, E>(
  runtime: Atom.AtomRuntime<SandboxEnsure.SandboxEnsure | R, E>,
) {
  const stateAtom = runtime.atom(
    Stream.unwrap(SandboxEnsure.SandboxEnsure.pipe(Effect.map((service) => service.state))),
    { initialValue: SandboxEnsure.IDLE_SANDBOX_ENSURE_STATE },
  );
  const stateValueAtom = Atom.make((get) =>
    AsyncResult.getOrElse(get(stateAtom), () => SandboxEnsure.IDLE_SANDBOX_ENSURE_STATE),
  ).pipe(Atom.withLabel("sandbox-ensure-value"));

  const retry = createRuntimeCommand(runtime, {
    label: "sandbox-ensure:retry",
    concurrency: { mode: "singleFlight", key: () => "retry" },
    execute: (_input: void, registry) =>
      SandboxEnsure.SandboxEnsure.pipe(
        Effect.flatMap((service) => service.retryLinked),
        Effect.tap(() => Effect.sync(() => registry.refresh(stateAtom))),
      ),
  });

  return {
    stateAtom,
    stateValueAtom,
    retry,
  };
}
