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
  const policyOrigin = URL.parse(policyUrl)?.origin;
  const origins = new Set([
    URL.parse(relayUrl)?.origin,
    policyOrigin !== URL.parse(hostedAppUrl ?? "")?.origin ? policyOrigin : undefined,
    URL.parse(STARTING_ORG_POLICY.ui.logoUrl)?.origin,
  ]);
  return {
    name: "plana:hosted-dashboard-assets",
    apply: "build",
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        const chunks = Object.values(bundle).filter((entry) => entry.type === "chunk");
        const startup = chunks.filter((chunk) =>
          /^(?:index|app|managedAuth|_chat|_chat\.index|sv)$/u.test(chunk.name),
        );
        const dependencies = (roots: typeof chunks) => {
          const files = new Set(roots.map((chunk) => chunk.fileName));
          for (const file of files) {
            const chunk = bundle[file];
            if (chunk?.type === "chunk") {
              for (const dep of chunk.imports) files.add(dep);
            }
          }
          return [...files];
        };
        const boot = dependencies(startup);
        const styles = new Set(
          boot.flatMap((file) => {
            const entry = bundle[file];
            return entry?.type === "chunk" ? [...(entry.viteMetadata?.importedCss ?? [])] : [];
          }),
        );
        const fonts = Object.keys(bundle).filter((file) =>
          /^assets\/(?:inter|instrument-sans)-latin-wght-normal-[\w-]{8}\.woff2$/u.test(file),
        );

        // Cloudflare allows 100 rules. A wildcard would also cache SPA fallback HTML for missing chunks.
        const size = (file: string) => {
          const entry = bundle[file];
          if (!entry) return 0;
          return entry.type === "chunk" ? entry.code.length : entry.source.length;
        };
        const cached = new Set<string>();
        for (const tier of [
          [...boot, ...styles, ...fonts],
          dependencies(
            chunks.filter((chunk) => chunk.name === "ChatView" || chunk.name === "McpAppPageView"),
          ),
          dependencies(
            chunks.filter((chunk) => chunk.name === "sign-in" || chunk.name === "PlanaAuthPage"),
          ),
        ]) {
          for (const file of tier.sort((a, b) => size(b) - size(a))) {
            if (cached.size >= 100) break;
            if (bundle[file] && /^assets\/.+-[\w-]{8}\.(?:m?js|css|woff2)$/u.test(file)) {
              cached.add(file);
            }
          }
        }
        this.emitFile({
          type: "asset",
          fileName: "_headers",
          source: [...cached]
            .sort()
            .map((file) => `/${file}\n  Cache-Control: public, max-age=31536000, immutable\n`)
            .join("\n"),
        });

        const indexAsset = bundle["index.html"];
        if (indexAsset?.type !== "asset" || typeof indexAsset.source !== "string") return;
        const hints: string[] = [];
        for (const origin of origins) {
          if (origin) hints.push(`    <link rel="preconnect" href="${origin}" crossorigin />`);
        }
        const modules = new Set<string>();
        for (const chunk of startup) {
          modules.add(chunk.fileName);
          if (chunk.name !== "app") continue;
          // Tiny shared chunks compete with the critical imports in the browser's preload queue.
          for (const dep of chunk.imports) {
            const entry = bundle[dep];
            if (entry?.type === "chunk" && entry.code.length >= 48 * 1024) modules.add(dep);
          }
        }
        for (const file of [...modules, ...styles, ...fonts]) {
          if (indexAsset.source.includes(`/${file}`)) continue;
          const attrs = styles.has(file)
            ? 'rel="preload" as="style"'
            : modules.has(file)
              ? 'rel="modulepreload"'
              : 'rel="preload" as="font" type="font/woff2"';
          hints.push(`    <link ${attrs} crossorigin href="/${file}" />`);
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
