import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";

import {
  deleteControlPlaneSecretEffect,
  fetchControlPlaneStateEffect,
  policyAdminHttpLayer,
  publishControlPlaneStateEffect,
  saveControlPlaneSecretEffect,
} from "../planaPolicyAdmin.logic";

const policyAdminAtomRuntime = Atom.runtime(policyAdminHttpLayer);
const policyAdminMutationScheduler = createAtomCommandScheduler();

export const fetchControlPlaneStateCommand = createRuntimeCommand(policyAdminAtomRuntime, {
  label: "web:plana-policy:load",
  concurrency: { mode: "latest", key: () => "load" },
  execute: (
    input: Parameters<typeof fetchControlPlaneStateEffect>[0] & {
      readonly scope: Parameters<typeof fetchControlPlaneStateEffect>[1];
    },
  ) => fetchControlPlaneStateEffect(input, input.scope),
});

export const publishControlPlaneStateCommand = createRuntimeCommand(policyAdminAtomRuntime, {
  label: "web:plana-policy:publish",
  scheduler: policyAdminMutationScheduler,
  concurrency: { mode: "serial", key: () => "mutate" },
  execute: (input: Parameters<typeof publishControlPlaneStateEffect>[0]) =>
    publishControlPlaneStateEffect(input),
});

export const saveControlPlaneSecretCommand = createRuntimeCommand(policyAdminAtomRuntime, {
  label: "web:plana-policy:save-secret",
  scheduler: policyAdminMutationScheduler,
  concurrency: { mode: "serial", key: () => "mutate" },
  execute: (input: Parameters<typeof saveControlPlaneSecretEffect>[0]) =>
    saveControlPlaneSecretEffect(input),
});

export const deleteControlPlaneSecretCommand = createRuntimeCommand(policyAdminAtomRuntime, {
  label: "web:plana-policy:delete-secret",
  scheduler: policyAdminMutationScheduler,
  concurrency: { mode: "serial", key: () => "mutate" },
  execute: (input: Parameters<typeof deleteControlPlaneSecretEffect>[0]) =>
    deleteControlPlaneSecretEffect(input),
});
