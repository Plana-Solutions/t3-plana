// @effect-diagnostics nodeBuiltinImport:off - Vite indexes the built assets before the app runtime starts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { PLANA_AUTH_BASE_PATH } from "@t3tools/contracts";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import type { ConfigEnv, Plugin, ProxyOptions } from "vite-plus";

// Called inside defineConfig: process.env holds the repo env only once vite.config.ts has loaded it.
export function planaVite({
  command,
  mode,
  env,
  host,
  port,
  relayUrl,
  hostedAppUrl,
  hostedAppChannel,
}: ConfigEnv & {
  env: Record<string, string | undefined>;
  host: string;
  port: number;
  relayUrl: string;
  hostedAppUrl: string | undefined;
  hostedAppChannel: string;
}) {
  const authUrl = env.VITE_PLANA_AUTH_URL?.trim() || "";
  const policyUrl = env.VITE_PLANA_POLICY_URL?.trim() || "";
  const isPlanaBuild = normalizeSecureRelayUrl(policyUrl) !== null;
  const sharedBuild = mode === "shared-preview";
  const previewAuth =
    (command === "serve" || sharedBuild) &&
    mode !== "test" &&
    host === "127.0.0.1" &&
    hostedAppChannel !== "" &&
    isPlanaBuild &&
    authUrl !== "" &&
    process.env.PLANA_LOCAL_PREVIEW === "1";
  const { appName, logoUrl } = STARTING_ORG_POLICY.ui;
  return {
    sharedBuild,
    appName: isPlanaBuild ? appName : undefined,
    rewriteBootShell: (html: string) =>
      isPlanaBuild
        ? html
            .replace('href="/manifest.webmanifest"', 'href="/plana.webmanifest"')
            .replace('<link rel="apple-touch-icon" href="/apple-touch-icon.png" />', "")
            .replace(
              /<link rel="icon" href="[^"]*"[^>]*\/>/,
              `<link rel="icon" href="${logoUrl}" />`,
            )
            .replace(/aria-label="T3 Code splash screen"/, `aria-label="${appName} splash screen"`)
            .replace(
              /<img id="boot-shell-logo" src="[^"]*" alt="[^"]*" \/>/,
              `<img id="boot-shell-logo" src="${logoUrl}" alt="${appName}" />`,
            )
        : html,
    plugins: [
      isPlanaBuild && manifestPlugin(appName, logoUrl),
      isPlanaBuild &&
        hostedDashboardAssetsPlugin({ previewAuth, authUrl, policyUrl, relayUrl, hostedAppUrl }),
      sharedBuild && sharedPreviewCachePlugin(),
    ],
    define: {
      "import.meta.env.VITE_PLANA_AUTH_URL": previewAuth
        ? "window.location.origin"
        : JSON.stringify(authUrl),
      "import.meta.env.VITE_PLANA_POLICY_URL": JSON.stringify(policyUrl),
    },
    proxy: previewAuth ? previewAuthProxy(port, authUrl, policyUrl) : undefined,
  };
}

function manifestPlugin(appName: string, logoUrl: string): Plugin {
  const manifest = JSON.stringify({
    id: "/",
    name: appName,
    short_name: appName,
    start_url: "/",
    scope: "/",
    display: "standalone",
    icons: [{ src: logoUrl, sizes: "any", type: "image/svg+xml" }],
  });
  return {
    name: "plana:manifest",
    configureServer(server) {
      server.middlewares.use("/plana.webmanifest", (_req, res) => {
        res.setHeader("Content-Type", "application/manifest+json");
        res.end(manifest);
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "plana.webmanifest", source: manifest });
    },
  };
}

function hostedDashboardAssetsPlugin({
  previewAuth,
  authUrl,
  policyUrl,
  relayUrl,
  hostedAppUrl,
}: {
  previewAuth: boolean;
  authUrl: string;
  policyUrl: string;
  relayUrl: string;
  hostedAppUrl: string | undefined;
}): Plugin {
  const relayOrigin = URL.parse(relayUrl)?.origin;
  const policyOrigin = URL.parse(policyUrl)?.origin;
  return {
    name: "plana:hosted-dashboard-assets",
    apply: "build",
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        // Cloudflare Workers Assets caps `_headers` at 100 rules, and a wildcard `/assets/*` would
        // cache SPA fallback HTML for missing chunks. Prioritize boot-critical static deps first,
        // then fill the remaining budget with ChatView/McpAppPageView/auth chunks by byte size.
        const hashedAsset =
          /^assets\/.+-[\w-]{8}\.(?:js|mjs|css|woff2|wasm|svg|png|webp|glb|zst)$/u;
        const collectTier = (pattern: RegExp) => {
          const files = new Set<string>();
          const visit = (file: string) => {
            const entry = bundle[file];
            if (entry?.type !== "chunk" || files.has(file)) return;
            files.add(file);
            for (const dep of entry.imports) visit(dep);
          };
          for (const chunk of Object.values(bundle)) {
            if (chunk.type === "chunk" && pattern.test(chunk.name)) visit(chunk.fileName);
          }
          return files;
        };
        // `app` is the codeSplitting group vite.config.ts names for src/main.tsx.
        const tier0 = collectTier(/^(?:index|app|managedAuth|_chat|_chat\.index|sv)$/u);
        const hashedFiles = Object.keys(bundle).filter((file) => hashedAsset.test(file));
        const criticalStatic = hashedFiles.filter((file) =>
          /^assets\/(?:(?:app|entry~epub-preview~main)-[\w-]{8}\.css|(?:inter|instrument-sans)-latin-wght-normal-[\w-]{8}\.woff2)$/u.test(
            file,
          ),
        );
        for (const file of criticalStatic) tier0.add(file);
        const tier1 = collectTier(/^(?:ChatView|McpAppPageView)$/u);
        const tier2 = collectTier(/^(?:sign-in|PlanaAuthPage)$/u);
        const byteSize = (file: string) => {
          const entry = bundle[file];
          if (!entry) return 0;
          if (entry.type === "chunk") return entry.code.length;
          return typeof entry.source === "string" ? entry.source.length : entry.source.byteLength;
        };
        const headerSet = new Set<string>();
        for (const tier of [tier0, tier1, tier2]) {
          const sorted = [...tier]
            .filter((file) => hashedAsset.test(file) && !headerSet.has(file))
            .toSorted((a, b) => byteSize(b) - byteSize(a));
          for (const file of sorted) {
            if (headerSet.size >= 100) break;
            headerSet.add(file);
          }
        }
        const headerFiles = [...headerSet].toSorted();
        if (headerFiles.length > 0) {
          this.emitFile({
            type: "asset",
            fileName: "_headers",
            source: headerFiles
              .map((file) => `/${file}\n  Cache-Control: public, max-age=31536000, immutable\n`)
              .join("\n"),
          });
        }

        // Inject preconnect + critical modulepreload/preload hints into index.html so the browser
        // fetches app, CSS, fonts, auth, and Plana's Swedish catalog on Round-Trip #1.
        const indexAsset = bundle["index.html"];
        if (indexAsset?.type !== "asset" || typeof indexAsset.source !== "string") return;

        const hints: Array<string> = [];
        const preconnectOrigins = new Set<string>();
        if (relayOrigin) preconnectOrigins.add(relayOrigin);
        if (policyOrigin && policyOrigin !== URL.parse(hostedAppUrl ?? "")?.origin) {
          preconnectOrigins.add(policyOrigin);
        }
        const logoOrigin = URL.parse(STARTING_ORG_POLICY.ui.logoUrl)?.origin;
        if (logoOrigin) preconnectOrigins.add(logoOrigin);
        for (const origin of preconnectOrigins) {
          hints.push(`    <link rel="preconnect" href="${origin}" crossorigin />`);
        }

        const preloadModules = new Set<string>();
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== "chunk") continue;
          if (chunk.name === "app") {
            preloadModules.add(chunk.fileName);
            // Preload only substantial static imports (>48 kB) so tiny shared chunks don't clog
            // the browser's HTTP/2 preload queue during initial HTML parse.
            for (const dep of chunk.imports) {
              const depChunk = bundle[dep];
              if (depChunk?.type === "chunk" && depChunk.code.length >= 48 * 1024) {
                preloadModules.add(dep);
              }
            }
          } else if (
            chunk.name === "managedAuth" ||
            chunk.name === "_chat" ||
            chunk.name === "_chat.index" ||
            chunk.name === "sv"
          ) {
            preloadModules.add(chunk.fileName);
          }
        }
        for (const file of preloadModules) {
          if (!indexAsset.source.includes(`/${file}`)) {
            hints.push(`    <link rel="modulepreload" crossorigin href="/${file}" />`);
          }
        }

        for (const file of criticalStatic) {
          if (indexAsset.source.includes(`/${file}`)) continue;
          hints.push(
            file.endsWith(".css")
              ? `    <link rel="preload" as="style" crossorigin href="/${file}" />`
              : `    <link rel="preload" as="font" type="font/woff2" crossorigin href="/${file}" />`,
          );
        }

        // Start Better Auth's session check at HTML parse time (before JS parses) so the session
        // and initial relay JWT are already in flight when planaAuthClient initializes.
        if (authUrl && !previewAuth) {
          const sessionUrl = JSON.stringify(
            `${authUrl.replace(/\/+$/u, "")}${PLANA_AUTH_BASE_PATH}/get-session`,
          );
          hints.push(
            `    <script>(()=>{const p=location.pathname;if(p==="/sign-in"||p==="/set-password"||p==="/guest")return;const u=${sessionUrl};window.__planaSessionPreflight={url:u,expiresAt:Date.now()+10000,response:fetch(u,{credentials:"include"}).then(r=>r.ok?r:null).catch(()=>null)};})();</script>`,
          );
        }

        if (hints.length > 0) {
          indexAsset.source = indexAsset.source.replace(
            "</head>",
            `${hints.join("\n")}\n  </head>`,
          );
        }
      },
    },
  };
}

function sharedPreviewCachePlugin(): Plugin {
  return {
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
  };
}

function previewAuthProxy(
  port: number,
  authUrl: string,
  policyUrl: string,
): Record<string, ProxyOptions> {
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
  const previewCookies = (host: string | undefined) => {
    const secure = previewOrigins.get(host ?? "")?.startsWith("https:");
    return { secure, prefix: `${secure ? "__Secure-" : ""}plana-dev-${port}.` };
  };
  const authOrigin = URL.parse(authUrl);
  const workerCookie =
    authOrigin?.protocol === "http:" &&
    (authOrigin.hostname === "127.0.0.1" || authOrigin.hostname === "localhost")
      ? "better-auth."
      : "__Secure-better-auth.";
  return {
    [`${PLANA_AUTH_BASE_PATH}/`]: {
      target: policyUrl,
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
          if (incoming.headers.origin) {
            request.setHeader("origin", authUrl);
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
          const cookies = response.headers["set-cookie"];
          if (!cookies) return;
          const { secure, prefix } = previewCookies(incoming.headers.host);
          response.headers["set-cookie"] = cookies
            .filter((cookie) => cookie.startsWith(workerCookie))
            .map((cookie) => {
              const scoped = (prefix + cookie.slice(workerCookie.length)).replace(
                /;\s*Path=\/(?=;|$)/i,
                `; Path=${PLANA_AUTH_BASE_PATH}`,
              );
              return secure ? scoped : scoped.replace(/;\s*Secure(?=;|$)/i, "");
            });
        });
      },
    },
  };
}
