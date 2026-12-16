import { toHtml } from "hast-util-to-html";
import { wordsHast } from "../markdown/wordsHast";

export async function renderPageMarkdown(text: string, requireCurrentDocument: () => void) {
  // A burst waiting for the same module load would otherwise parse in one microtask checkpoint.
  await new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(null);
  });
  requireCurrentDocument();
  return toHtml(
    wordsHast(text, {
      math: false,
      breaks: true,
      escapeHtml: false,
      insights: false,
      extensions: { inert: "app-page" },
    }),
  );
}
