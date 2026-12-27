import { ManagedPolicyDocument } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const policyJson = Schema.fromJsonString(ManagedPolicyDocument);
export const encodePolicyJson = Schema.encodeEffect(policyJson);
export const decodeStoredPolicyJson = Schema.decodeUnknownEffect(policyJson);

// Unknown keys may be restrictions this version cannot enforce.
const strict = { onExcessProperty: "error" } as const;
export const decodePolicyJsonExit = Schema.decodeUnknownExit(policyJson, strict);
export const decodePolicyExit = Schema.decodeUnknownExit(ManagedPolicyDocument, strict);
export const decodePolicy = Schema.decodeUnknownEffect(ManagedPolicyDocument, strict);

const encoder = new TextEncoder();
export const policyDigest = Effect.fn("policyDigest")(function* (document: ManagedPolicyDocument) {
  const json = yield* encodePolicyJson(document).pipe(Effect.orDie);
  return yield* (yield* Digest.Digest).digestHex(Digest.sha256, encoder.encode(json));
});
