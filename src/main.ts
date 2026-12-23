import { authorized, eventsEnabled } from "./events.js";
import { eventDiagnostic } from "./events-diagnostics.js";
import { Buffer } from "node:buffer";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import QRCode from "qrcode";
import { z } from "zod";
import { ADMIN_PAGE } from "./admin-page.js";
import {
  DEFAULT_RETENTION_LIMIT_BYTES,
  MAX_RETENTION_LIMIT_BYTES,
  MIN_RETENTION_LIMIT_BYTES,
  MIB,
  SAFE_PROJECT_HISTORY_BUDGET_BYTES,
  VERSION,
  normalizeProfileId,
} from "./core.js";
import { MAX_MEDIA_BYTES, MCP_EMBED_MAX_BYTES } from "./media-v051.js";
import type { Env, SendableMediaKind, WeixinUserProfile } from "./types.js";
export { WeixinBotDO } from "./bot.js";

const REGISTRY_DO = "__registry__";
type JsonObject = Record<string, any>;
const result = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });

function must(value: unknown, name: string): string {
  const text = String(value ?? "").trim();
  if (!text) throw new Error(`缺少配置：${name}`);
  return text;
}

async function verifyAccess(request: Request, env: Env) {
  const team = must(env.TEAM_DOMAIN, "TEAM_DOMAIN").replace(/\/$/, "");
  const aud = must(env.POLICY_AUD, "POLICY_AUD");
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) throw new Error("缺少 Cloudflare Access JWT");
  const jwks = createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`));
  return (await jwtVerify(token, jwks, { issuer: team, audience: aud })).payload;
}

function stubByName(env: Env, name: string) {
  return env.WEIXIN_BOT.get(env.WEIXIN_BOT.idFromName(name));
}

async function callStub(stub: ReturnType<typeof stubByName>, path: string, init?: RequestInit): Promise<JsonObject> {
  const response = await stub.fetch(`https://weixin-bot.internal${path}`, init as any);
  const data = await response.json().catch(() => ({ error: "invalid_json", message: "Durable Object 返回了非 JSON 内容" })) as JsonObject;
  if (!response.ok) throw new Error(data.message || data.error || `Durable Object HTTP ${response.status}`);
  return data;
}

const callRegistry = (env: Env, path: string, init?: RequestInit) => callStub(stubByName(env, REGISTRY_DO), path, init);
const userStub = (env: Env, userId: string) => stubByName(env, `user:${normalizeProfileId(userId)}`);
const callUser = (env: Env, userId: string, path: string, init?: RequestInit) => callStub(userStub(env, userId), path, init);

async function callUserRaw(env: Env, userId: string, path: string, init?: RequestInit): Promise<Response> {
  const upstream = await userStub(env, userId).fetch(`https://weixin-bot.internal${path}`, init as any);
  const headers = new Headers();
  upstream.headers.forEach((value, key) => headers.set(key, value));
  const body = await upstream.arrayBuffer();
  return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers });
}

async function profiles(env: Env): Promise<WeixinUserProfile[]> {
  const data = await callRegistry(env, "/registry/users", { method: "GET" });
  return Array.isArray(data.users) ? data.users as WeixinUserProfile[] : [];
}

async function usersWithStatus(env: Env) {
  const list = await profiles(env);
  const users = await Promise.all(list.map(async (user) => {
    try { return { ...user, status: await callUser(env, user.id, "/status", { method: "GET" }) }; }
    catch (error) { return { ...user, status: { connected: false, historyBytes: 0, historyLimitBytes: DEFAULT_RETENTION_LIMIT_BYTES, error: error instanceof Error ? error.message : String(error) } }; }
  }));
  const totalHistoryBytes = users.reduce((sum, user) => sum + Number((user.status as JsonObject).historyBytes || 0), 0);
  const totalHistoryLimitBytes = users.reduce((sum, user) => sum + Number((user.status as JsonObject).historyLimitBytes || DEFAULT_RETENTION_LIMIT_BYTES), 0);
  return {
    users,
    storagePlan: {
      totalHistoryBytes,
      totalHistoryLimitBytes,
      safeBudgetBytes: SAFE_PROJECT_HISTORY_BUDGET_BYTES,
      withinSafeBudget: totalHistoryLimitBytes <= SAFE_PROJECT_HISTORY_BUDGET_BYTES,
    },
  };
}

async function resolveRecipients(env: Env, requested?: string[]): Promise<WeixinUserProfile[]> {
  const list = await profiles(env);
  const enabled = list.filter((user) => user.enabled);
  if (!enabled.length) throw new Error("尚未在 /admin 添加可用微信用户");
  if (requested?.length) {
    const unique = [...new Set(requested.map(normalizeProfileId))];
    return unique.map((id) => {
      const user = enabled.find((item) => item.id === id);
      if (!user) throw new Error(`微信用户 ${id} 不存在或已停用`);
      return user;
    });
  }
  const defaultUser = enabled.find((user) => user.isDefault);
  if (defaultUser) return [defaultUser];
  if (enabled.length === 1) return enabled;
  throw new Error("存在多个微信用户且未设置默认用户，请明确指定 recipients");
}

async function sendToRecipients(env: Env, text: string, requested?: string[]) {
  const targets = await resolveRecipients(env, requested);
  const results = await Promise.all(targets.map(async (user) => {
    try {
      const response = await callUser(env, user.id, "/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
      return { user: { id: user.id, name: user.name }, success: true, ...response };
    } catch (error) {
      return { user: { id: user.id, name: user.name }, success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));
  return { success: results.every((item) => item.success), recipients: results };
}

function routeMediaMetadata(metadata: unknown, user: WeixinUserProfile): unknown {
  if (!metadata || typeof metadata !== "object") return metadata;
  const copy = { ...(metadata as JsonObject) };
  if (Array.isArray(copy.media)) copy.media = copy.media.map((media: JsonObject) => ({ ...media, mediaRef: media.mediaRef ? `${user.id}:${media.mediaRef}` : media.mediaRef, user: { id: user.id, name: user.name } }));
  return copy;
}

function routeMessage(message: JsonObject, user: WeixinUserProfile): JsonObject {
  return {
    ...message,
    messageRef: `${user.id}:${message.messageRef}`,
    ...(message.replyTo ? { replyTo: `${user.id}:${message.replyTo}` } : {}),
    metadata: routeMediaMetadata(message.metadata, user),
    user: { id: user.id, name: user.name },
  };
}

async function pollRecipients(env: Env, limit: number, requested?: string[]) {
  const all = await profiles(env);
  const targets = requested?.length ? await resolveRecipients(env, requested) : all.filter((user) => user.enabled);
  if (!targets.length) return { success: true, pending: 0, messages: [], users: [] };
  const perUserLimit = Math.min(50, Math.max(1, limit));
  const results = await Promise.all(targets.map(async (user) => {
    try {
      const response = await callUser(env, user.id, "/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ limit: perUserLimit, userId: user.id, claim: true }) });
      const messages: JsonObject[] = (Array.isArray(response.messages) ? response.messages : []).map((message: JsonObject) => routeMessage(message, user));
      return { user: { id: user.id, name: user.name }, success: true, ...response, messages };
    } catch (error) {
      return { user: { id: user.id, name: user.name }, success: false, pending: 0, messages: [] as JsonObject[], error: error instanceof Error ? error.message : String(error) };
    }
  }));
  const messages: JsonObject[] = results.flatMap((item) => item.messages || []);
  messages.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  return { success: results.every((item) => item.success), pending: results.reduce((sum, item) => sum + Number(item.pending || 0), 0), messages: messages.slice(0, limit), users: results.map(({ messages: _messages, ...rest }) => rest) };
}

async function claimByRefs(env: Env, refs: string[]) {
  const list = await profiles(env), messages: JsonObject[] = [];
  const grouped = new Map<string,string[]>();
  for (const ref of refs) { const { userId, localRef } = splitGlobalRef(ref); const group = grouped.get(userId) || []; group.push(localRef); grouped.set(userId, group); }
  for (const [userId, localRefs] of grouped) {
    const user = list.find(u => u.id === userId && u.enabled); if (!user) continue;
    const data = await callUser(env,userId,"/messages/claim", { method:"POST",body:JSON.stringify({messageRefs:localRefs}) });
    for (const message of data.messages || []) messages.push({ ...routeMessage(message,user),processingToken:data.processingToken });
  }
  return {success:true,messages,pending:messages.length};
}

function splitGlobalRef(globalRef: string): { userId: string; localRef: string } {
  const index = globalRef.indexOf(":");
  if (index <= 0) throw new Error("引用格式无效，请使用 MCP 返回的原值");
  return { userId: normalizeProfileId(globalRef.slice(0, index)), localRef: globalRef.slice(index + 1) };
}

async function replyByRef(env: Env, globalRef: string, text: string, processingToken?: string) {
  const { userId, localRef } = splitGlobalRef(globalRef);
  const list = await profiles(env);
  const user = list.find((item) => item.id === userId);
  if (!user) throw new Error(`messageRef 对应的微信用户 ${userId} 已不存在`);
  const response = await callUser(env, userId, "/reply", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageRef: localRef, text, processingToken }) });
  return { ...response, messageRef: globalRef, user: { id: user.id, name: user.name } };
}

async function fetchUserMessagesForMerge(env: Env, user: WeixinUserProfile, needed: number) {
  let total = 0;
  let offset = 0;
  const messages: JsonObject[] = [];
  while (messages.length < needed) {
    const batchSize = Math.min(500, needed - messages.length);
    const response = await callUser(env, user.id, `/messages?limit=${batchSize}&offset=${offset}`, { method: "GET" });
    const batch: JsonObject[] = (Array.isArray(response.messages) ? response.messages : []).map((message: JsonObject) => routeMessage(message, user));
    total = Number(response.total || 0);
    messages.push(...batch);
    offset += batch.length;
    if (!batch.length || batch.length < batchSize || offset >= total) break;
  }
  return { total, messages };
}

async function aggregateMessages(env: Env, limit: number, offset: number) {
  const list = await profiles(env);
  const needed = Math.max(0, limit + offset);
  const data = await Promise.all(list.map(async (user) => {
    try { return await fetchUserMessagesForMerge(env, user, needed); }
    catch { return { total: 0, messages: [] as JsonObject[] }; }
  }));
  const messages: JsonObject[] = data.flatMap((item) => item.messages);
  messages.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  return { total: data.reduce((sum, item) => sum + item.total, 0), limit, offset, messages: messages.slice(offset, offset + limit) };
}

async function readGlobalMedia(env: Env, globalMediaRef: string) {
  const { userId, localRef } = splitGlobalRef(globalMediaRef);
  const response = await callUserRaw(env, userId, `/media/${encodeURIComponent(localRef)}`, { method: "GET" });
  if (!response.ok) {
    const data = await response.json().catch(() => ({})) as JsonObject;
    throw new Error(data.message || data.error || `读取媒体失败：HTTP ${response.status}`);
  }
  return { response, userId, localRef };
}

async function resolveMediaSource(env: Env, params: { dataBase64?: string; sourceMediaRef?: string; kind: SendableMediaKind; mimeType?: string; fileName?: string }) {
  const hasBase64 = Boolean(params.dataBase64?.trim());
  const hasRef = Boolean(params.sourceMediaRef?.trim());
  if (hasBase64 === hasRef) throw new Error("dataBase64 和 sourceMediaRef 必须且只能提供一个");
  if (hasBase64) {
    const bytes = new Uint8Array(Buffer.from(params.dataBase64!.trim(), "base64"));
    if (!bytes.byteLength) throw new Error("dataBase64 为空或无效");
    if (bytes.byteLength > MAX_MEDIA_BYTES) throw new Error(`媒体超过 ${Math.floor(MAX_MEDIA_BYTES / MIB)}MB 上限`);
    return { bytes, kind: params.kind, mimeType: params.mimeType?.trim() || "application/octet-stream", fileName: params.fileName?.trim() || (params.kind === "image" ? "image.jpg" : params.kind === "video" ? "video.mp4" : "file.bin") };
  }
  const media = await readGlobalMedia(env, params.sourceMediaRef!);
  const bytes = new Uint8Array(await media.response.arrayBuffer());
  const sourceKind = media.response.headers.get("x-weixin-media-kind") || "";
  if (sourceKind === "voice") throw new Error("当前官方微信发送链路尚未验证语音上传发送，不能转发语音媒体");
  if (!["image", "file", "video"].includes(sourceKind)) throw new Error(`sourceMediaRef 的媒体类型 ${sourceKind || "unknown"} 不支持发送`);
  return {
    bytes,
    kind: sourceKind as SendableMediaKind,
    mimeType: media.response.headers.get("content-type") || params.mimeType?.trim() || "application/octet-stream",
    fileName: decodeURIComponent((media.response.headers.get("content-disposition") || "").match(/filename\*=UTF-8''([^;]+)/i)?.[1] || "") || params.fileName?.trim() || (sourceKind === "image" ? "image.jpg" : sourceKind === "video" ? "video.mp4" : "file.bin"),
  };
}

async function sendMediaToRecipients(env: Env, params: { recipients?: string[]; kind: SendableMediaKind; dataBase64?: string; sourceMediaRef?: string; mimeType?: string; fileName?: string; caption?: string }) {
  const targets = await resolveRecipients(env, params.recipients);
  const source = await resolveMediaSource(env, params);
  const dataBase64 = Buffer.from(source.bytes).toString("base64");
  const results: JsonObject[] = [];
  for (const user of targets) {
    try {
      const response = await callUser(env, user.id, "/send-media", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: source.kind, dataBase64, mimeType: source.mimeType, fileName: source.fileName, caption: params.caption || "" }),
      });
      results.push({ user: { id: user.id, name: user.name }, success: true, ...response });
    } catch (error) {
      results.push({ user: { id: user.id, name: user.name }, success: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { success: results.every((item) => item.success), source: { kind: source.kind, mimeType: source.mimeType, fileName: source.fileName, sizeBytes: source.bytes.byteLength }, recipients: results };
}

async function mediaToolResult(env: Env, globalMediaRef: string) {
  const { response } = await readGlobalMedia(env, globalMediaRef);
  const size = Number(response.headers.get("content-length") || "0");
  const mimeType = response.headers.get("content-type") || "application/octet-stream";
  const kind = response.headers.get("x-weixin-media-kind") || "file";
  const fileName = decodeURIComponent((response.headers.get("content-disposition") || "").match(/filename\*=UTF-8''([^;]+)/i)?.[1] || "") || "media.bin";
  if (size > MCP_EMBED_MAX_BYTES) return result({ mediaRef: globalMediaRef, kind, mimeType, fileName, sizeBytes: size, embedded: false, reason: `媒体超过 MCP 内嵌安全上限 ${Math.floor(MCP_EMBED_MAX_BYTES / MIB)}MB，可在 /admin 下载查看。` });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const data = Buffer.from(bytes).toString("base64");
  const meta = { type: "text" as const, text: JSON.stringify({ mediaRef: globalMediaRef, kind, mimeType, fileName, sizeBytes: bytes.byteLength, embedded: true }, null, 2) };
  if (mimeType.startsWith("image/")) return { content: [meta, { type: "image", data, mimeType }] as any };
  if (["audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4"].includes(mimeType)) return { content: [meta, { type: "audio", data, mimeType }] as any };
  return { content: [meta, { type: "resource", resource: { uri: `weixin-media://${encodeURIComponent(globalMediaRef)}`, mimeType, blob: data } }] as any };
}

// This server and its identity closure belong to ONE verified HTTP request.
function createServer(env: Env, identity: Readonly<JWTPayload>) {
  const server = new McpServer({ name: "weixin-mcp-worker", version: VERSION });
  server.registerTool("get_profile", {
    description: "Return the profile represented by this request's verified Access credentials. The opaque ID remains stable across token refresh, reconnection and display-metadata changes.",
    inputSchema: z.strictObject({}),
    outputSchema: z.strictObject({
      id: z.string().min(1).regex(/\S/).describe("Opaque profile identifier, unique within this app and unchanged across token refresh, reconnection and display-metadata changes. Never reassigned to another profile."),
      name: z.string().optional().describe("Display name for the authenticated profile."),
      email: z.string().optional().describe("Email address for display; not used as the profile identity."),
      nickname: z.string().optional().describe("A useful label that helps users distinguish connected profiles."),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { "openai/profile": true },
  }, async () => {
    if (typeof identity.sub !== "string" || !identity.sub.trim()) {
      return { isError: true, content: [{ type: "text", text: "access_denied: Valid Access subject required for profile identity." }] };
    }
    // Freeze this namespace/algorithm: changing it would change existing profile IDs.
    // Hash the exact subject, never a token, email, grant or Weixin user alias.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(["weixin-mcp-worker:profile:v1", identity.sub])));
    const profile = {
      id: `prf_${Buffer.from(digest).toString("hex")}`,
      ...(typeof identity.name === "string" && identity.name.trim() ? { name: identity.name } : {}),
      ...(typeof identity.email === "string" && identity.email.trim() ? { email: identity.email } : {}),
    };
    return { isError: false, structuredContent: profile, content: [{ type: "text", text: JSON.stringify(profile) }] };
  });
  server.registerTool("weixin_users", { description: "列出 /admin 中维护的微信用户、默认用户、绑定状态和存储计划。", inputSchema: {} }, async () => result(await usersWithStatus(env)));
  server.registerTool("weixin_status", { description: "检查微信 MCP 的多用户绑定、消息、历史存储、自动清理和最近轮询状态及全局事件订阅和投递状态。expiresAt 为最早有效到期时间，历史时间为空表示暂无记录。connected 和 hasContextToken 仅表示本地凭证存在；请用 contextState 判断最近已知会话状态，available 不保证实时有效。不会返回凭证。", inputSchema: {} }, async () => {
    const [snapshot, events] = await Promise.all([
      usersWithStatus(env),
      callRegistry(env, "/events/status", { method: "GET" }).catch(() => ({ error: "diagnostics_unavailable" })),
    ]);
    return result({ ...snapshot, events });
  });
  server.registerTool("weixin_send", { description: "发送文本给一个或多个已配置微信用户。省略 recipients 时发送给默认用户。", inputSchema: { recipients: z.array(z.string().min(1).max(32)).min(1).max(10).optional(), text: z.string().min(1).max(70_000) } }, async ({ recipients, text }) => result(await sendToRecipients(env, text, recipients)));
  server.registerTool("weixin_send_media", { description: "发送图片、文件或视频。媒体可来自 base64 或已有 sourceMediaRef；不发送语音。", inputSchema: { recipients: z.array(z.string().min(1).max(32)).min(1).max(10).optional(), kind: z.enum(["image", "file", "video"]), dataBase64: z.string().optional(), sourceMediaRef: z.string().optional(), mimeType: z.string().max(120).optional(), fileName: z.string().max(180).optional(), caption: z.string().max(70_000).optional() } }, async (args) => result(await sendMediaToRecipients(env, args as any)));
  server.registerTool("weixin_poll", { description: "读取微信消息。收到 weixin.message.received 时必须传 messageRefs 原值，原子领取并避免重复处理；空 messages 静默。省略 messageRefs 保留旧按需拉取接口。", inputSchema: { messageRefs: z.array(z.string().min(3).max(180)).min(1).max(100).optional(), limit: z.number().int().min(1).max(100).optional().default(20), recipients: z.array(z.string().min(1).max(32)).min(1).max(10).optional() } }, async ({ limit, recipients, messageRefs }) => result(messageRefs ? await claimByRefs(env,messageRefs) : await pollRecipients(env, limit, recipients)));
  server.registerTool("weixin_media_get", { description: "读取 weixin_poll 返回的 mediaRef。图片/常见音频以内嵌 MCP 多模态内容返回，其他文件作为二进制 resource。", inputSchema: { mediaRef: z.string().min(3).max(220) } }, async ({ mediaRef }) => mediaToolResult(env, mediaRef));
  server.registerTool("weixin_reply", { description: "回复 weixin_poll 返回的具体微信消息，Worker 自动定位用户和 context_token；如读取结果有 processingToken，请原样传入。重复回复不会再次发送。", inputSchema: { processingToken: z.string().max(100).optional(), messageRef: z.string().min(3).max(180), text: z.string().min(1).max(70_000) } }, async ({ messageRef, text, processingToken }) => result(await replyByRef(env, messageRef, text, processingToken)));
  return server;
}

function accessDenied(error: unknown) {
  return Response.json({ error: "access_denied", message: error instanceof Error ? error.message : String(error) }, { status: 403 });
}

async function handleAdmin(request: Request, env: Env, pathname: string): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && pathname === "/admin/api/users") return Response.json(await usersWithStatus(env));
  if (request.method === "GET" && pathname === "/admin/api/messages") {
    const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get("limit") || "100", 10) || 100));
    const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") || "0", 10) || 0);
    return Response.json(await aggregateMessages(env, limit, offset));
  }
  if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  if (pathname === "/admin/api/users/create") {
    const snapshot = await usersWithStatus(env);
    if (snapshot.storagePlan.totalHistoryLimitBytes + DEFAULT_RETENTION_LIMIT_BYTES > SAFE_PROJECT_HISTORY_BUDGET_BYTES) throw new Error("新增用户会使本项目历史保留配置超过 4GB 安全预算；请先降低现有用户额度");
    return Response.json(await callRegistry(env, "/registry/create", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  }
  if (pathname === "/admin/api/users/update") return Response.json(await callRegistry(env, "/registry/update", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  if (pathname === "/admin/api/users/delete") {
    const userId = normalizeProfileId(body.id);
    await callUser(env, userId, "/reset", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    return Response.json(await callRegistry(env, "/registry/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: userId }) }));
  }
  if (pathname === "/admin/api/retention") {
    const userId = normalizeProfileId(body.userId);
    const limitMB = Number(body.limitMB);
    const limitBytes = Math.round(limitMB * MIB);
    if (!Number.isFinite(limitMB) || limitBytes < MIN_RETENTION_LIMIT_BYTES || limitBytes > MAX_RETENTION_LIMIT_BYTES) throw new Error("历史数据保留上限范围为 50-700 MB/用户");
    const snapshot = await usersWithStatus(env);
    const user = snapshot.users.find((item) => item.id === userId);
    if (!user) throw new Error(`微信用户 ${userId} 不存在`);
    const oldLimit = Number((user.status as JsonObject).historyLimitBytes || DEFAULT_RETENTION_LIMIT_BYTES);
    const planned = snapshot.storagePlan.totalHistoryLimitBytes - oldLimit + limitBytes;
    if (planned > SAFE_PROJECT_HISTORY_BUDGET_BYTES) throw new Error("该设置会使本项目历史保留上限合计超过 4GB 安全预算");
    return Response.json(await callUser(env, userId, "/retention", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ limitMB }) }));
  }
  if (pathname === "/admin/api/login/start") {
    const userId = normalizeProfileId(body.userId);
    const data = await callUser(env, userId, "/login/start", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const qrSvg = await QRCode.toString(String(data.qrcodeUrl), { type: "svg", errorCorrectionLevel: "M", margin: 1, width: 320 });
    return Response.json({ ...data, userId, qrSvg });
  }
  if (pathname === "/admin/api/login/status") {
    const userId = normalizeProfileId(body.userId);
    return Response.json(await callUser(env, userId, "/login/status", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: body.sessionId, verifyCode: body.verifyCode }) }));
  }
  if (pathname === "/admin/api/send") {
    const userId = normalizeProfileId(body.userId);
    return Response.json(await callUser(env, userId, "/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: body.text }) }));
  }
  if (pathname === "/admin/api/send-media") {
    const userId = normalizeProfileId(body.userId);
    return Response.json(await callUser(env, userId, "/send-media", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  }
  if (pathname === "/admin/api/poll") {
    const userId = normalizeProfileId(body.userId);
    return Response.json(await callUser(env, userId, "/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ limit: body.limit || 20 }) }));
  }
  if (pathname === "/admin/api/reply") {
    const userId = normalizeProfileId(body.userId);
    return Response.json(await callUser(env, userId, "/reply", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageRef: body.messageRef, text: body.text }) }));
  }
  if (pathname === "/admin/api/messages/delete") {
    const { userId, localRef } = splitGlobalRef(String(body.messageRef || ""));
    return Response.json(await callUser(env, userId, "/messages/delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageRef: localRef }) }));
  }
  if (pathname === "/admin/api/messages/clear") {
    const userId = normalizeProfileId(body.userId);
    return Response.json(await callUser(env, userId, "/messages/clear", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
  }
  return Response.json({ error: "not_found" }, { status: 404 });
}

async function handleAdminMedia(env: Env, pathname: string) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length !== 4 || parts[0] !== "admin" || parts[1] !== "media") return new Response("Not Found", { status: 404 });
  const userId = normalizeProfileId(decodeURIComponent(parts[2]));
  const mediaRef = decodeURIComponent(parts[3]);
  const response = await callUserRaw(env, userId, `/media/${encodeURIComponent(mediaRef)}`, { method: "GET" });
  if (!response.ok) return response;
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, max-age=3600");
  headers.set("x-robots-tag", "noindex, nofollow");
  return new Response(response.body, { status: response.status, headers });
}

export default {
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (!eventsEnabled(env)) return;
    // Preserve iLink getUpdates upstream ingestion. Only ChatGPT's trigger changes.
    ctx.waitUntil((async () => {
      const list = (await profiles(env)).filter(user => user.enabled);
      await Promise.all(list.map(async user => {
        try { await callUser(env,user.id,"/poll",{method:"POST",body:JSON.stringify({limit:50,userId:user.id})}); }
        catch { console.warn({method:"weixin/upstream",authorized:true,reason:"upstream_poll_failed"}); }
      }));
      await callRegistry(env,"/events/tick",{method:"POST",body:"{}"});
    })());
  },
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/") return Response.json({ ok: true, service: "weixin-mcp-worker", version: VERSION, mcp: "/mcp", admin: "/admin", health: "/health" });
    if (url.pathname === "/setup") return new Response("Not Found", { status: 404 });
    const allowed = url.pathname === "/mcp" || url.pathname === "/health" || url.pathname === "/admin" || url.pathname.startsWith("/admin/api/") || url.pathname.startsWith("/admin/media/");
    if (!allowed) return new Response("Not Found", { status: 404 });
    let identity;
    try { identity = await verifyAccess(request, env); } catch (error) { return accessDenied(error); }
    if (url.pathname === "/admin") return new Response(ADMIN_PAGE, { headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
    } });
    if (url.pathname.startsWith("/admin/media/")) {
      try { return await handleAdminMedia(env, url.pathname); }
      catch (error) { return Response.json({ error: "media_error", message: error instanceof Error ? error.message : String(error) }, { status: 400 }); }
    }
    if (url.pathname.startsWith("/admin/api/")) {
      if (request.method !== "GET") {
        const contentType = (request.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
        if (contentType !== "application/json") return Response.json({ error: "unsupported_media_type", message: "管理 API 仅接受 application/json" }, { status: 415 });
        const origin = request.headers.get("origin");
        if (origin && origin !== url.origin) return Response.json({ error: "cross_origin_denied", message: "拒绝跨站管理请求" }, { status: 403 });
      }
      try {
        const response = await handleAdmin(request, env, url.pathname);
        const headers = new Headers(response.headers);
        headers.set("cache-control", "no-store");
        headers.set("x-content-type-options", "nosniff");
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
      }
      catch (error) { return Response.json({ error: "admin_error", message: error instanceof Error ? error.message : String(error) }, { status: 400, headers: { "cache-control": "no-store" } }); }
    }
    if (url.pathname === "/health") {
      try { return Response.json({ ok: true, service: "weixin-mcp-worker", version: VERSION, user: identity.email || identity.sub || "authenticated", weixin: await usersWithStatus(env) }); }
      catch (error) { return Response.json({ ok: false, service: "weixin-mcp-worker", version: VERSION, error: error instanceof Error ? error.message : String(error) }, { status: 503 }); }
    }
    // The pinned SDK supports MCP 2.0, but predates the Events extension.
    // Keep all existing tool transport handling intact; route the extension's
    // JSON-RPC methods through the same Access-authenticated endpoint.
    const rpc = request.method === "POST" ? await request.clone().json().catch(() => null) as JsonObject | null : null;
    const owner = typeof identity.sub === "string" ? identity.sub : "";
    if (rpc && ["events/list", "events/subscribe", "events/unsubscribe"].includes(rpc.method)) {
      if (rpc.jsonrpc !== "2.0" || !(typeof rpc.id === "string" || typeof rpc.id === "number")) {
        return Response.json({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32600, message: "Invalid Request" } });
      }
      let response: Response;
      let data: JsonObject;
      try {
        response = await stubByName(env, REGISTRY_DO).fetch("https://weixin-bot.internal/events/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method: rpc.method, owner, params: rpc.params ?? {} }) }) as unknown as Response;
        data = await response.json() as JsonObject;
      } catch {
        console.warn(eventDiagnostic(rpc.method, rpc.params, false, null, eventsEnabled(env), authorized(owner, env)));
        return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32603, message: "internal_error" } }, { headers: { "cache-control": "no-store" } });
      }
      const diagnostic = eventDiagnostic(rpc.method, rpc.params, response.ok, data, eventsEnabled(env), authorized(owner, env));
      if (response.ok) console.info(diagnostic); else console.warn(diagnostic);
      return Response.json(response.ok ? { jsonrpc: "2.0", id: rpc.id, result: { ...data, resultType: "complete" } } : { jsonrpc: "2.0", id: rpc.id, error: { code: data.code || -32603, message: data.reason || "Event operation failed", data: { reason: data.reason || "internal_error", ...data.details } } }, { headers: { "cache-control": "no-store" } });
    }
    const response = await createMcpHandler(() => createServer(env, identity), { route: "/mcp", responseMode: "json" })(request, env, ctx);
    if (rpc?.method === "server/discover" && authorized(owner, env) && response.ok && response.headers.get("content-type")?.includes("application/json")) {
      const data = await response.clone().json() as JsonObject;
      if (data.result?.capabilities && data.result.supportedVersions?.includes("2026-07-28")) {
        data.result.capabilities.events = {};
        const headers = new Headers(response.headers); headers.delete("content-length");
        return Response.json(data, { status: response.status, headers });
      }
    }
    return response;
  },
};
