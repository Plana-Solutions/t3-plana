// The laptop dials the sandbox. Inside this mutually authenticated socket, the
// sandbox is the HTTP client, so the laptop never opens a listening port.
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeTls from "node:tls";
import * as NodeFS from "node:fs";

const cipher = {
  minVersion: "TLSv1.2",
  maxVersion: "TLSv1.2",
  ciphers: "PSK-AES256-GCM-SHA384",
  ALPNProtocols: ["h2"],
};
const allowed = [
  "accept",
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
  "cache-control",
];
const headers = (input) =>
  Object.fromEntries(allowed.filter((k) => typeof input[k] === "string").map((k) => [k, input[k]]));
const valid = (method, path) => path === "/mcp" && ["POST", "GET", "DELETE"].includes(method);

export function dial({ host, port, key, registration }) {
  const { url, password } = JSON.parse(NodeFS.readFileSync(registration, "utf8"));
  const target = new URL("/mcp", url);
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || !password)
    throw Error("Invalid local Executor registration");
  const socket = NodeTls.connect({
    ...cipher,
    host,
    port,
    rejectUnauthorized: false, // PSK-only suite, no certificates
    pskCallback: () => ({ identity: "executor", psk: key }),
  });
  socket.setKeepAlive(true, 30000);
  socket.setTimeout(15000, () => socket.destroy());
  socket.once("secureConnect", () => {
    socket.setTimeout(0);
    if (socket.getCipher().name !== cipher.ciphers) return socket.destroy();
    const session = NodeHttp2.performServerHandshake(socket);
    session.on("error", () => socket.destroy());
    session.on("stream", (stream, h) => {
      stream.on("error", () => stream.close());
      if (!valid(h[":method"], h[":path"])) {
        stream.respond({ ":status": 403 });
        stream.end();
        return;
      }
      const upstream = NodeHttp.request(
        target,
        { method: h[":method"], headers: { ...headers(h), authorization: "Bearer " + password } },
        (res) => {
          if (stream.destroyed) return res.destroy();
          stream.respond({ ":status": res.statusCode, ...headers(res.headers) });
          res.on("error", () => stream.close());
          res.pipe(stream);
        },
      );
      stream.once("close", () => upstream.destroy());
      upstream.once("error", () => stream.close());
      stream.pipe(upstream);
    });
  });
  return socket;
}

export function listen(key, port = 49173, tunnel = 49174) {
  let session;
  const server = NodeTls.createServer(
    {
      ...cipher,
      pskCallback: (_, identity) =>
        identity === "executor" ? (typeof key === "function" ? key() : key) : null,
    },
    (socket) => {
      const current = NodeHttp2.connect("http://localhost", { createConnection: () => socket });
      session?.destroy();
      session = current;
      current.on("error", () => socket.destroy());
    },
  );
  server.listen(tunnel, "127.0.0.1");
  const mcp = NodeHttp.createServer((req, res) => {
    if (!valid(req.method, req.url)) return res.writeHead(403).end();
    if (!session || session.closed || session.destroyed) return res.writeHead(503).end();
    const stream = session.request({
      ":method": req.method,
      ":path": req.url,
      ...headers(req.headers),
    });
    stream.on("response", (h) => res.writeHead(h[":status"], headers(h)));
    stream.on("error", () => res.destroy());
    res.once("close", () => stream.close());
    req.pipe(stream).pipe(res);
  });
  mcp.listen(port, "127.0.0.1");
  return {
    server,
    mcp,
    close: () => {
      session?.destroy();
      server.close();
      mcp.close();
    },
  };
}

if (import.meta.main) listen(() => NodeFS.readFileSync("/run/plana-dev/key"));
