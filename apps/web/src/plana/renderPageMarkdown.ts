import { toHtml } from "hast-util-to-html";
import { wordsHast } from "../markdown/wordsHast";

const FRAME_BUDGET_MS = 8;
let burstStartedAt = 0;
let burstCalls = 0;

function yieldTask() {
  return new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

export async function renderPageMarkdown(text: string, requireCurrentDocument: () => void) {
  const now = performance.now();
  if (now - burstStartedAt > FRAME_BUDGET_MS) {
    burstStartedAt = now;
    burstCalls = 0;
  }
  burstCalls += 1;
  // Yield only when a burst of Markdown renders runs past the frame budget.
  if (burstCalls > 1 && performance.now() - burstStartedAt >= FRAME_BUDGET_MS) {
    await yieldTask();
    burstStartedAt = performance.now();
    burstCalls = 1;
  }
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
