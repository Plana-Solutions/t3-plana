import instrumentSans from "@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2?inline";
import { mcpAppStyleVariables } from "@t3tools/client-runtime/mcp-apps";
import type { HtmlRenderTheme } from "@t3tools/shared/htmlRender";
import { MCP_APP_HOST_CONTROLS_CSS } from "~/mcpAppPages/hostControls";
import layout from "./pageLayout.css?inline";
import property from "./mcpPage.css?inline";
import documents from "./workingDocuments.css?inline";

// Isolated app frames cannot inherit the shell's font faces or CSS variables.
const base = `
@font-face {
  font-family: "Instrument Sans Variable";
  font-style: normal;
  font-weight: 400 700;
  font-display: swap;
  src: url("${instrumentSans}") format("woff2");
}
${layout}
`;

export const PLANA_PROPERTY_CSS = base + property;

const hostedStyles = `
:where(body) {
  margin: 0;
  font: var(--font-text-sm-size, 13px)/1.45 var(--font-sans, system-ui);
  background: var(--color-background-primary);
  color: var(--color-text-primary);
}
${base}
[data-plana-page] {
  --line: var(--color-border-primary);
  box-sizing: border-box;
  max-width: var(--page-width);
  margin-inline: auto;
  padding: var(--page-top) var(--page-gutter) 40px;
}
[data-plana-page] [data-slot="row"] {
  min-height: var(--row-height);
  border-bottom: var(--divider);
  box-sizing: border-box;
  padding: 6px 8px;
}
@scope ([data-plana-page]) { ${MCP_APP_HOST_CONTROLS_CSS} }
@scope (:root:has(main > .property)) { ${property} }
@scope (:root:has(#plana > .shell)) { ${documents} }
`;

export function planaPageStyles(theme: HtmlRenderTheme) {
  const variables = Object.entries(mcpAppStyleVariables(theme.variables))
    .map(([name, value]) => `${name}:${value};`)
    .join("");
  return `:root { color-scheme: ${theme.appearance}; ${variables} }
${hostedStyles}`;
}
