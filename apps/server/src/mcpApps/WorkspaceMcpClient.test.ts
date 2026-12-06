import { assert, it } from "@effect/vitest";
import { MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";

import * as WorkspaceMcpClient from "./WorkspaceMcpClient.ts";

const cfg: WorkspaceMcpClient.McpEndpointConfig = {
  mcpUrl: "https://executor.example.test/mcp",
  hostLabel: "executor.example.test",
  token: "secret-token",
};

const parseRpcBody = (request: HttpClientRequest.HttpClientRequest) =>
  JSON.parse(
    request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}",
  ) as { readonly id: number; readonly method: string };

it.effect("initializes the MCP session once across concurrent requests", () =>
  Effect.gen(function* () {
    const methods: Array<string> = [];
    const client = HttpClient.make((request) => {
      const rpc = parseRpcBody(request);
      methods.push(rpc.method);
      const response = Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json(
            { jsonrpc: "2.0", id: rpc.id, result: { ok: rpc.method } },
            { headers: { "mcp-session-id": "session-1" } },
          ),
        ),
      );
      return rpc.method === "initialize"
        ? Effect.yieldNow.pipe(Effect.andThen(response))
        : response;
    });

    const results = yield* Effect.gen(function* () {
      const mcp = yield* WorkspaceMcpClient.WorkspaceMcpClient;
      return yield* Effect.all(
        [
          mcp.request(cfg, "resources/list", {}),
          mcp.request(cfg, "tools/list", {}),
          mcp.request(cfg, "resources/read", { uri: "ui://a/b/index.html" }),
        ],
        { concurrency: "unbounded" },
      );
    }).pipe(
      Effect.provide(
        WorkspaceMcpClient.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
      ),
    );

    assert.equal(
      methods.filter((method) => method === "initialize").length,
      1,
      "SynchronizedRef prevents duplicate initialize calls",
    );
    assert.lengthOf(results, 3);
  }),
);

it.effect(
  "parses SSE JSON-RPC replies with retry priming, comments, multi-line data, and preceding notifications",
  () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) => {
        const rpc = parseRpcBody(request);
        if (rpc.method === "initialize") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                { jsonrpc: "2.0", id: rpc.id, result: {} },
                { headers: { "mcp-session-id": "session-sse" } },
              ),
            ),
          );
        }
        const ssePayload = [
          "retry: 3000",
          ": keepalive",
          "",
          'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}',
          "",
          `data: {"jsonrpc":"2.0","id":${rpc.id},`,
          `data: "result":{"resources":[{"uri":"ui://executor/a/index.html","mimeType":"${MCP_APP_MIME_TYPE}"}]}}`,
          "",
        ].join("\n");
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(ssePayload, {
              headers: { "content-type": "text/event-stream" },
            }),
          ),
        );
      });

      const result = yield* Effect.gen(function* () {
        const mcp = yield* WorkspaceMcpClient.WorkspaceMcpClient;
        return yield* mcp.request(cfg, "resources/list", {});
      }).pipe(
        Effect.provide(
          WorkspaceMcpClient.layer.pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
          ),
        ),
      );

      assert.deepEqual(result, {
        resources: [{ uri: "ui://executor/a/index.html", mimeType: MCP_APP_MIME_TYPE }],
      });
    }),
);

it.effect(
  "retries once on expired session and surfaces structured error without cause leakage",
  () =>
    Effect.gen(function* () {
      const methods: Array<string> = [];
      let toolAttempts = 0;
      const client = HttpClient.make((request) => {
        const rpc = parseRpcBody(request);
        methods.push(rpc.method);
        if (rpc.method === "initialize") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                { jsonrpc: "2.0", id: rpc.id, result: {} },
                { headers: { "mcp-session-id": `s-${methods.length}` } },
              ),
            ),
          );
        }
        toolAttempts += 1;
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
        );
      });

      const error = yield* Effect.gen(function* () {
        const mcp = yield* WorkspaceMcpClient.WorkspaceMcpClient;
        return yield* mcp.request(cfg, "tools/call", { name: "call" });
      }).pipe(
        Effect.flip,
        Effect.provide(
          WorkspaceMcpClient.layer.pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
          ),
        ),
      );

      assert.equal(toolAttempts, 2);
      assert.deepEqual(methods, ["initialize", "tools/call", "initialize", "tools/call"]);
      assert.equal(error.operation, "tools/call");
      assert.equal(error.reason, "session-expired");
      assert.equal(error.status, 404);
      assert.notInclude(error.message, cfg.token);
    }),
);
