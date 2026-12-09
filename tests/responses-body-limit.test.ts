import fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerV1Routes } from "../src/routes/v1.js";
import type { GatewayService } from "../src/services/gateway-service.js";
import type { PersonAssetService } from "../src/services/person-asset-service.js";

describe("Responses request size", () => {
  it("forwards a 32 MiB JSON body, rejects larger bodies before forwarding, and keeps other route limits", async () => {
    const app = fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
    const passthroughPath = vi.fn(async () => ({
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: Buffer.from('{"ok":true}')
    }));
    await registerV1Routes(app, { passthroughPath } as unknown as GatewayService, {} as PersonAssetService);
    const sizedBody = (bytes: number) => '{"input":"' + "x".repeat(bytes - 12) + '"}';
    try {
      const accepted = await app.inject({
        method: "POST", url: "/v1/responses", headers: { "content-type": "application/json" },
        payload: sizedBody(32 * 1024 * 1024)
      });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json()).toEqual({ ok: true });
      expect(passthroughPath).toHaveBeenCalledOnce();
      expect(passthroughPath.mock.calls[0]?.slice(2)).toEqual(["/v1/responses", "text"]);

      const rejected = await app.inject({
        method: "POST", url: "/v1/responses", headers: { "content-type": "application/json" },
        payload: sizedBody(32 * 1024 * 1024 + 1)
      });
      expect(rejected.statusCode).toBe(413);
      expect(passthroughPath).toHaveBeenCalledOnce();

      const other = await app.inject({
        method: "POST", url: "/v1/chat/completions", headers: { "content-type": "application/json" },
        payload: sizedBody(2 * 1024 * 1024 + 1)
      });
      expect(other.statusCode).toBe(413);
      expect(passthroughPath).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });
});
