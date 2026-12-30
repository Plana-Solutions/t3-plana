// OpenCode also uses zero for unknown rates and subscriptions. Only its free models are unambiguous.
export function reportedCostUsd(cost: unknown, model: string | undefined) {
  if (typeof cost !== "number" || !Number.isFinite(cost)) return;
  if (cost > 0 || (cost === 0 && model && /^opencode(?:-go)?\/.+-free$/u.test(model))) return cost;
}
