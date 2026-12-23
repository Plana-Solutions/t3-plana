import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  RelayDpopAccessTokenScope,
  RelayPublicClientId,
  RelayWebClientId,
} from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { loadOrCreateProofKey } from "./dpop";

const RELAY_TOKEN_STORAGE_PREFIX = "t3code:relay-dpop-tokens:v1:";

const ManagedRelayAccessTokenCacheEntrySchema = Schema.Struct({
  accountId: Schema.String,
  clientId: RelayPublicClientId,
  relayUrl: Schema.String,
  thumbprint: Schema.String,
  scopes: Schema.Array(RelayDpopAccessTokenScope),
  accessToken: Schema.String,
  expiresAtMillis: Schema.Number,
});

const ManagedRelayAccessTokenCacheSchema = Schema.fromJsonString(
  Schema.Array(ManagedRelayAccessTokenCacheEntrySchema),
);
const decodeAccessTokenCache = Schema.decodeUnknownOption(ManagedRelayAccessTokenCacheSchema);
const encodeAccessTokenCache = Schema.encodeOption(ManagedRelayAccessTokenCacheSchema);

const layerRelayDpopSigner = DpopProof.layerSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: loadOrCreateProofKey(),
});

function webAccessTokenStore(relayUrl: string): ManagedRelay.ManagedRelayAccessTokenStore {
  const key = `${RELAY_TOKEN_STORAGE_PREFIX}${relayUrl}`;
  const storage = () => {
    try {
      return typeof window !== "undefined" ? window.sessionStorage : null;
    } catch {
      return null;
    }
  };
  const readRaw = () => {
    try {
      return storage()?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };
  return {
    load: Effect.gen(function* () {
      const raw = yield* Effect.sync(readRaw);
      if (!raw) return [];
      const parsed = decodeAccessTokenCache(raw);
      if (Option.isNone(parsed)) return [];
      const now = yield* Clock.currentTimeMillis;
      return parsed.value.filter((entry) => entry.expiresAtMillis > now);
    }),
    save: (entries) =>
      Effect.sync(() => {
        const store = storage();
        if (!store) return;
        try {
          if (entries.length === 0) {
            store.removeItem(key);
            return;
          }
          const encoded = encodeAccessTokenCache(entries);
          if (Option.isSome(encoded)) {
            store.setItem(key, encoded.value);
          }
        } catch {
          // Ignore storage quota / privacy mode errors.
        }
      }),
    clear: Effect.sync(() => {
      try {
        storage()?.removeItem(key);
      } catch {
        // Ignore storage errors.
      }
    }),
  };
}

export function clearWebAccessTokenStore(): void {
  try {
    if (typeof window === "undefined") return;
    const store = window.sessionStorage;
    for (let i = store.length - 1; i >= 0; i--) {
      const key = store.key(i);
      if (key?.startsWith(RELAY_TOKEN_STORAGE_PREFIX)) store.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
}

export const layer = (relayUrl: string) =>
  ManagedRelay.layer({
    relayUrl,
    clientId: RelayWebClientId,
    accessTokenStore: webAccessTokenStore(relayUrl),
  }).pipe(Layer.provideMerge(layerRelayDpopSigner));
