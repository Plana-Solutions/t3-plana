import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { MunicipalityCode } from "./model.ts";

const files = Schema.NonEmptyArray(
  Schema.Struct({
    path: Schema.NonEmptyString,
    content: Schema.String,
    encoding: Schema.optionalKey(Schema.Literal("base64")),
  }),
);
const deployment = Schema.decodeUnknownEffect(
  Schema.Struct({ id: Schema.NonEmptyString, sourceCommit: Schema.NonEmptyString, files }),
);
const workspace = Schema.decodeUnknownEffect(
  Schema.Struct({ revision: Schema.Struct({ commit: Schema.NonEmptyString }), files }),
);
const created = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.NonEmptyString }));
const legacyOrigins = {
  prod: "https://policy.planasolutions.ai",
  staging: "https://plana-policy-api-staging.plana-marketing-site.workers.dev",
  dev: "https://plana-policy-api-dev.plana-marketing-site.workers.dev",
};
const managed = Schema.decodeUnknownEffect(
  Schema.Struct({
    apps: Schema.Array(
      Schema.Struct({
        app: Schema.Struct({
          id: Schema.NonEmptyString,
          name: Schema.String,
          slug: Schema.NonEmptyString,
          repository: Schema.NullOr(Schema.String),
          hostDeployment: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      }),
    ),
  }),
);

const identical = (
  original: ReadonlyArray<(typeof files.Type)[number]>,
  candidate: typeof files.Type,
) => {
  const paths = new Map(original.map((file) => [file.path, file]));
  return (
    paths.size === original.length &&
    candidate.length === original.length &&
    candidate.every((file) => {
      const match = paths.get(file.path);
      return (
        match &&
        match.content === file.content &&
        match.encoding === file.encoding &&
        paths.delete(file.path)
      );
    })
  );
};

const isMunicipalityCode = Schema.is(MunicipalityCode);
const municipalPolicy = (content: string, code: string) => {
  const marker = "__PLANA_MUNICIPALITY_CODE__";
  if (
    !isMunicipalityCode(code) ||
    content.split(marker).length !== 2 ||
    !content.includes("PLANA_FILE_SIGNING_SEED: Settings.generated()")
  )
    return null;
  return content.replace(marker, code);
};

export const ensureCopy = Effect.fn("Provisioning.ensureCopy")(function* <E, F, R>(
  request: (path: string, body?: unknown) => Effect.Effect<unknown, E>,
  remember: (intent: string) => Effect.Effect<unknown, F, R>,
  input: {
    api: string;
    key: string;
    displayName?: string;
    municipalityCode?: string;
    requireLegacyPolicy?: boolean;
    stage?: "dev" | "staging" | "prod";
    source: string;
    commit: string;
    intent: string | null;
    expected?: { app: string; deployment: string; slug: string } | undefined;
  },
) {
  const { api, key, source, commit, intent, expected } = input;
  const root = api + "/apps";
  // Executor's /apps omits managed apps outside the caller's usage groups.
  const listManaged = Effect.gen(function* () {
    const directory = yield* managed(yield* request(api + "/resources?view=managed"));
    return directory.apps.map(({ app }) => app);
  });
  const available = yield* listManaged;
  const base = available.find((a) => a.id === source);
  if (!base?.hostDeployment || !base.repository) return yield* Effect.fail("Base unavailable");
  const name = input.displayName ?? key;
  const matches = available.filter((a) => (expected ? a.id === expected.app : a.name === name));
  if (matches.length > 1 || (intent !== null && intent !== source + "/" + commit))
    return yield* Effect.fail("Check copy intent");
  if (expected) {
    const copy = matches[0];
    if (
      intent &&
      copy &&
      copy.id === expected.app &&
      copy.id !== source &&
      copy.repository !== base.repository &&
      copy.hostDeployment === expected.deployment &&
      copy.slug === expected.slug
    )
      return { ...copy, hostDeployment: expected.deployment };
    return yield* Effect.fail("Company assignment changed");
  }

  // Apps v2 can have a host deployment but no SDK activeVersion. In that case
  // /apps/copies takes the working branch, including unpublished edits.
  const running = yield* deployment(yield* request(root + "/" + source + "/source"));
  if (running.id !== base.hostDeployment || running.sourceCommit !== commit)
    return yield* Effect.fail("Base deployment changed");
  // Pinned templates without PLANA_POLICY_STAGE used a literal origin.
  const policy = running.files.find((file) => file.path === "policy.ts" && !file.encoding);
  const { municipalityCode, stage } = input;
  const legacy = Object.values(legacyOrigins).find((origin) =>
    municipalityCode !== undefined
      ? policy?.content.includes(`const origin = "${origin}";`)
      : policy?.content.trim() === `export const policyOrigin = "${origin}";`,
  );
  if (input.requireLegacyPolicy && !legacy)
    return yield* Effect.fail(
      municipalityCode ? "Incompatible municipal template" : "Incompatible property template",
    );
  const content =
    policy && municipalityCode !== undefined
      ? municipalPolicy(policy.content, municipalityCode)
      : policy?.content;
  if (municipalityCode !== undefined && !content)
    return yield* Effect.fail("Incompatible municipal template");
  const snapshotFiles = running.files.map((file) =>
    file === policy && content
      ? {
          ...file,
          content: stage && legacy ? content.replace(legacy, legacyOrigins[stage]) : content,
        }
      : file,
  );
  let copy = matches[0];
  if (!intent && !copy) {
    yield* remember(source + "/" + commit);
    const saved = yield* created(yield* request(root, { name, files: snapshotFiles }));
    copy = (yield* listManaged).find((a) => a.id === saved.id && a.name === name);
  } else if (!intent) return yield* Effect.fail("Untracked app");
  if (!copy || copy.id === source || copy.repository === base.repository)
    return yield* Effect.fail("Check independent copy");

  const target = root + "/" + copy.id;
  const snapshot = yield* workspace(yield* request(target + "/workspace"));
  if (!identical(snapshotFiles, snapshot.files)) return yield* Effect.fail("Working files changed");
  if (!copy.hostDeployment) {
    yield* request(target + "/deploy", { commit: snapshot.revision.commit });
  }
  const deployed = yield* deployment(yield* request(target + "/source"));
  if (
    (copy.hostDeployment && copy.hostDeployment !== deployed.id) ||
    deployed.sourceCommit !== snapshot.revision.commit ||
    !identical(snapshotFiles, deployed.files)
  )
    return yield* Effect.fail("Check deployed copy");
  return { ...copy, hostDeployment: deployed.id };
});
