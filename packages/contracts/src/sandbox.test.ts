import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  EnvironmentWakeResult,
  EnvironmentWakeRpcError,
  EnvironmentWakeTarget,
  SandboxEnsureRequest,
  SandboxEnsureResult,
  SandboxEnsureRpcError,
} from "./sandbox.ts";

const decodeWakeTarget = Schema.decodeUnknownExit(EnvironmentWakeTarget);
const decodeWakeResult = Schema.decodeUnknownExit(EnvironmentWakeResult);
const decodeWakeError = Schema.decodeUnknownExit(EnvironmentWakeRpcError);
const decodeEnsureRequest = Schema.decodeUnknownExit(SandboxEnsureRequest);
const decodeEnsureResult = Schema.decodeUnknownExit(SandboxEnsureResult);
const decodeEnsureError = Schema.decodeUnknownExit(SandboxEnsureRpcError);

describe("sandbox contracts", () => {
  it("validates environment wake targets and outcomes", () => {
    const target = decodeWakeTarget({ userId: " user_1 ", environmentId: " env_sandbox_1 " });
    expect(target._tag).toBe("Success");
    if (target._tag === "Success") {
      expect(target.value).toEqual({ userId: "user_1", environmentId: "env_sandbox_1" });
    }
    expect(decodeWakeTarget({ userId: " ", environmentId: "env_1" })._tag).toBe("Failure");
    expect(decodeWakeTarget({ userId: "user_1", environmentId: "" })._tag).toBe("Failure");

    expect(decodeWakeResult({ outcome: "noop" })._tag).toBe("Success");
    expect(decodeWakeResult({ outcome: "already_running" })._tag).toBe("Success");
    expect(decodeWakeResult({ outcome: "woken" })._tag).toBe("Success");
    expect(decodeWakeResult({ outcome: "unknown" })._tag).toBe("Failure");
  });

  it("validates sandbox ensure requests and result variants", () => {
    expect(decodeEnsureRequest({ userId: "user_1", linked: false })._tag).toBe("Success");
    expect(decodeEnsureRequest({ userId: " ", linked: true })._tag).toBe("Failure");

    expect(decodeEnsureResult({ status: "unavailable" })._tag).toBe("Success");
    expect(decodeEnsureResult({ status: "ready", environmentId: "env_1" })._tag).toBe("Success");
    expect(decodeEnsureResult({ status: "starting", environmentId: "env_1" })._tag).toBe("Success");
    expect(
      decodeEnsureResult({
        status: "needs_approval",
        environmentId: "env_1",
        verificationUri: "https://accounts.clerk.dev/oauth/device?user_code=ABCD-EFGH",
        userCode: "ABCD-EFGH",
      })._tag,
    ).toBe("Success");
    expect(
      decodeEnsureResult({
        status: "needs_approval",
        environmentId: "env_1",
        verificationUri: "https://accounts.clerk.dev/oauth/device",
        userCode: " ",
      })._tag,
    ).toBe("Failure");
  });

  it("derives RPC error messages from bounded fields without exposing optional legacy detail", () => {
    const wakeError = decodeWakeError({
      _tag: "EnvironmentWakeRpcError",
      environmentId: "env_1",
      reason: "wake_timed_out",
      detail: "sensitive upstream message",
    });
    expect(wakeError._tag).toBe("Success");
    if (wakeError._tag === "Success") {
      expect(wakeError.value.message).toBe("Environment 'env_1' wake failed: wake_timed_out");
    }

    const ensureError = decodeEnsureError({
      _tag: "SandboxEnsureRpcError",
      environmentId: "env_1",
      reason: "create_failed",
      detail: "quota exceeded for org",
    });
    expect(ensureError._tag).toBe("Success");
    if (ensureError._tag === "Success") {
      expect(ensureError.value.message).toBe(
        "Sandbox for environment 'env_1' could not be ensured: create_failed",
      );
    }
  });
});
