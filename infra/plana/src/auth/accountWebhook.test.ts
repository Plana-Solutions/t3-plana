import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { signAccountWebhook } from "./accountWebhook.ts";

it.effect("signs like Standard Webhooks, with or without the whsec_ prefix", () =>
  Effect.gen(function* () {
    const key = Buffer.from("plana-account-webhook-key");
    const body = '{"type":"user.created","data":{"id":"u1","orgId":"o1"}}';
    const tag = yield* Effect.promise(async () =>
      crypto.subtle.sign(
        "HMAC",
        await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [
          "sign",
        ]),
        new TextEncoder().encode(`msg_1.1700000000.${body}`),
      ),
    );
    const expected = `v1,${Buffer.from(tag).toString("base64")}`;
    for (const secret of [key.toString("base64"), `whsec_${key.toString("base64")}`]) {
      const signature = yield* signAccountWebhook({
        secret: Redacted.make(secret),
        id: "msg_1",
        timestamp: 1_700_000_000,
        body,
      });
      assert.equal(signature, expected);
    }
  }),
);
