export const PLANA_UPLOAD_MAX_BYTES = 100_000_000;
const R2_KEY_MAX_BYTES = 1024;

export const orgFilesKey = (orgId: string, path: string) => `orgs/${orgId}/files/${path}`;

export const isHiddenPlanaUploadPath = (path: string) =>
  path.split("/").some((part) => part.startsWith("."));

export const isValidPlanaUploadPath = (orgId: string, path: string) =>
  path !== "" &&
  !path.split("/").includes("") &&
  !/[\\\p{Cc}]/u.test(path) &&
  new TextEncoder().encode(orgFilesKey(orgId, path)).length <= R2_KEY_MAX_BYTES;
