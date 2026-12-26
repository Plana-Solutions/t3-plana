// Dependency-free so other stacks and scripts (infra/plana, scripts/executor-seed.ts) can import it.
export const executorName = (stage: string) => {
  if (stage === "prod") return "executor";
  const slug = stage
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "");
  if (slug.length === 0) throw new Error("Executor stage must contain a letter or digit");
  return `executor-${slug}`;
};

export const executorHostname = (stage: string) =>
  `${stage === "prod" ? "executor-next" : `${executorName(stage)}-dev`}.planasolutions.ai`;

export const executorOrigin = (stage: string) => `https://${executorHostname(stage)}`;
