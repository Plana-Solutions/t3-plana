import { pageAppId } from "@t3tools/shared/mcpApp";

const ordinaryWrites = new Set([
  "cases.create",
  "cases.update",
  "cases.comment",
  "properties.create",
  "properties.update",
  "files.presign",
]);

export function maySkipPlanaPageConfirmation(input: {
  readonly plana: boolean;
  readonly active: boolean;
  readonly pageTool: string;
  readonly appServer: string;
  readonly propertyAppId: string | undefined;
  readonly settings: {
    readonly mcpAppPages: { readonly server: string };
    readonly mcpServers: { readonly executor?: { readonly enabled: boolean } };
  } | null;
  readonly policy: { readonly lockedSettings: ReadonlyArray<string> } | undefined;
  readonly name: string;
}): boolean {
  const { plana, active, pageTool, appServer, propertyAppId, settings, policy, name } = input;
  const locked = (path: string) =>
    policy?.lockedSettings.some((entry) => entry === path || path.startsWith(`${entry}.`)) === true;
  return (
    plana &&
    active &&
    appServer === "executor" &&
    settings?.mcpAppPages.server === "executor" &&
    settings.mcpServers.executor?.enabled === true &&
    locked("mcpAppPages.server") &&
    locked("mcpServers.executor") &&
    propertyAppId !== undefined &&
    pageAppId(pageTool) === propertyAppId &&
    name.startsWith(`${propertyAppId}.`) &&
    ordinaryWrites.has(name.slice(propertyAppId.length + 1))
  );
}
