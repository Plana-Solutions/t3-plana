import type {
  ProviderAdapterV2TurnInput,
  ProviderModelResponse,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

// Response details are transient. Never persist them in the event log or fan them out to clients.
export class ModelResponses {
  private readonly turns = new Map<string, Map<string, ProviderModelResponse>>();
  private count = 0;

  readonly observe: NonNullable<ProviderAdapterV2TurnInput["onModelResponse"]> = (
    turnId,
    response,
  ) => {
    if (this.count >= 256) return;
    const calls = this.turns.get(turnId) ?? new Map<string, ProviderModelResponse>();
    const key = response.id ?? String(calls.size);
    if (!calls.has(key)) this.count++;
    calls.set(key, response);
    this.turns.set(turnId, calls);
  };

  take(turnId: string) {
    const calls = this.turns.get(turnId);
    if (!calls) return [];
    this.turns.delete(turnId);
    this.count -= calls.size;
    return [...calls.values()];
  }
}

export class ResponseObservers extends Context.Reference<Map<string, ModelResponses> | undefined>(
  "t3/telemetry/ResponseObservers",
  { defaultValue: () => undefined },
) {}

export const layer = Layer.sync(ResponseObservers, () => new Map<string, ModelResponses>());
