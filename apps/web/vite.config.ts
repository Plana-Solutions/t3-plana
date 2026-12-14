// @effect-diagnostics nodeBuiltinImport:off - Vite indexes the built assets before the app runtime starts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { vite as gtCompiler } from "@generaltranslation/compiler";
import react from "@vitejs/plugin-react";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import compression from "compression";
import { playwright } from "vite-plus/test/browser-playwright";
import { defineProject, type TestProjectInlineConfiguration } from "vite-plus/test/config";
import "vite-plus/test/config";
import { defineConfig, type Connect, type Plugin } from "vite-plus";
import * as Hash from "effect/Hash";
import pkg from "./package.json" with { type: "json" };
import pdfjsPkg from "pdfjs-dist/package.json" with { type: "json" };

import { DEV_PROXIED_PATH_PREFIXES } from "@t3tools/shared/devProxy";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";

import { cliTestFiles } from "../../scripts/lib/cli-test-files";
import { loadRepoEnv } from "../../scripts/lib/public-config";
import { resolveTaggedSourceVersion } from "../../scripts/lib/tagged-source-version";
import { thirdPartyLicensesPlugin } from "../../scripts/lib/third-party-licenses";
import { tailwindPlugins } from "./vite/tailwind";
import { warmBundledDevPlugin } from "./vite/warmBundledDev";
import { formatAppDisplayName, resolveWebAppStageLabel } from "./src/branding.logic";

const repoEnv = loadRepoEnv();
Object.assign(process.env, repoEnv);

// Signal single-origin dev explicitly; loadRepoEnv can restore deleted URL keys from .env.
const isSingleOriginDev = process.env.T3CODE_SINGLE_ORIGIN_DEV === "1";

const port = Number(process.env.PORT ?? 5733);
// The dev runner names the address its announced URL uses; a HOST from .env must not move the
// bind elsewhere, where another account could serve that URL.
const runnerHost = process.env.T3CODE_DEV_WEB_HOST?.trim();
const inheritedHost = process.env.HOST?.trim();
// Desktop dev pins HMR with HOST equal to the runner's host; any other HOST is ignored then.
const explicitHost = runnerHost && inheritedHost !== runnerHost ? undefined : inheritedHost;
// Numeric, so the dev server and the URL the runner announces name the same socket.
const host = runnerHost || explicitHost || "127.0.0.1";
const configuredWsUrl = isSingleOriginDev ? undefined : process.env.VITE_WS_URL?.trim();
const configuredHttpUrl = isSingleOriginDev ? undefined : process.env.VITE_HTTP_URL?.trim();
const configuredRelayUrl = repoEnv.VITE_T3CODE_RELAY_URL?.trim() || "";
const configuredClerkPublishableKey = repoEnv.VITE_CLERK_PUBLISHABLE_KEY?.trim() || "";
const configuredPlanaAuthUrl = repoEnv.VITE_PLANA_AUTH_URL?.trim() || "";
const configuredClerkCliOAuthClientId = repoEnv.VITE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() || "";
const configuredRelayTracingUrl = repoEnv.VITE_RELAY_OTLP_TRACES_URL?.trim() || "";
const configuredRelayTracingDataset = repoEnv.VITE_RELAY_OTLP_TRACES_DATASET?.trim() || "";
const configuredRelayTracingToken = repoEnv.VITE_RELAY_OTLP_TRACES_TOKEN?.trim() || "";
const configuredPlanaPolicyUrl = repoEnv.VITE_PLANA_POLICY_URL?.trim() || "";
const previewOrigins = new Map([
  [`127.0.0.1:${port}`, `http://127.0.0.1:${port}`],
  [`localhost:${port}`, `http://localhost:${port}`],
]);
const devServer = URL.parse(process.env.VITE_DEV_SERVER_URL ?? "");
if (
  devServer?.protocol === "https:" &&
  devServer.hostname.endsWith(".ts.net") &&
  devServer.port === String(port)
) {
  previewOrigins.set(devServer.host, devServer.origin);
}
const agentRole = process.env.PLANA_AGENT_ROLE;
function previewCookies(host: string | undefined) {
  const secure = previewOrigins.get(host ?? "")?.startsWith("https:");
  return {
    secure,
    prefix: `${secure ? "__Secure-" : ""}plana-dev-${port}${agentRole ? "-agent-" + agentRole : ""}.`,
  };
}
function scopeCookies(cookies: string[], host: string | undefined) {
  const { secure, prefix } = previewCookies(host);
  return cookies
    .filter((cookie) => cookie.startsWith(workerCookie))
    .map((cookie) => {
      const scoped = (prefix + cookie.slice(workerCookie.length)).replace(
        /;\s*Path=\/(?=;|$)/i,
        "; Path=/api/plana-auth",
      );
      return secure ? scoped : scoped.replace(/;\s*Secure(?=;|$)/i, "");
    });
}
const authOrigin = URL.parse(configuredPlanaAuthUrl);
const workerCookie =
  authOrigin?.protocol === "http:" &&
  (authOrigin.hostname === "127.0.0.1" || authOrigin.hostname === "localhost")
    ? "better-auth."
    : "__Secure-better-auth.";

const configuredHostedAppChannel = process.env.VITE_HOSTED_APP_CHANNEL?.trim() || "";
const configuredReleaseChannel =
  process.env.T3CODE_BUILT_DEV === "1" ? "dev" : process.env.VITE_RELEASE_CHANNEL?.trim() || "";
const configuredDesktopUpdateRepository =
  process.env.T3CODE_DESKTOP_UPDATE_REPOSITORY?.trim() ||
  process.env.GITHUB_REPOSITORY?.trim() ||
  "";
const configuredHostedAppUrl = (() => {
  const explicitHostedAppUrl = process.env.VITE_HOSTED_APP_URL?.trim();
  if (explicitHostedAppUrl) {
    return explicitHostedAppUrl;
  }
  if (process.env.VERCEL_ENV === "production" && process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}`;
  }
  return undefined;
})();
const sourcemapEnv = process.env.T3CODE_WEB_SOURCEMAP?.trim().toLowerCase();

// `vp run dev --share --built` rebuilds on every change. The license manifest
// is about 2 s of each build, and nothing in that mode reads it.
const builtDev = process.env.T3CODE_BUILT_DEV === "1";

const bundledDevEnv = process.env.T3CODE_BUNDLED_DEV?.trim().toLowerCase();
const bundledDev = bundledDevEnv === "1" || bundledDevEnv === "true";

// Bundled dev and `build --watch` pass Rolldown `exclude` but not Vite's default `ignored`, so
// they watch node_modules. Those files are pnpm-store hardlinks shared by every worktree, so each
// `vp i` or worktree removal elsewhere rebuilds every long-running server and leaks native memory.
const rolldownWatchExclude = [/[\\/]node_modules[\\/]/];

const buildSourcemap: boolean | "hidden" =
  sourcemapEnv === "0" || sourcemapEnv === "false"
    ? false
    : sourcemapEnv === "hidden"
      ? "hidden"
      : true;

const unitTestProject = {
  extends: true,
  test: {
    name: "unit",
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: [
      "../../packages/shared/src/testing/longTempDir.ts",
      "../../packages/shared/src/testing/providerEnv.ts",
      "../../packages/shared/src/testing/gitEnv.ts",
    ],
  },
} satisfies TestProjectInlineConfiguration;

// Starting the browser project costs several seconds; skip whichever project
// a run of named test files does not need.
const namedTestFiles = await cliTestFiles();
const namesBrowserTest = namedTestFiles?.some((file) => /\.browser\.test\.tsx?$/.test(file));
const namesUnitTest = namedTestFiles?.some((file) => !/\.browser\.test\.tsx?$/.test(file));

// Hash checkout paths to ports 20000-23999; Vitest's fixed port collides under inherited strictPort.
// Stay below ephemeral ranges: Windows reserves Hyper-V/WSL blocks there and EACCES is not skipped.
const browserTestApiPort = 20_000 + ((Hash.string(import.meta.dirname) >>> 0) % 4_000);

const browserTestProject = {
  extends: true,
  // Pre-bundle lazy browser and worker dependencies to avoid mid-run reloads.
  optimizeDeps: {
    include: [
      "vite-plus/test/browser",
      "@base-ui/react/autocomplete",
      "@effect/vitest",
      "@pierre/diffs/ssr",
      "effect/testing",
      "saxes",
      "@noble/ciphers/aes.js",
      "@noble/hashes/hmac.js",
      "@noble/hashes/legacy.js",
      "@noble/hashes/pbkdf2.js",
      "@noble/hashes/sha2.js",
      "@noble/hashes/utils.js",
      "@betteroffice/docx/editor",
      "@betteroffice/docx/layout",
      "@betteroffice/docx/layout/render",
      "@betteroffice/docx/yrs",
      "@betteroffice/fonts",
      "@betteroffice/pptx",
      "@betteroffice/xlsx",
      "@betteroffice/xlsx/headless",
      "fast-xml-parser",
      "parse5",
      "entities",
      "dompurify",
      "jszip",
      "pdfjs-dist",
      "sql.js",
      "tiff",
    ],
  },
  test: {
    name: "browser",
    include: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: ["./test/browserSetup.ts"],
    api: { port: browserTestApiPort, strictPort: false },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
      screenshotFailures: false,
      commands: {
        // Playwright's mouse outlives each test, so whatever mounts under its last
        // position starts hovered. test/browserSetup.ts parks it off the page before each test.
        resetPointer: async ({ page }) => {
          await page.mouse.move(-1, -1);
        },
        // A press held across a render: userEvent only offers whole clicks.
        pointerDown: async ({ page }) => {
          await page.mouse.down();
        },
        pointerUp: async ({ page }) => {
          await page.mouse.up();
        },
      },
    },
  },
} satisfies TestProjectInlineConfiguration;

function resolveDevProxyTarget(
  backendPort: string | undefined,
  backendHost: string | undefined,
  wsUrl: string | undefined,
): string | undefined {
  const port = Number(backendPort?.trim());
  if (Number.isInteger(port) && port > 0) {
    // Numeric: a `localhost` target can reach another account's listener on the other family.
    const normalized = backendHost?.trim().replace(/^\[|\]$/gu, "");
    // A `::` wildcard can be IPv6-only (bindv6only), but it always answers on ::1.
    const loopback = normalized === "::1" || normalized === "::" ? "[::1]" : "127.0.0.1";
    return `http://${loopback}:${port}/`;
  }

  // dev:desktop connects directly to the backend; derive its target from the explicit WebSocket URL.
  if (!wsUrl) {
    return undefined;
  }

  try {
    const url = new URL(wsUrl);
    if (url.protocol === "ws:") {
      url.protocol = "http:";
    } else if (url.protocol === "wss:") {
      url.protocol = "https:";
    }
    url.pathname = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

const devProxyTarget = resolveDevProxyTarget(
  process.env.T3CODE_PORT,
  process.env.T3CODE_HOST,
  configuredWsUrl,
);

// Brotli quality 5 encodes in hundreds of ms; default quality 11 would replace transfer stalls with encode stalls.
function devCompressionPlugin(): Plugin {
  return {
    name: "t3code:dev-compression",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(
        compression({
          brotli: { params: { [NodeZlib.constants.BROTLI_PARAM_QUALITY]: 5 } },
        }) as unknown as Connect.NextHandleFunction,
      );
    },
  };
}

// A static import cycle between chunks can run a chunk before the values it imports exist,
// which blanks the app at boot. Fail the build instead of shipping it.
function chunkCycleGuardPlugin(): Plugin {
  return {
    name: "t3code:chunk-cycle-guard",
    apply: "build",
    generateBundle(_options, bundle) {
      const done = new Set<string>();
      const visit = (fileName: string, path: string[]) => {
        if (done.has(fileName)) return;
        const start = path.indexOf(fileName);
        if (start !== -1) {
          this.error(`Chunk import cycle: ${[...path.slice(start), fileName].join(" -> ")}`);
        }
        const chunk = bundle[fileName];
        if (chunk?.type !== "chunk") return;
        for (const imported of chunk.imports) visit(imported, [...path, fileName]);
        done.add(fileName);
      };
      for (const fileName of Object.keys(bundle)) visit(fileName, []);
    },
  };
}

// Vite emits every `new URL("x.wasm", import.meta.url)` it sees before tree-shaking, so engines we
// never call (Office "lean" and preflight WASM) still ship in every server archive. A hashed name can
// only be loaded by output that spells it; unhashed ones (PDF.js decoders) are looked up by name.
function dropUnreferencedAssetsPlugin(): Plugin {
  return {
    name: "t3code:drop-unreferenced-assets",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const files = Object.values(bundle);
      const candidates = files
        .filter(
          (file) =>
            file.type === "asset" &&
            /\.(?:wasm|m?js)$/.test(file.fileName) &&
            !file.names.some((name) => file.fileName.endsWith(`/${name}`)),
        )
        .map(({ fileName }) => ({
          fileName,
          name: fileName.slice(fileName.lastIndexOf("/") + 1),
          referencedBy: new Set<string>(),
        }));
      if (candidates.length === 0) return;

      // A suffix lookup lets us check each extension occurrence without rescanning the bundle per asset.
      const suffixLength = candidates.reduce(
        (length, { name }) => Math.min(length, name.length),
        12,
      );
      const candidatesBySuffix = new Map<string, typeof candidates>();
      for (const candidate of candidates) {
        const suffix = candidate.name.slice(-suffixLength);
        const matches = candidatesBySuffix.get(suffix);
        if (matches) matches.push(candidate);
        else candidatesBySuffix.set(suffix, [candidate]);
      }

      const decoder = new TextDecoder();
      for (const file of files) {
        const content = file.type === "chunk" ? file.code : file.source;
        if (
          typeof content !== "string" &&
          !/\.(?:m?js|css|html|json|webmanifest)$/.test(file.fileName)
        )
          continue;

        const source = typeof content === "string" ? content : decoder.decode(content);
        for (const match of source.matchAll(/\.(?:wasm|m?js)/g)) {
          const end = match.index + match[0].length;
          const matches = candidatesBySuffix.get(source.substring(end - suffixLength, end));
          for (const candidate of matches ?? []) {
            if (candidate.fileName !== file.fileName && source.endsWith(candidate.name, end)) {
              candidate.referencedBy.add(file.fileName);
            }
          }
        }
      }

      let removed = true;
      while (removed) {
        removed = false;
        for (const candidate of candidates) {
          const referenced = Array.from(candidate.referencedBy).some(
            (fileName) => fileName in bundle,
          );
          if (referenced || !(candidate.fileName in bundle)) continue;
          delete bundle[candidate.fileName];
          delete bundle[`${candidate.fileName}.map`];
          removed = true;
        }
      }
    },
  };
}

// @betteroffice/fonts-cjk lists each CJK face twice: whole (`<Face>.otf.zst`) and as progressive
// slices (`<Face>/...`), 27 MB each. Our Office previews hand the engines whole faces through
// `loadBundledFontBytes` and never a sliced provider, so only the whole files are ever fetched.
const CJK_SLICE_ENTRY = /^[ \t]*"[^"\n/]+\/[^"\n]*": \(\) => new URL\([^\n]*\),?[ \t]*$/gm;
function wholeCjkFontsOnlyPlugin(): Plugin {
  return {
    name: "t3code:whole-cjk-fonts-only",
    transform(code, id) {
      if (!/[/\\]@betteroffice[/\\]fonts-cjk[/\\]dist[/\\]index\.js$/.test(id)) return;
      const stripped = code.replace(CJK_SLICE_ENTRY, "");
      if (stripped === code) this.warn("found no CJK font slice entries to drop");
      return { code: stripped, map: null };
    },
  };
}

// Bundled dev never evicts emitted files from memory (vitejs/vite#23781), so hashed names keep
// a copy of every changed chunk from every rebuild. Fixed names overwrite the previous copy.
function bundledDevStableNamesPlugin(): Plugin {
  return {
    name: "t3code:bundled-dev-stable-names",
    apply: "serve",
    outputOptions: (options) => ({
      ...options,
      chunkFileNames: "assets/[name].js",
      assetFileNames: "assets/[name][extname]",
    }),
  };
}

// Stamps index.html's title with the name branding.ts resolves once the app
// loads, so a tab opens on the right channel instead of flashing another's.
// Desktop swaps in its injected branding from an inline script in index.html.
function bootstrapTitlePlugin(): Plugin {
  let development = false;
  return {
    name: "t3code:bootstrap-title",
    configResolved(config) {
      // The same flag Vite exposes to the app as import.meta.env.DEV.
      development = !config.isProduction;
    },
    transformIndexHtml(html) {
      const stageLabel = resolveWebAppStageLabel({
        hostedAppChannel: configuredHostedAppChannel,
        development,
      });
      const isPlanaBuild = configuredPlanaPolicyUrl.length > 0;
      const baseName = isPlanaBuild ? STARTING_ORG_POLICY.ui.appName : "T3 Code";
      const title = formatAppDisplayName({ baseName, stageLabel });
      let next = html.replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`);
      if (isPlanaBuild) {
        const logoUrl = STARTING_ORG_POLICY.ui.logoUrl;
        next = next
          .replace(/<link rel="icon" href="[^"]*"[^>]*\/>/, `<link rel="icon" href="${logoUrl}" />`)
          .replace(/aria-label="T3 Code splash screen"/, `aria-label="${baseName} splash screen"`)
          .replace(
            /<img id="boot-shell-logo" src="[^"]*" alt="[^"]*" \/>/,
            `<img id="boot-shell-logo" src="${logoUrl}" alt="${baseName}" />`,
          );
      }
      return next;
    },
  };
}

// Allow Tailnet hosts for sharing; Tailscale-controlled DNS prevents attacker rebinding.
const configuredAllowedHosts = (process.env.T3CODE_DEV_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((entry) => entry.trim())
  .filter((entry) => entry.length > 0);
const allowedHosts = [".ts.net", ...configuredAllowedHosts];

export default defineConfig(({ command, mode }) => {
  const sharedBuild = mode === "shared-preview";
  const previewAuth =
    (command === "serve" || sharedBuild) &&
    mode !== "test" &&
    host === "127.0.0.1" &&
    configuredHostedAppChannel !== "" &&
    configuredPlanaPolicyUrl !== "" &&
    configuredPlanaAuthUrl !== "" &&
    process.env.PLANA_LOCAL_PREVIEW === "1";
  const worktree = process.env.PLANA_WORKTREE_ID;
  if (previewAuth && !/^[a-f0-9]{32}$/.test(worktree ?? "")) {
    throw new Error("Missing worktree identity. Launch with vp run dev:hosted.");
  }
  if (
    agentRole &&
    previewAuth &&
    (sharedBuild ||
      devServer?.protocol === "https:" ||
      !["admin", "member"].includes(agentRole) ||
      configuredPlanaPolicyUrl !== "https://plana-policy-api-dev.plana-marketing-site.workers.dev")
  )
    throw Error("Agent mode requires an unshared loopback dev server");
  const sessions = new Map<string, NodeChildProcess.ChildProcess>();
  function syncSession(subject: string) {
    if (
      !worktree ||
      !subject.startsWith(`wt-${worktree}-`) ||
      !/^wt-[a-f0-9]{32}-[A-Za-z0-9_-]+$/.test(subject) ||
      (agentRole && subject !== "wt-" + worktree + "-agent-" + worktree + "-" + agentRole) ||
      sessions.has(subject)
    )
      return;
    const child = NodeChildProcess.fork("scripts/hosted/sync.mjs", [], {
      cwd: NodePath.resolve(import.meta.dirname, "../.."),
      execArgv: [],
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        USER: process.env.USER,
        PLANA_DEV_SUBJECT: subject,
        PLANA_AGENT_ROLE: agentRole,
      },
    });
    sessions.set(subject, child);
    child.once("exit", () => sessions.delete(subject));
    child.once("error", () => console.error("Could not start hosted sandbox synchronization."));
  }
  function stopSessions() {
    for (const child of sessions.values()) if (child.connected) child.disconnect();
    sessions.clear();
  }
  // `vp dev` and `--built` dev pair this client with a server run from source, which reports the
  // manifest version. Only a production build is paired with a packed server.
  const configuredAppVersion =
    process.env.APP_VERSION?.trim() ||
    (command === "build" && !builtDev
      ? resolveTaggedSourceVersion(`${import.meta.dirname}/../..`, pkg.version)
      : pkg.version);
  return {
    run: {
      tasks: {
        // A local tsbuildinfo is leftover build state, not a typecheck input.
        typecheck: {
          command: "effect-tsgo tsrs --noEmit",
          cache: { input: [{ auto: true }, "!*.tsbuildinfo"] },
        },
      },
    },
    assetsInclude: ["**/*.wasm"],
    // Safari can fail before React mounts if Vite serves native `using` declarations.
    ...(command === "serve" ? { oxc: { target: "es2024" } } : {}),
    plugins: [
      previewAuth && {
        name: "plana:hosted-sandbox",
        // An open tab and periodic JWT renewal must never keep an unused sandbox alive.
        transformIndexHtml() {
          return [
            {
              tag: "script",
              children: `(() => {
              let next = 0;
              function activity(event) {
                if (!event.isTrusted || Date.now() < next) return;
                next = Date.now() + 240000;
                fetch("/api/plana-auth/get-session", {
                  headers: { "x-plana-activity": "1" }, cache: "no-store"
                }).catch(() => {});
              }
              for (const type of ["pointerdown", "keydown", "wheel"]) {
                addEventListener(type, activity, { passive: true, capture: true });
              }
            })();`,
            },
          ];
        },
        configureServer(server) {
          server.httpServer?.once("close", stopSessions);
          if (!agentRole || !worktree) return;
          let claimed = false;
          server.middlewares.use((request, response, next) => {
            if (
              claimed ||
              request.url !== "/" ||
              request.method !== "GET" ||
              request.headers.host !== "127.0.0.1:" + port ||
              request.socket.remoteAddress !== "127.0.0.1" ||
              request.headers["sec-fetch-site"] !== "none" ||
              request.headers["sec-fetch-dest"] !== "document" ||
              request.headers["sec-fetch-mode"] !== "navigate" ||
              request.headers.origin ||
              request.headers.referer
            )
              return next();
            claimed = true;
            NodeChildProcess.execFile(
              process.execPath,
              ["scripts/hosted/agent.mjs", worktree, agentRole],
              {
                cwd: NodePath.resolve(import.meta.dirname, "../.."),
                timeout: 45000,
                env: { HOME: process.env.HOME, PATH: process.env.PATH, USER: process.env.USER },
              },
              (error, stdout) => {
                response.setHeader("Cache-Control", "private, no-store");
                if (error) {
                  claimed = false;
                  response.statusCode = 503;
                  response.end(
                    "Could not provision the dev agent. Check Infisical access and dev Policy.",
                  );
                  return;
                }
                const cookies: string[] = JSON.parse(stdout);
                response.setHeader("Set-Cookie", scopeCookies(cookies, request.headers.host));
                response.statusCode = 303;
                response.setHeader("Location", "/");
                response.end();
              },
            );
          });
        },
        configurePreviewServer(server) {
          server.httpServer?.once("close", stopSessions);
        },
      },
      bootstrapTitlePlugin(),
      devCompressionPlugin(),
      sharedBuild && {
        name: "t3code:shared-preview-cache",
        configurePreviewServer(server) {
          const assets = NodePath.resolve(server.config.root, server.config.build.outDir, "assets");
          const built = new Set(NodeFS.readdirSync(assets).map((file) => `/assets/${file}`));
          server.middlewares.use((request, response, next) => {
            if (
              /^\/assets\/[^/?]+-[\w-]{8}\.(?:js|css|woff2)$/u.test(request.url ?? "") &&
              built.has(request.url ?? "") &&
              !request.headers.accept?.includes("text/html")
            ) {
              response.setHeader("Cache-Control", "private, max-age=31536000, immutable");
            }
            next();
          });
        },
      },
      chunkCycleGuardPlugin(),
      dropUnreferencedAssetsPlugin(),
      wholeCjkFontsOnlyPlugin(),
      builtDev
        ? undefined
        : thirdPartyLicensesPlugin({
            bundleName: "web",
            configFile: new URL("../../third-party-licenses.config.json", import.meta.url),
            packageManifests: [
              { bundle: "web", path: new URL("./package.json", import.meta.url) },
              { bundle: "server", path: new URL("../server/package.json", import.meta.url) },
              { bundle: "desktop", path: new URL("../desktop/package.json", import.meta.url) },
            ],
          }),
      tanstackRouter({ autoCodeSplitting: true }),
      // Hashes each <T> and message template before React Compiler reads the file. Builds only until generaltranslation/gt#3093: it doubles dev start, and the runtime computes the same hashes.
      { ...gtCompiler(), apply: "build" },
      react({ compiler: true }),
      tailwindPlugins(bundledDev),
      warmBundledDevPlugin(),
      bundledDev ? bundledDevStableNamesPlugin() : undefined,
    ],
    optimizeDeps: {
      include: [
        "@pierre/diffs",
        "@pierre/diffs/edit",
        "@pierre/diffs/react",
        "@pierre/diffs/worker/worker.js",
        "@t3tools/client-runtime > @zip.js/zip.js/index-native.cjs",
        "effect/Array",
        "effect/Order",
        "react-dom/client",
      ],
    },
    define: {
      "import.meta.env.VITE_WS_URL": JSON.stringify(configuredWsUrl ?? ""),
      // Override .env URLs with empty values in single-origin dev so clients use window.location.origin.
      "import.meta.env.VITE_HTTP_URL": JSON.stringify(configuredHttpUrl ?? ""),
      "import.meta.env.VITE_T3CODE_RELAY_URL": JSON.stringify(configuredRelayUrl),
      "import.meta.env.VITE_CLERK_PUBLISHABLE_KEY": JSON.stringify(configuredClerkPublishableKey),
      "import.meta.env.VITE_PLANA_AUTH_URL": previewAuth
        ? "window.location.origin"
        : JSON.stringify(configuredPlanaAuthUrl),
      "import.meta.env.VITE_CLERK_CLI_OAUTH_CLIENT_ID": JSON.stringify(
        configuredClerkCliOAuthClientId,
      ),
      "import.meta.env.VITE_RELAY_OTLP_TRACES_URL": JSON.stringify(configuredRelayTracingUrl),
      "import.meta.env.VITE_RELAY_OTLP_TRACES_DATASET": JSON.stringify(
        configuredRelayTracingDataset,
      ),
      "import.meta.env.VITE_RELAY_OTLP_TRACES_TOKEN": JSON.stringify(configuredRelayTracingToken),
      "import.meta.env.VITE_PLANA_POLICY_URL": JSON.stringify(configuredPlanaPolicyUrl),
      "import.meta.env.VITE_HOSTED_APP_URL": JSON.stringify(configuredHostedAppUrl ?? ""),
      "import.meta.env.VITE_HOSTED_APP_CHANNEL": JSON.stringify(configuredHostedAppChannel),
      "import.meta.env.T3CODE_DESKTOP_UPDATE_REPOSITORY": JSON.stringify(
        configuredDesktopUpdateRepository,
      ),
      "import.meta.env.VITE_RELEASE_CHANNEL": JSON.stringify(configuredReleaseChannel),
      "import.meta.env.APP_VERSION": JSON.stringify(configuredAppVersion),
    },
    resolve: {
      tsconfigPaths: true,
      dedupe: ["react", "react-dom"],
    },
    experimental: {
      bundledDev,
    },
    server: {
      host,
      port,
      strictPort: true,
      allowedHosts,
      // Warm the module graph before first request to avoid serial import transforms over tailnet.
      // Bundled dev ignores this; warmBundledDevPlugin handles it there.
      warmup: {
        clientFiles: ["./src/main.tsx"],
      },
      watch: { exclude: rolldownWatchExclude },
      // Tests render against an in-process fake environment; a session's T3CODE_PORT would route them to a live server.
      ...(previewAuth
        ? {
            fs: {
              deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/.local/**", "**/.t3/**"],
            },
            proxy: {
              "/api/plana-auth/": {
                target: configuredPlanaPolicyUrl,
                changeOrigin: true,
                bypass(req) {
                  const { host, origin } = req.headers;
                  const expected = previewOrigins.get(host ?? "");
                  if (!expected || (origin && origin !== expected)) {
                    return false;
                  }
                },
                configure(proxy) {
                  proxy.on("proxyReq", (request, incoming) => {
                    request.removeHeader("x-plana-activity");
                    request.setHeader("x-plana-worktree", worktree!);
                    if (incoming.headers.origin) {
                      request.setHeader("origin", configuredPlanaAuthUrl);
                    }
                    const { prefix } = previewCookies(incoming.headers.host);
                    const cookies = (incoming.headers.cookie ?? "")
                      .split(/;\s*/)
                      .filter((cookie) => cookie.startsWith(prefix))
                      .map((cookie) => workerCookie + cookie.slice(prefix.length));
                    request.removeHeader("cookie");
                    if (cookies.length) request.setHeader("cookie", cookies.join("; "));
                  });
                  // Safari rejects the HTTPS worker's __Secure- cookies on HTTP loopback.
                  proxy.on("proxyRes", (response, incoming) => {
                    if (
                      response.statusCode === 200 &&
                      /^\/api\/plana-auth\/(get-session|token)(?:[/?]|$)/.test(
                        incoming.url ?? "",
                      ) &&
                      response.headers["x-plana-worktree"] !== worktree
                    ) {
                      delete response.headers["set-auth-jwt"];
                      response.statusCode = 503;
                    }
                    const subject = response.headers["x-plana-worktree-subject"];
                    delete response.headers["x-plana-worktree-subject"];
                    if (
                      response.statusCode === 200 &&
                      response.headers["x-plana-worktree"] === worktree &&
                      typeof subject === "string"
                    ) {
                      syncSession(subject);
                      const child = sessions.get(subject);
                      if (child?.connected && incoming.headers["x-plana-activity"] === "1") {
                        child.send("activity");
                      }
                    }
                    const cookies = response.headers["set-cookie"];
                    if (!cookies) return;
                    response.headers["set-cookie"] = scopeCookies(cookies, incoming.headers.host);
                  });
                },
              },
            },
          }
        : devProxyTarget && mode !== "test" && !sharedBuild
          ? {
              // Share prefixes with the backend catch-all so the proxy and 404 lists cannot drift.
              proxy: Object.fromEntries(
                DEV_PROXIED_PATH_PREFIXES.map((prefix) => [
                  prefix,
                  {
                    target: devProxyTarget,
                    // Keep the client's Host: OAuth metadata, cookie Origin checks and DPoP proofs
                    // all compare against the URL the client used.
                    changeOrigin: false,
                    ...(prefix === "/ws" || prefix === "/api" ? { ws: true } : {}),
                  },
                ]),
              ),
            }
          : {}),
      // Electron needs an explicit HMR host; elsewhere derive it from page origin for Tailscale/LAN.
      ...(explicitHost
        ? {
            hmr: {
              protocol: "ws",
              host: explicitHost,
              clientPort: port,
            },
          }
        : {}),
    },
    // Tailwind needs devSourcemap to avoid Rolldown SOURCEMAP_BROKEN on sourcemapped builds.
    css: {
      devSourcemap: buildSourcemap !== false,
    },
    ...(sharedBuild ? { preview: { host, port, strictPort: true } } : {}),
    build: {
      outDir: sharedBuild ? `build/shared-preview-${port}` : "dist",
      emptyOutDir: true,
      manifest: true,
      sourcemap: sharedBuild ? false : buildSourcemap,
      ...(builtDev ? { watch: { exclude: rolldownWatchExclude } } : {}),
      rolldownOptions: {
        input: ["index.html", "epub-preview.html"],
        output: {
          // Keep shared startup code separate from the EPUB viewer and Safari bootstrap.
          codeSplitting: {
            groups: [
              { name: "entry", tags: ["$initial"], entriesAware: true, priority: 1 },
              { name: "app", test: /\/src\/main\.tsx$/ },
            ],
          },
          // PDF.js resolves decoder modules and ICC data relative to wasmUrl.
          assetFileNames: (asset) =>
            asset.originalFileNames.some((path) => /[/\\]pdfjs-dist[/\\]wasm[/\\]/.test(path))
              ? `assets/pdfjs-${pdfjsPkg.version}/[name][extname]`
              : "assets/[name]-[hash][extname]",
        },
      },
    },
    worker: { format: "es", plugins: () => [wholeCjkFontsOnlyPlugin()] },
    test: {
      projects: [
        ...(namesUnitTest === false ? [] : [defineProject(unitTestProject)]),
        ...(namesBrowserTest === false ? [] : [defineProject(browserTestProject)]),
      ],
    },
  };
});
