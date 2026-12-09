import { vodValidationRequestSchema } from "../domain/vod.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { PublicApiError } from "../domain/errors.js";
import type { GatewayService } from "../services/gateway-service.js";
import type { PersonAssetService } from "../services/person-asset-service.js";
import { tokenAllowsAssetLibrary } from "../services/asset-library-access.js";
import type { AuthContext } from "../domain/types.js";
import { SCOPES } from "../domain/scopes.js";

const capabilitySchema = z.enum(["text", "image", "video"]).optional();
const passthroughBodySchema = z.record(z.unknown());

export async function registerV1Routes(app: FastifyInstance, gateway: GatewayService, people: PersonAssetService) {
  const portraitAuth = async (request: FastifyRequest): Promise<AuthContext> => {
    const context = await gateway.auth.authenticate(request, SCOPES.assetsAccess);
    const objectId = (request.params as { id?: string } | undefined)?.id;
    const project = objectId ? String((await people.owned(context.account.id, objectId)).data.projectKey ?? "")
      : String((request.body as Record<string, unknown> | undefined)?.project_name ?? (request.body as Record<string, unknown> | undefined)?.asset_library_key ?? "");
    if (project && !tokenAllowsAssetLibrary(context.token, project)) throw new PublicApiError(403, "asset_library_denied", "API token cannot access this asset library.");
    return context;
  };

  app.get("/v1/models", async (request) => {
    const query = z.object({ capability: capabilitySchema }).parse(request.query);
    return gateway.listModels(request, query.capability);
  });

  app.get("/v1/asset-libraries", async (request) => gateway.listAssetLibraries(request));

  app.post("/", async (request, reply) => {
    const body = request.body == null ? {} : passthroughBodySchema.parse(request.body);
    const result = await gateway.passthroughAssetLibrary(request, body, request.url);
    for (const [key, value] of Object.entries(result.headers)) reply.header(key, value);
    return reply.status(result.statusCode).send(result.body);
  });

  app.post("/v1/visual-validation/sessions", async (request) => {
    const context = await portraitAuth(request);
    const input = vodValidationRequestSchema.parse(request.body);
    return people.createSession(context.account.id, (input.asset_library_key ?? input.project_name)!, input.end_user_id, {accountId:context.account.id,token:context.token,userId:null,sourceIp:context.sourceIp}, z.string().min(1).max(200).optional().parse(request.headers["idempotency-key"]));
  });
  app.get("/v1/visual-validation/sessions/:id", async (request) => {
    const context = await portraitAuth(request);
    return people.getSession(context.account.id, (request.params as { id: string }).id);
  });
  app.post("/v1/visual-validation/sessions/:id/confirm", async (request) => {
    const context = await portraitAuth(request);
    return people.confirm(context.account.id, (request.params as { id: string }).id, {accountId:context.account.id,token:context.token,userId:null,sourceIp:context.sourceIp});
  });
  app.get("/visual-validation/callback", async (request, reply) => {
    const q = request.query as Record<string, string>;
    const result = await people.callback(q.session_id ?? "", q.state ?? "", q.bytedToken ?? "", q.resultCode ?? "");
    return reply.type("text/html; charset=utf-8").send(`<!doctype html><meta charset="utf-8"><title>真人认证</title><p>${String((result as Record<string, unknown>).status) === "verified" ? "认证成功，请返回网站。" : "认证结果正在确认，请返回网站查看状态。"}</p>`);
  });
  app.get("/v1/person-groups", async (request) => { const c=await portraitAuth(request); return people.list(c.account.id,"group",undefined,c.token.assetLibraryAccessMode === "all" ? undefined : c.token.allowedAssetLibraryKeys); });
  app.get("/v1/person-groups/:id/assets", async (request) => { const c=await portraitAuth(request); return people.list(c.account.id,"asset",(request.params as {id:string}).id); });
  app.post("/v1/person-groups/:id/assets", async (request) => {
    const c=await portraitAuth(request); const b=z.object({url:z.string().url(),asset_type:z.enum(["Image","Video","Audio"]),name:z.string().max(256).optional()}).parse(request.body);
    return people.createAsset(c.account.id,(request.params as {id:string}).id,b.url,b.asset_type,b.name, {accountId:c.account.id,token:c.token,userId:null,sourceIp:c.sourceIp}, z.string().min(1).max(200).optional().parse(request.headers["idempotency-key"]));
  });
  app.get("/v1/assets/:id", async (request) => { const c=await portraitAuth(request); return people.getAsset(c.account.id,(request.params as {id:string}).id); });
  app.patch("/v1/assets/:id", async (request) => { const c=await portraitAuth(request); const b=z.object({name:z.string().min(1).max(256)}).parse(request.body); return people.change(c.account.id,(request.params as {id:string}).id,"asset",false,b.name,{accountId:c.account.id,token:c.token,userId:null,sourceIp:c.sourceIp}, z.string().min(1).max(200).optional().parse(request.headers["idempotency-key"])); });
  app.delete("/v1/assets/:id", async (request) => { const c=await portraitAuth(request); return people.change(c.account.id,(request.params as {id:string}).id,"asset",true,undefined,{accountId:c.account.id,token:c.token,userId:null,sourceIp:c.sourceIp}, z.string().min(1).max(200).optional().parse(request.headers["idempotency-key"])); });
  app.patch("/v1/person-groups/:id", async (request) => { const c=await portraitAuth(request); const b=z.object({name:z.string().min(1).max(256)}).parse(request.body); return people.change(c.account.id,(request.params as {id:string}).id,"group",false,b.name,{accountId:c.account.id,token:c.token,userId:null,sourceIp:c.sourceIp}, z.string().min(1).max(200).optional().parse(request.headers["idempotency-key"])); });
  app.delete("/v1/person-groups/:id", async (request) => { const c=await portraitAuth(request); return people.change(c.account.id,(request.params as {id:string}).id,"group",true,undefined,{accountId:c.account.id,token:c.token,userId:null,sourceIp:c.sourceIp}, z.string().min(1).max(200).optional().parse(request.headers["idempotency-key"])); });

  app.post("/callbacks/video/:id/:token", async (request) => {
    const params = z.object({ id: z.string(), token: z.string().length(64) }).parse(request.params);
    return gateway.receiveVideoNotification(params.id, params.token, z.record(z.unknown()).parse(request.body));
  });

  app.post("/v1/videos/generations", async (request, reply) => {
    const body = passthroughBodySchema.parse(request.body);
    const result = await gateway.createConfiguredVideo(request, body);
    for (const [key, value] of Object.entries(result.headers)) reply.header(key, value);
    return reply.status(result.statusCode).send(result.body);
  });

  app.post("/v1/images/generations", { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
    const body = passthroughBodySchema.parse(request.body);
    const result = await gateway.createConfiguredImage(request, body);
    for (const [key, value] of Object.entries(result.headers)) reply.header(key, value);
    return reply.status(result.statusCode).send(result.body);
  });

  app.post("/v1/images/edits", { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
    if (!request.headers.authorization) {
      throw new PublicApiError(404, "image_edits_not_supported", "Use POST /v1/images/generations with reference_images instead.");
    }
    const body = passthroughBodySchema.parse(request.body);
    if (!Object.prototype.hasOwnProperty.call(body, "reference_images")) {
      throw new PublicApiError(400, "reference_images_required", "Image edits require reference_images URL(s).");
    }
    const result = await gateway.createConfiguredImage(request, body);
    for (const [key, value] of Object.entries(result.headers)) reply.header(key, value);
    return reply.status(result.statusCode).send(result.body);
  });

  app.get("/v1/images/:taskId", async (request, reply) => {
    const { taskId } = z.object({ taskId: z.string().min(1) }).parse(request.params);
    const result = await gateway.queryConfiguredTask(request, taskId);
    for (const [key, value] of Object.entries(result.headers)) reply.header(key, value);
    return reply.status(result.statusCode).send(result.body);
  });

  app.get("/v1/tasks/:taskId", async (request, reply) => {
    const { taskId } = z.object({ taskId: z.string().min(1) }).parse(request.params);
    const result = await gateway.queryConfiguredTask(request, taskId);
    for (const [key, value] of Object.entries(result.headers)) reply.header(key, value);
    return reply.status(result.statusCode).send(result.body);
  });

  app.post("/v1/responses", { bodyLimit: 32 * 1024 * 1024 }, (request, reply) =>
    forwardPassthrough(gateway, request, reply)
  );

  app.route({
    method: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    url: "/v1/*",
    handler: (request, reply) => forwardPassthrough(gateway, request, reply)
  });

  app.route({
    method: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    url: "/*",
    handler: (request, reply) => forwardPassthrough(gateway, request, reply)
  });
}

async function forwardPassthrough(gateway: GatewayService, request: FastifyRequest, reply: FastifyReply) {
  const body = request.body == null ? {} : passthroughBodySchema.parse(request.body);
  const url = new URL(request.url, "http://gateway.local");
  const isAssetRequest = Object.prototype.hasOwnProperty.call(body, "ProjectName") || url.searchParams.has("Action") || url.searchParams.has("action");
  const result = isAssetRequest
    ? await gateway.passthroughAssetLibrary(request, body, request.url)
    : await gateway.passthroughPath(request, body, request.url, "text");
  for (const [key, value] of Object.entries(result.headers)) reply.header(key, value);
  return reply.status(result.statusCode).send(result.body);
}
