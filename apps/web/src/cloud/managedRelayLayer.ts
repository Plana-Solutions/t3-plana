import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { loadOrCreateProofKey } from "./dpop";

const RELAY_TOKEN_STORAGE_PREFIX = "t3code:relay-dpop-tokens:v1:";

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
  return {
    load: Effect.sync(() => {
      const store = storage();
      if (!store) return [];
      try {
        const raw = store.getItem(key);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const now = Date.now();
        return parsed.filter(
          (entry): entry is ManagedRelay.ManagedRelayAccessTokenCacheEntry =>
            entry !== null &&
            typeof entry === "object" &&
            typeof entry.clientId === "string" &&
            typeof entry.accessToken === "string" &&
            typeof entry.thumbprint === "string" &&
            typeof entry.expiresAtMillis === "number" &&
            entry.expiresAtMillis > now &&
            Array.isArray(entry.scopes),
        );
      } catch {
        return [];
      }
    }),
    save: (entries) =>
      Effect.sync(() => {
        const store = storage();
        if (!store) return;
        try {
          if (entries.length === 0) store.removeItem(key);
          else store.setItem(key, JSON.stringify(entries));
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

export const layer = (relayUrl: string) =>
  ManagedRelay.layer({
    relayUrl,
    clientId: RelayWebClientId,
    accessTokenStore: webAccessTokenStore(relayUrl),
  }).pipe(Layer.provideMerge(layerRelayDpopSigner));
