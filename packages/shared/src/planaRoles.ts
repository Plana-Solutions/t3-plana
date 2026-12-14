export type OrgRole = "owner" | "admin" | "member";

const roleList = (stored: unknown): ReadonlyArray<string> =>
  typeof stored === "string"
    ? stored
        .split(",")
        .map((role) => role.trim())
        .filter(Boolean)
    : [];

export const primaryRole = (stored: unknown): OrgRole | null => {
  const roles = roleList(stored);
  return (["owner", "admin", "member"] as const).find((role) => roles.includes(role)) ?? null;
};

export const hasDeveloperRole = (stored: unknown): boolean =>
  roleList(stored).includes("developer");

export const withDeveloperRole = (stored: unknown, developer: boolean): string => {
  const others = roleList(stored).filter((role) => role !== "developer");
  if (developer) return [...others, "developer"].join(",");
  return others.join(",") || "member";
};

export const isOrgAdminRole = (stored: unknown): boolean => {
  const role = primaryRole(stored);
  return role === "owner" || role === "admin";
};
