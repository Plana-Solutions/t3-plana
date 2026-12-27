import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { sessionStore } from "../lib/sessionStore";
import { loadOrCreateProofKey } from "./dpop";

const tokens = sessionStore(
  "t3code:relay-dpop-tokens:v1:",
  Schema.Array(ManagedRelay.ManagedRelayAccessTokenCacheEntry),
);

const layerRelayDpopSigner = DpopProof.layerSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: loadOrCreateProofKey(),
});

function webAccessTokenStore(
  relayUrl: string,
): ManagedRelay.ManagedRelayAccessTokenStore | undefined {
  if (!tokens) return;
  const clear = Effect.ignore(tokens.remove(relayUrl));
  return {
    load: tokens.get(relayUrl).pipe(
      Effect.map(Option.getOrElse(() => [])),
      Effect.orElseSucceed(() => []),
    ),
    save: (entries) => (entries.length ? Effect.ignore(tokens.set(relayUrl, entries)) : clear),
    clear,
  };
}

export function clearWebAccessTokenStore(): void {
  if (tokens) Effect.runSync(Effect.ignore(tokens.clear));
}

export const layer = (relayUrl: string) => {
  const accessTokenStore = webAccessTokenStore(relayUrl);
  return ManagedRelay.layer({
    relayUrl,
    clientId: RelayWebClientId,
    ...(accessTokenStore && { accessTokenStore }),
  }).pipe(Layer.provideMerge(layerRelayDpopSigner));
};
