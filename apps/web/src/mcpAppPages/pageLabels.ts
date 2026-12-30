const RAW_IDENTIFIER = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;
const APP_SLUG_PREFIX = /^mcp[-_]apps[-_](?=.+)/i;

function humanize(value: string): string {
  const words = value.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : value;
}

export function formatAppPageTitle(title: string | undefined, fallbackTool: string): string {
  const candidate = title?.trim() || fallbackTool.trim();
  if (!candidate) return "";
  const bare =
    !candidate.includes(" ") && candidate.includes(".")
      ? candidate.slice(candidate.lastIndexOf(".") + 1)
      : candidate;
  return bare && RAW_IDENTIFIER.test(bare) ? humanize(bare) : bare || candidate;
}

export const formatAppPageHeading = (input: {
  readonly pageTitle?: string | undefined;
  readonly pageTool: string;
  readonly rowTitle?: string | null | undefined;
}) => input.rowTitle?.trim() || formatAppPageTitle(input.pageTitle, input.pageTool);

export function formatAppHeading(appId: string): string {
  const stripped = appId.trim().replace(APP_SLUG_PREFIX, "");
  return stripped && RAW_IDENTIFIER.test(stripped) ? humanize(stripped) : stripped;
}
