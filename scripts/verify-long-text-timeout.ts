import { createServer } from "node:http";
import { once } from "node:events";
import { strict as assert } from "node:assert";
import { DirectProviderProxy } from "../src/adapters/direct-provider-proxy.js";
import { textDispatcher } from "../src/adapters/text-request-transport.js";
import type { Provider, ModelAdapter } from "../src/domain/types.js";
// Free local transport check: wait longer than the previous 120-second limit.
const text = "long screenplay 镜头内容\n".repeat(30000);
let calls = 0;
const upstream = createServer((_req, res) => {
  calls++;
  setTimeout(() => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ output_text: text, usage: { input_tokens: 50000, output_tokens: 100000 } })); }, 125000);
});
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const address = upstream.address() as { port: number };
const started = Date.now();
try {
  const response = await new DirectProviderProxy().forward({ slug: "local-transport-check", baseUrl: `http://127.0.0.1:${address.port}`, authMode: "none", config: {}, commonHeaders: {}, commonQuery: {} } as Provider,
    { capability: "text" } as ModelAdapter, "/responses", "POST", {}, { input: "fixture" });
  const result = await response.json();
  assert.equal(result.output_text, text);
  assert.equal(result.usage.output_tokens, 100000);
  assert.equal(calls, 1);
  assert(Date.now() - started > 120000);
  console.log(JSON.stringify({ passed: true, elapsedMs: Date.now() - started, outputBytes: Buffer.byteLength(text), calls, usagePreserved: true }));
} finally {
  await textDispatcher.close();
  upstream.closeAllConnections();
  upstream.close();
}
