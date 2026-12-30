import { defineConfig } from "vite-plus";

export default defineConfig({
  // The sandbox image has Node and nothing else, so every dependency goes into this bundle.
  pack: {
    entry: ["src/sandboxFiles.main.ts"],
    outDir: "sandbox-image/sandbox-files",
    deps: { alwaysBundle: () => true, onlyBundle: false },
  },
});
