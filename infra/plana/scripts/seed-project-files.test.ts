import { expect, it } from "@effect/vitest";

import { contentTypeFor } from "./seed-project-files.ts";

it("stores PDFs as application/pdf and unknown extensions as octet-stream", () => {
  expect(contentTypeFor("Genova - Piloter/Avtal.PDF")).toBe("application/pdf");
  expect(contentTypeFor("Genova - Piloter/ritning.dwg")).toBe("application/octet-stream");
  expect(contentTypeFor("README")).toBe("application/octet-stream");
});
