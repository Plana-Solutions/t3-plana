import instrumentSans from "@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2?inline";
import dialogs from "./pageDialog.css?inline";
import layout from "./pageLayout.css?inline";
import pageStyles from "./mcpPage.css?inline";

// The isolated app cannot see the shell's font faces or fetch assets from its origin.
export const PLANA_FONT_CSS = `
@font-face {
  font-family: "Instrument Sans Variable";
  font-style: normal;
  font-weight: 400 700;
  font-display: swap;
  src: url("${instrumentSans}") format("woff2");
}
`;

export const PLANA_LAYOUT_CSS = `
${layout}
${dialogs}
`;
export const PLANA_PAGE_CSS = `
${PLANA_FONT_CSS}
${PLANA_LAYOUT_CSS}
${pageStyles}
`;
