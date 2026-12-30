import { sha256 } from "@noble/hashes/sha2";
import * as Hex from "effect/encoding/Hex";

/**
 * Hashes an identifier before it reaches analytics. Clients and the server both
 * use it, so one Connect account gives the same owner id on every surface.
 */
export const hashTelemetryId = (value: string): string =>
  Hex.encode(sha256(new TextEncoder().encode(value)));

export const planaOrganizationId = (orgId: string): string => hashTelemetryId(`plana:org:${orgId}`);

/** True for a `hashTelemetryId` result. The server accepts only this shape from clients. */
export const isTelemetryIdHash = (value: string): boolean => /^[0-9a-f]{64}$/u.test(value);

// The Worker and Executor gateway must agree on the W3C trace even when two organizations reuse a run ID.
export const agentTraceId = (revision: string, runHash: string) =>
  hashTelemetryId(revision + ":" + runHash).slice(0, 32);
