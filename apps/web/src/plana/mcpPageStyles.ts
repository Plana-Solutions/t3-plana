import instrumentSans from "@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2?inline";
import layout from "./pageLayout.css?inline";
import pageStyles from "./mcpPage.css?inline";

// The isolated app cannot see the shell's font faces or fetch assets from its origin.
export const PLANA_PAGE_CSS = `
@font-face {
  font-family: "Instrument Sans Variable";
  font-style: normal;
  font-weight: 400 700;
  font-display: swap;
  src: url("${instrumentSans}") format("woff2");
}
${layout}
${pageStyles}
`;
