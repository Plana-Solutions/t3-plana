import { toHtml } from "hast-util-to-html";
import { wordsHast } from "../markdown/wordsHast";

export function renderPageMarkdown(text: string) {
  return toHtml(
    wordsHast(text, {
      math: false,
      breaks: true,
      escapeHtml: true,
      insights: false,
      extensions: { inert: "app-page" },
    }),
  );
}
