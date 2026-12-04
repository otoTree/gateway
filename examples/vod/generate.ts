import { randomUUID } from "node:crypto";
import { VodGatewayClient } from "./client.js";
const client = new VodGatewayClient(process.env.GATEWAY_URL ?? "http://127.0.0.1:3000", process.env.GATEWAY_API_TOKEN ?? "");
if (!process.env.GATEWAY_API_TOKEN || !process.env.VOD_MODEL) throw new Error("Set GATEWAY_API_TOKEN and VOD_MODEL to an enabled platform model.");
const input = { model: process.env.VOD_MODEL, prompt: "海边日落，镜头缓慢向前推进", output: { duration:5, resolution:"720p" } };
console.log(await client.estimate(input));
// Persist this key with the caller's job before sending. A network retry must reuse it.
const key = process.env.IDEMPOTENCY_KEY ?? randomUUID();
const task = await client.generate(input,key);
console.log({key,...task});
const result = await client.wait(task.id,AbortSignal.timeout(20*60*1000));
console.log(result);
// completed + pending_usage is a usable result whose charge remains under reconciliation.
// Never automatically create another task after submission_unknown or a local timeout.
