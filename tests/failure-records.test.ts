import { describe, expect, it } from "vitest";
import { failureRecord, hasUpstreamError, rememberUpstreamResponse, upstreamErrorCode, upstreamErrorMessage } from "../src/lib/failure-record.js";
import { PublicApiError } from "../src/domain/errors.js";

describe("upstream failure diagnostics", () => {
  it.each([
    { ResponseMetadata: { RequestId: "volc-1", Error: { Code: "InvalidAsset", Message: "Download rejected" } } },
    { Response: { RequestId: "tencent-1", Error: { Code: "InvalidAsset", Message: "Download rejected" } } },
    { Result: { Asset: { Status: "Failed", FailReason: { Code: "InvalidAsset", Message: "Download rejected" } } } },
    { code: 0, Result: { ErrorCode: "InvalidAsset", ErrorMessage: "Download rejected" } }
  ])("retains provider code and message in supported envelopes: %j", (payload) => {
    expect(upstreamErrorCode(payload, "generic")).toBe("InvalidAsset");
    expect(upstreamErrorMessage(payload, "generic")).toBe("Download rejected");
  });

  it("recognizes business failures inside HTTP 200 responses without treating error:null as failure", () => {
    expect(hasUpstreamError({ ResponseMetadata: { Error: { Code: "Rejected", Message: "Denied" } } })).toBe(true);
    expect(hasUpstreamError({ error: null, status: "processing" })).toBe(false);
  });

  it.each([null, {}, { Code: "", Message: "" }, { Code: "  ", Message: null }, { details: {} }])(
    "ignores empty error placeholders in successful asset responses: %j", (error) => {
      expect(hasUpstreamError({ Result: { Status: "Active", Error: error } })).toBe(false);
      expect(hasUpstreamError({ Result: { Status: "Processing", Error: error } })).toBe(false);
    }
  );

  it.each([{ Code: "Rejected", Message: "" }, { Code: "", Message: "Denied" }, { details: { reason: "Denied" } }])(
    "still rejects populated error objects: %j", (error) => {
      expect(hasUpstreamError({ Result: { Status: "Active", Error: error } })).toBe(true);
    }
  );

  it("preserves HTTP metadata and response through multiple public error wrappers", () => {
    const payload = { error: { code: "quota_exceeded", message: "Upstream quota exhausted" } };
    rememberUpstreamResponse(payload, Response.json(payload, { status: 429, headers: { "x-request-id": "provider-429" } }), "GenerateImage");
    const original = Object.assign(new Error("Upstream quota exhausted"), { payload, statusCode: 429 });
    const wrapped = Object.assign(new Error("Public failure", { cause: original }), { statusCode: 502 });
    expect(failureRecord({ stage: "generation_create", error: new Error("Wrapped again", { cause: wrapped }) })).toMatchObject({
      code: "quota_exceeded", message: "Upstream quota exhausted", source: "upstream", httpStatus: 429,
      upstreamRequestId: "provider-429", action: "GenerateImage", response: payload, responseUnavailable: false
    });
  });

  it("distinguishes missing responses from upstream failures without a readable reason", () => {
    expect(failureRecord({ stage: "asset_query", error: new Error("socket disconnected") })).toMatchObject({
      source: "transport", response: null, responseUnavailable: true, httpStatus: null
    });
    expect(failureRecord({ stage: "generation_query", error: Object.assign(new PublicApiError(502, "model_service_unreachable", "Network failure"), { cause: new Error("connection reset") }) })).toMatchObject({
      source: "transport", response: null, responseUnavailable: true, httpStatus: null
    });
    expect(failureRecord({ stage: "request", error: new PublicApiError(400, "invalid_request", "Invalid model") })).toMatchObject({ source: "platform", httpStatus: null });
    const payload = { Result: { Asset: { Status: "Failed" } } };
    expect(failureRecord({ stage: "asset_query", payload, code: "asset_processing_failed", message: "Upstream supplied no failure reason" })).toMatchObject({
      source: "upstream", response: payload, responseUnavailable: false, message: "Upstream supplied no failure reason"
    });
  });

  it("redacts credentials and media while keeping useful failure details", () => {
    const record = failureRecord({ stage: "asset_query", payload: {
      Error: { Code: "DownloadFailed", Message: "Cannot fetch https://cdn.example/a.png?signature=secret-signature" },
      access_token: "secret-access", refreshToken: "secret-refresh", Authorization: "Bearer secret-key",
      nested: { api_key: "secret-api", b64_json: "secret-media", data: "data:image/png;base64,c2VjcmV0" },
      RequestId: "diagnostic-request"
    } });
    const serialized = JSON.stringify(record);
    for (const secret of ["secret-signature", "secret-access", "secret-refresh", "secret-key", "secret-api", "secret-media", "c2VjcmV0"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(record).toMatchObject({ code: "DownloadFailed", upstreamRequestId: "diagnostic-request" });
  });
});
