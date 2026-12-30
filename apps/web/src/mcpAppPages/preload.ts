let preloaded = false;

export function preloadMcpAppPageView(): void {
  if (preloaded) return;
  preloaded = true;
  void import("./McpAppPageView").catch(() => {
    preloaded = false;
  });
  void import("../plana/renderPageMarkdown").catch(() => undefined);
  void import("../plana/ProjectFilePreview").catch(() => undefined);
}
