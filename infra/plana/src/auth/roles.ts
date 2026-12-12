export type OrgRole = "owner" | "admin" | "member";

/** A member row can hold several comma-separated roles; the highest one decides. */
export const primaryRole = (stored: unknown): OrgRole | null => {
  if (typeof stored !== "string") return null;
  const roles = stored.split(",").map((role) => role.trim());
  return (["owner", "admin", "member"] as const).find((role) => roles.includes(role)) ?? null;
};

export const isOrgAdminRole = (stored: unknown): boolean => {
  const role = primaryRole(stored);
  return role === "owner" || role === "admin";
};
