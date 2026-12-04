import type { Provider } from "../domain/types.js";
import { obj, vodConfig, vodScope, vodError, type Json, type VodUsage } from "../domain/vod.js";
import { decodeTencentTc3Credentials, signTencentTc3Request } from "../lib/tencent-tc3.js";
import { getPath } from "../lib/json-path.js";
import type { VodRepository } from "../repositories/vod-repository.js";

export class VodRequestError extends Error {
  constructor(readonly code: string, readonly definiteRejection: boolean, readonly requestId: string | null = null) { super(`VOD request failed: ${code}`); }
}
const actions = new Set(["CreateAigcVideoTask", "DescribeTaskDetail", "CreateAigcMaterial", "DescribeAigcMaterial", "DeleteAigcMaterial", "ModifyAigcMaterial", "CreateAigcMaterialGroup", "DescribeAigcMaterialGroup", "ModifyAigcMaterialGroup", "DescribeAigcMaterialList", "DescribeAigcMaterialGroupList", "CreateAigcLivenessValidate", "DescribeAigcLivenessValidateResult"]);
export class TencentVodClient {
  constructor(private readonly repository: VodRepository, private readonly fetcher: typeof fetch = fetch) {}
  async call(provider: Provider, action: string, payload: Json): Promise<Json> {
    if (!actions.has(action)) return vodError("vod_action_denied", "This VOD Action is not permitted.");
    const c = vodConfig(provider, false);
    if (!await this.repository.checkAction(vodScope(provider), action, c.actionLimits[action] ?? c.actionQps)) throw new VodRequestError("local_rate_limited", true);
    const url = new URL(provider.baseUrl);
    if (!["vod.tencentcloudapi.com", "vod.intl.tencentcloudapi.com", "127.0.0.1", "localhost"].includes(url.hostname)) return vodError("vod_endpoint_invalid", "Unexpected VOD endpoint.", 503);
    if (url.hostname.endsWith("tencentcloudapi.com") && (url.protocol !== "https:" || url.hostname !== (c.site === "domestic" ? "vod.tencentcloudapi.com" : "vod.intl.tencentcloudapi.com"))) return vodError("vod_endpoint_invalid", "VOD endpoint does not match its site.", 503);
    const body = JSON.stringify({ ...payload, SubAppId: c.subAppId });
    let secret = provider.secretRef;
    if (secret.startsWith("env:")) secret = process.env[secret.slice(4)] ?? "";
    const headers = signTencentTc3Request({ url, action, body, service: "vod", version: "2018-07-17", region: String(provider.config.region ?? ""), credentials: decodeTencentTc3Credentials(secret) });
    let response: Response;
    try { response = await this.fetcher(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(c.requestTimeoutMs) }); }
    catch { throw new VodRequestError("transport_unknown", false); }
    let raw: Json;
    try { const reader = response.body?.getReader(); if (!reader) throw new Error();
      const chunks: Uint8Array[] = []; let size = 0;
      try { for (;;) { const { value, done } = await reader.read(); if (done) break; size += value.byteLength; if (size > 4 * 1024 * 1024) { await reader.cancel(); throw new Error(); } chunks.push(value); } } finally { reader.releaseLock(); }
      raw = obj(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
    catch { throw new VodRequestError("response_unknown", false); }
    const envelope = obj(raw.Response); const error = obj(envelope.Error);
    if (!response.ok || error.Code || !raw.Response) {
      const code = typeof error.Code === "string" ? error.Code : `http_${response.status}`;
      throw new VodRequestError(code, /^(InvalidParameter|MissingParameter|AuthFailure|UnauthorizedOperation|LimitExceeded|RequestLimitExceeded|UnsupportedOperation|ResourceNotFound)(\.|$)/.test(code), typeof envelope.RequestId === "string" ? envelope.RequestId : null);
    }
    return raw;
  }
}
export function parseVodTask(raw: Json, kind: "video" | "material") {
  const response = obj(raw.Response); const task = obj(response[kind === "video" ? "AigcVideoTask" : "CreateAigcMaterialTask"]);
  if (!Object.keys(task).length) throw new VodRequestError("task_type_mismatch", false);
  const status = String(response.Status ?? task.Status ?? "");
  const finished = status === "FINISH";
  const failed = ["FAIL", "FAILED", "EXPIRED"].includes(status) || finished && (task.ErrCode !== undefined && String(task.ErrCode) !== "0" || task.ErrCodeExt !== undefined && !["", "0", "Success", "SUCCESS"].includes(String(task.ErrCodeExt)));
  if (finished && task.ErrCode === undefined) throw new VodRequestError("task_error_status_missing", false);
  return { status: failed ? status === "EXPIRED" ? "expired" as const : "failed" as const : finished ? "completed" as const : "processing" as const,
    output: obj(task.Output), errorCode: failed ? String(task.ErrCodeExt || task.ErrCode || status) : null,
    // Provider messages can echo signed reference URLs. Do not persist them as ordinary errors.
    errorMessage: failed ? "The provider rejected or expired the task. Use its RequestId for investigation." : null,
    requestId: response.RequestId ?? null };
}
export function vodUsage(raw: Json, provider: Provider, imageCount: number): VodUsage {
  const c = vodConfig(provider, false);
  const numberAt = (path: string | undefined, integer = false): number | null => {
    if (!path) return null; const v = getPath(raw, path);
    return typeof v === "number" && Number.isFinite(v) && v >= 0 && (!integer || Number.isSafeInteger(v)) ? v : null;
  };
  const tokens = c.usagePaths.tokens ? obj(getPath(raw, c.usagePaths.tokens)) : {};
  const token = (key: string) => typeof tokens[key] === "number" && Number.isSafeInteger(tokens[key]) && Number(tokens[key]) >= 0 ? Number(tokens[key]) : null;
  return { inputImages: c.usagePaths.inputImages ? numberAt(c.usagePaths.inputImages, true) : imageCount, inputSeconds: numberAt(c.usagePaths.inputSeconds), outputSeconds: numberAt(c.usagePaths.outputSeconds), completionTokens: token("CompletionTokens"), totalTokens: token("TotalTokens"), inputSecondsBillable: c.inputSecondsAreBillable };
}
export function vodOutputs(output: Json, storageMode: string): Json[] {
  if (!Array.isArray(output.FileInfos)) return [];
  return output.FileInfos.flatMap(v => {
    const f = obj(v); if (typeof f.FileUrl !== "string") return [];
    let u: URL; try { u = new URL(f.FileUrl); } catch { return []; }
    if (!["https:", "http:"].includes(u.protocol) || u.username || u.password) return [];
    return [{ type: f.UsageType === "last_frame_url" ? "image" : "video", usage: f.UsageType === "last_frame_url" ? "last_frame" : "result", url: f.FileUrl, expires_at: f.ExpireTime ?? output.ExpireTime ?? null, storage_mode: storageMode }];
  });
}
