import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { ProjectSlug } from "@t3tools/contracts/sandbox";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import {
  orgProjectsPrefix,
  projectFileKey,
  projectFilesPrefix,
  projectOutputKey,
  projectOutputsPrefix,
  signProjectFilesToken,
  verifyProjectFilesToken,
} from "./projectFiles.ts";
import { signSandboxBackupToken } from "./sandboxBackup.ts";

const key = Redacted.make("backup-key");
const environmentId = EnvironmentId.make("env-0123456789abcdef01234567");
const acme = { environmentId, orgId: "org_2AcmeAcmeAcme", userId: "user_acme" };
const slug = ProjectSlug.make("helgafjall");

describe("project file paths", () => {
  it("keeps uploads and outputs under the org's human paths", () => {
    expect(orgProjectsPrefix(acme.orgId)).toBe("orgs/org_2AcmeAcmeAcme/projects/");
    expect(projectFilesPrefix(acme.orgId, slug)).toBe(
      "orgs/org_2AcmeAcmeAcme/projects/helgafjall/files/",
    );
    expect(projectOutputsPrefix(acme.orgId, slug)).toBe(
      "orgs/org_2AcmeAcmeAcme/projects/helgafjall/outputs/",
    );
    expect(projectFileKey(acme.orgId, slug, "Genova - Piloter/Ritningar/Plan 1 – kök.pdf")).toBe(
      "orgs/org_2AcmeAcmeAcme/projects/helgafjall/files/Genova - Piloter/Ritningar/Plan 1 – kök.pdf",
    );
    expect(projectOutputKey(acme.orgId, slug, "rapport.md")).toBe(
      "orgs/org_2AcmeAcmeAcme/projects/helgafjall/outputs/rapport.md",
    );
  });

  it("accepts an unsorted folder before any project exists", () => {
    expect(projectFileKey("acme", undefined, "Fålhagen/Plan 1.pdf")).toBe(
      "orgs/acme/files/Fålhagen/Plan 1.pdf",
    );
    expect(projectOutputKey("acme", undefined, "index.csv")).toBe("orgs/acme/outputs/index.csv");
    for (const id of ["", "..", "acme/projects", "acme/../other"]) {
      expect(() => projectFilesPrefix(id)).toThrow();
    }
  });

  it("refuses paths that would leave their folder", () => {
    for (const path of ["", "../outputs/x", "a//b", "/abs", "a/./b", "a/"]) {
      expect(() => projectFileKey(acme.orgId, slug, path)).toThrow();
      expect(() => projectOutputKey(acme.orgId, slug, path)).toThrow();
    }
  });
});

describe("project files token", () => {
  it.effect("names the sandbox, org, and owner it was signed for", () =>
    Effect.gen(function* () {
      const token = yield* signProjectFilesToken(key, acme);
      expect(yield* verifyProjectFilesToken(key, token)).toEqual(acme);
      expect(yield* signProjectFilesToken(key, acme)).toBe(token);
    }),
  );

  it.effect(
    "rejects a swapped org or owner, another key, a backup token and malformed tokens",
    () =>
      Effect.gen(function* () {
        const token = yield* signProjectFilesToken(key, acme);
        const [env, org, user, mac] = token.split(".");
        const otherOrg = (yield* signProjectFilesToken(key, { ...acme, orgId: "org_other" })).split(
          ".",
        )[1];
        const otherUser = (yield* signProjectFilesToken(key, {
          ...acme,
          userId: "user_other",
        })).split(".")[2];
        expect(
          yield* verifyProjectFilesToken(key, `${env}.${otherOrg}.${user}.${mac}`),
        ).toBeUndefined();
        expect(
          yield* verifyProjectFilesToken(key, `${env}.${org}.${otherUser}.${mac}`),
        ).toBeUndefined();
        expect(yield* verifyProjectFilesToken(Redacted.make("other-key"), token)).toBeUndefined();
        const backupToken = yield* signSandboxBackupToken(key, environmentId);
        expect(yield* verifyProjectFilesToken(key, backupToken)).toBeUndefined();
        for (const malformed of ["", token.slice(0, -2), `${token}.x`, `${env}.${org}.${mac}`]) {
          expect(yield* verifyProjectFilesToken(key, malformed)).toBeUndefined();
        }
      }),
  );
});
