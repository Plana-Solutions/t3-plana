// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");

const readRepoFile = (relPath: string): string =>
  NodeFS.readFileSync(NodePath.join(REPO_ROOT, relPath), "utf8");

const sha256 = (content: string): string =>
  NodeCrypto.createHash("sha256").update(content).digest("hex");

/**
 * Upstream `.github/` files mirrored into `.depot/` with Depot-specific adjustments.
 * When an upstream merge updates one of these hashes, port the upstream change into the
 * matching `.depot/` file (preserving the Depot adjustments) and update the hash here.
 */
const ADAPTED_UPSTREAM_SOURCES: ReadonlyArray<{
  readonly upstream: string;
  readonly depot: string;
  readonly sha256: string;
}> = [
  {
    upstream: ".github/workflows/ci.yml",
    depot: ".depot/workflows/ci.yml",
    sha256: "755a355cd0fd35c9c467710ad6f62c7cb4c20896622004056e2839733662a395",
  },
  {
    upstream: ".github/workflows/agent-context-budget.yml",
    depot: ".depot/workflows/agent-context-budget.yml",
    sha256: "2dc26da6798810735f3b3e5f07374d1b4880e0ab7ae22f51cf657e6fd585e3f1",
  },
  {
    upstream: ".github/actions/setup-ci-deps/action.yml",
    depot: ".depot/actions/setup-ci-deps/action.yml",
    sha256: "d601cc6ec2d2a80dff2e575a0b53ba6b59d3ae40b8349e2df301f3235c6abb9b",
  },
];

const EXACT_MIRRORED_ACTIONS: ReadonlyArray<{
  readonly upstream: string;
  readonly depot: string;
}> = [
  {
    upstream: ".github/actions/ci-changes/action.yml",
    depot: ".depot/actions/ci-changes/action.yml",
  },
  {
    upstream: ".github/actions/setup-apt-mirrors/action.yml",
    depot: ".depot/actions/setup-apt-mirrors/action.yml",
  },
];

const extractWorkflowJobNames = (yaml: string): ReadonlyArray<string> => {
  const jobsStart = yaml.match(/^jobs:\s*$/m);
  if (jobsStart?.index === undefined) return [];
  const afterJobs = yaml.slice(jobsStart.index + jobsStart[0].length);
  const jobNames: Array<string> = [];
  for (const line of afterJobs.split(/\r?\n/)) {
    if (/^\S/.test(line) && !line.startsWith("#")) break;
    const match = line.match(/^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
    if (match?.[1] !== undefined) {
      jobNames.push(match[1]);
    }
  }
  return jobNames.toSorted();
};

const DOCUMENTED_DEPOT_CI_OMITTED_JOBS = new Set<string>(["mobile_native_static_analysis"]);

describe("Depot CI parity with upstream .github/", () => {
  it.each(EXACT_MIRRORED_ACTIONS)(
    "keeps $depot byte-identical to $upstream",
    ({ upstream, depot }) => {
      expect(
        readRepoFile(depot),
        `${depot} drifted from ${upstream}. Fix: copy ${upstream} to ${depot}.`,
      ).toBe(readRepoFile(upstream));
    },
  );

  it.each(ADAPTED_UPSTREAM_SOURCES)(
    "tracks upstream changes to $upstream in $depot",
    ({ upstream, depot, sha256: expectedHash }) => {
      const actualHash = sha256(readRepoFile(upstream));
      expect(
        actualHash,
        `${upstream} changed upstream (sha256=${actualHash}). ` +
          `Fix: port the upstream diff into ${depot} (keeping Depot deltas), then update the pinned hash in scripts/depot-ci-parity.test.ts.`,
      ).toBe(expectedHash);
    },
  );

  it("keeps the same CI job set in .depot/workflows/ci.yml (minus documented macOS omissions)", () => {
    const upstreamJobs = extractWorkflowJobNames(readRepoFile(".github/workflows/ci.yml")).filter(
      (job) => !DOCUMENTED_DEPOT_CI_OMITTED_JOBS.has(job),
    );
    const depotJobs = extractWorkflowJobNames(readRepoFile(".depot/workflows/ci.yml"));
    expect(depotJobs).toEqual(upstreamJobs);
  });

  it("preserves required Depot adjustments in .depot/workflows/ci.yml", () => {
    const ci = readRepoFile(".depot/workflows/ci.yml");
    expect(ci).not.toMatch(/runs-on:\s*(?:blacksmith-|macos-)/);
    expect(ci).not.toContain("./.github/actions/");
    expect(ci).not.toMatch(/^\s*id-token:\s*write\b/m);
    expect(ci).toContain("task-cache-write-token:");
    expect(ci).toContain("vp run graft:check");
  });

  it("preserves required Depot adjustments in .depot/workflows/agent-context-budget.yml", () => {
    const budget = readRepoFile(".depot/workflows/agent-context-budget.yml");
    expect(budget).not.toMatch(/runs-on:\s*(?:blacksmith-|macos-)/);
  });

  it("preserves required Depot adjustments in .depot/actions/setup-ci-deps/action.yml", () => {
    const setup = readRepoFile(".depot/actions/setup-ci-deps/action.yml");
    expect(setup).toContain("task-cache-write-token:");
    expect(setup).toContain("github.repository == 'Plana-Solutions/t3-plana'");
    expect(setup).not.toContain("github.repository == 'pingdotgg/t3code'");
  });
});
