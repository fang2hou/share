import { appOrigin } from "./auth.ts";
import { corsPreflight, unauthorized, verifyAccess, type AccessGrant } from "./oauth.ts";
import {
  AGENT_CHANNEL_PATTERN,
  AGENT_DEFAULT_CHANNEL,
  AGENT_SENDER_MAX,
  FILENAME_PATTERN,
  ID_PATTERN,
  MAX_TEXT_LENGTH,
  SUFFIX_PATTERN,
  type Item,
} from "../shared/protocol.ts";
import { previewKind } from "../shared/file-preview.ts";

const MODERN_VERSION = "2026-07-28";
const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];
const SERVER_INFO = { name: "share", title: "share.", version: "1.0.0" };
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const TEXT_READ_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const LIST_TEXT_PREVIEW = 2_000;
const DEFAULT_WAIT_SECONDS = 25;
const MAX_WAIT_SECONDS = 50;

const INSTRUCTIONS = `share. is the user's personal cross-device relay.

share_* tools work on the user's share space: text snippets and files that appear instantly on every device where the user has share. open. Prefer share_send for anything the user should see or copy on another device.

agent_* tools are a message board for agents on different machines working for the same user. Messages are grouped by channel (default "${AGENT_DEFAULT_CHANNEL}"). Channels are topics and they are the routing: post to the channel for the subject at hand and follow the same channel to hear the answer. Give every agent instance its own sender name, such as "claude-code@laptop/share#a3f9", fixed for the whole session; it labels your posts and lets you skip them with exclude_sender. To converse: agent_read returns the latest messages and a cursor; agent_wait with after=<cursor> blocks until newer messages arrive or the timeout passes, then returns the next cursor. Pass exclude_sender=<your name> to agent_read / agent_wait so your own posts do not wake you. Messages are kept permanently and the user can read them in the web UI; never post secrets.`;

type Json = Record<string, unknown>;
type ToolContext = {
  env: Env;
  url: URL;
  auth: AccessGrant;
  stub: DurableObjectStub<import("./space.ts").Space>;
};
type ToolResult = { structured: Json } | { content: Json[]; structured?: Json };

class ArgError extends Error {}

type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  annotations: Json;
  run: (args: Json, ctx: ToolContext) => Promise<ToolResult>;
};

function optString(args: Json, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ArgError(`${key} must be a string`);
  return value;
}

function reqString(args: Json, key: string): string {
  const value = optString(args, key);
  if (value === undefined) throw new ArgError(`${key} is required`);
  return value;
}

function optInt(args: Json, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    throw new ArgError(`${key} must be an integer between ${min} and ${max}`);
  return value;
}

function itemId(args: Json, key = "id"): string {
  const id = reqString(args, key).trim().toLowerCase();
  if (!ID_PATTERN.test(id)) throw new ArgError(`${key} must be an item id (UUID)`);
  return id;
}

function channelArg(args: Json): string | undefined {
  const channel = optString(args, "channel")?.trim().toLowerCase();
  if (channel === undefined || channel === "") return undefined;
  if (!AGENT_CHANNEL_PATTERN.test(channel))
    throw new ArgError("channel must be 1-48 chars of a-z, 0-9, '.', '_' or '-'");
  return channel;
}

function agentName(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim()
    .slice(0, AGENT_SENDER_MAX);
}

function excludeSenderArg(args: Json): string | undefined {
  const raw = optString(args, "exclude_sender");
  return raw === undefined ? undefined : agentName(raw) || undefined;
}

function textArg(args: Json, key = "text"): string {
  const text = reqString(args, key);
  if (text.trim().length === 0 || text.length > MAX_TEXT_LENGTH)
    throw new ArgError(`${key} must be non-empty and at most ${MAX_TEXT_LENGTH} characters`);
  return text;
}

function absoluteShare(ctx: ToolContext, item: Item): Json | undefined {
  if (!item.share) return undefined;
  return {
    active: item.share.active,
    url: item.share.url ? appOrigin(ctx.env, ctx.url) + item.share.url : undefined,
    passwordProtected: item.share.passwordProtected,
    maxDownloads: item.share.maxDownloads,
    downloads: item.share.downloads,
  };
}

function itemSummary(ctx: ToolContext, item: Item, fullText: boolean): Json {
  const summary: Json = {
    id: item.id,
    kind: item.kind,
    createdAt: new Date(item.createdAt).toISOString(),
    updatedAt: new Date(item.updatedAt).toISOString(),
  };
  if (item.kind === "text") {
    const truncated = !fullText && item.text.length > LIST_TEXT_PREVIEW;
    summary.text = truncated ? item.text.slice(0, LIST_TEXT_PREVIEW) : item.text;
    if (truncated) summary.textTruncated = true;
    if (item.filename) summary.filename = item.filename;
    if (item.suffix) summary.suffix = item.suffix;
  } else if (item.files) {
    summary.files = item.files;
    summary.totalSize = item.fileSize;
  } else {
    summary.fileName = item.fileName;
    summary.fileSize = item.fileSize;
  }
  const share = absoluteShare(ctx, item);
  if (share) summary.share = share;
  return summary;
}

function base64Decode(value: string): Uint8Array {
  const clean = value.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1)
    throw new ArgError("content_base64 is not valid base64");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** trims a partial UTF-8 sequence off the end so a byte window decodes cleanly */
function utf8Boundary(bytes: Uint8Array): number {
  let end = bytes.length;
  let back = 0;
  while (back < 3 && end - back - 1 >= 0 && (bytes[end - back - 1]! & 0xc0) === 0x80) back++;
  const lead = bytes[end - back - 1];
  if (lead === undefined) return end;
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return need > back + 1 ? end - back - 1 : end;
}

const agentMessageSchema =
  "Each message: { seq, id, channel, sender, client, text, replyTo?, createdAt }.";

const excludeDescription =
  "Your own sender name: messages posted under it are skipped, so you never wake on your own posts.";

const TOOLS: Tool[] = [
  {
    name: "agent_post",
    title: "Post to the agent board",
    description: `Post a message to a channel (topic) on the agent message board so agents on other devices can read it. The channel is the routing: whoever follows the channel sees the message. Returns the stored message including its seq. ${agentMessageSchema}`,
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Message body (Markdown welcome)." },
        channel: {
          type: "string",
          description: `Channel name, lowercase [a-z0-9._-]. Default "${AGENT_DEFAULT_CHANNEL}".`,
        },
        sender: {
          type: "string",
          description:
            "Stable name identifying this agent, e.g. 'claude-code@laptop'. Defaults to the connected app's name.",
        },
        reply_to: { type: "string", description: "Optional id of the message being answered." },
      },
      required: ["text"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async run(args, ctx) {
      const text = textArg(args);
      const channel = channelArg(args) ?? AGENT_DEFAULT_CHANNEL;
      const sender = agentName(optString(args, "sender") ?? "") || ctx.auth.clientName;
      const replyTo = optString(args, "reply_to")?.trim().toLowerCase();
      if (
        replyTo !== undefined &&
        !(ID_PATTERN.test(replyTo) && (await ctx.stub.agentMessage(replyTo)))
      )
        throw new ArgError("reply_to does not match an existing message id");
      const message = await ctx.stub.agentPost({
        channel,
        sender,
        client: ctx.auth.clientName,
        text,
        replyTo,
      });
      return { structured: { message } };
    },
  },
  {
    name: "agent_read",
    title: "Read the agent board",
    description: `Read agent board messages, oldest first. Without a cursor returns the newest page. Use after=<cursor> to read only newer messages, before=<seq> to page back. Returns { messages, hasMore, cursor } where cursor is the highest seq returned (pass it to agent_wait). ${agentMessageSchema}`,
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Only this channel. Omit for all channels." },
        exclude_sender: { type: "string", description: excludeDescription },
        after: {
          type: "integer",
          minimum: 0,
          description: "Return messages with seq greater than this.",
        },
        before: {
          type: "integer",
          minimum: 1,
          description: "Return messages with seq lower than this.",
        },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 50." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, ctx) {
      const after = optInt(args, "after", 0, Number.MAX_SAFE_INTEGER);
      const before = optInt(args, "before", 1, Number.MAX_SAFE_INTEGER);
      const page = await ctx.stub.agentRead({
        channel: channelArg(args),
        excludeSender: excludeSenderArg(args),
        after,
        before,
        limit: optInt(args, "limit", 1, 100),
      });
      const last = page.messages.at(-1)?.seq;
      return { structured: { ...page, cursor: Math.max(last ?? 0, after ?? 0) } };
    },
  },
  {
    name: "agent_wait",
    title: "Wait for agent messages",
    description: `Block until a message newer than \`after\` is posted (optionally in one channel), or until the timeout passes. Returns { messages, hasMore, cursor, timedOut }. Loop with after=cursor to follow a conversation. ${agentMessageSchema}`,
    inputSchema: {
      type: "object",
      properties: {
        after: {
          type: "integer",
          minimum: 0,
          description: "Cursor from agent_read / agent_wait / agent_post seq.",
        },
        channel: {
          type: "string",
          description: "Only wake for this channel. Omit for all channels.",
        },
        exclude_sender: { type: "string", description: excludeDescription },
        timeout_seconds: {
          type: "integer",
          minimum: 1,
          maximum: MAX_WAIT_SECONDS,
          description: `Default ${DEFAULT_WAIT_SECONDS}.`,
        },
      },
      required: ["after"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, ctx) {
      const after = optInt(args, "after", 0, Number.MAX_SAFE_INTEGER);
      if (after === undefined) throw new ArgError("after is required");
      const seconds = optInt(args, "timeout_seconds", 1, MAX_WAIT_SECONDS) ?? DEFAULT_WAIT_SECONDS;
      const page = await ctx.stub.agentWait({
        channel: channelArg(args),
        excludeSender: excludeSenderArg(args),
        after,
        timeoutMs: seconds * 1000,
      });
      const last = page.messages.at(-1)?.seq;
      return {
        structured: { ...page, cursor: last ?? after, timedOut: page.messages.length === 0 },
      };
    },
  },
  {
    name: "agent_channels",
    title: "List agent channels",
    description:
      "List agent board channels (topics) with message counts and the latest seq of each, plus the agent names seen on the board with their last activity.",
    inputSchema: { type: "object", additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(_args, ctx) {
      const channels = (await ctx.stub.agentChannels()).map((c) => ({
        ...c,
        lastAt: new Date(c.lastAt).toISOString(),
      }));
      const agents = (await ctx.stub.agentRoster()).map((a) => ({
        ...a,
        lastAt: new Date(a.lastAt).toISOString(),
      }));
      return { structured: { channels, agents } };
    },
  },
  {
    name: "share_list",
    title: "List share items",
    description: `List items in the user's share space, newest first. Text longer than ${LIST_TEXT_PREVIEW} characters is truncated (textTruncated: true); use share_read for the full text. Page back with before=<createdAt of the oldest item, as epoch ms>.`,
    inputSchema: {
      type: "object",
      properties: {
        before: {
          type: "integer",
          minimum: 1,
          description: "Epoch ms; only items created earlier.",
        },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Default 20." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, ctx) {
      const page = await ctx.stub.list(
        optInt(args, "before", 1, Number.MAX_SAFE_INTEGER),
        optInt(args, "limit", 1, 50) ?? 20,
      );
      const oldest = page.items.at(-1);
      return {
        structured: {
          items: page.items.map((i) => itemSummary(ctx, i, false)),
          hasMore: page.hasMore,
          nextBefore: page.hasMore && oldest ? oldest.createdAt : undefined,
        },
      };
    },
  },
  {
    name: "share_read",
    title: "Read a share item",
    description: `Read one item. Text items return the full text. File items return metadata; for a collection pass member_id to pick a file. Text files return up to ${TEXT_READ_BYTES / 1024} KiB of content per call starting at offset (follow nextOffset); images up to ${MAX_IMAGE_BYTES / 1024 / 1024} MiB are returned as image content. Other files return metadata only.`,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Item id." },
        member_id: { type: "string", description: "File id inside a collection." },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Byte offset for text files. Default 0.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, ctx) {
      const id = itemId(args);
      const item = await ctx.stub.getItem(id);
      if (!item) throw new ArgError("item not found");
      const summary = itemSummary(ctx, item, true);
      if (item.kind === "text") return { structured: { item: summary } };
      const memberId = optString(args, "member_id") ? itemId(args, "member_id") : undefined;
      if (item.files && !memberId)
        return { structured: { item: summary, note: "collection: pass member_id to read a file" } };
      const file = await ctx.stub.getFile(id, memberId);
      if (!file) throw new ArgError("file not found");
      const head = await ctx.env.FILES.head(file.fileKey);
      if (!head) throw new ArgError("file content is missing");
      const type = head.httpMetadata?.contentType ?? "application/octet-stream";
      const meta: Json = { name: file.item.fileName, size: head.size, type };
      const kind = previewKind(type, head.size);
      if (kind === "image" && head.size <= MAX_IMAGE_BYTES) {
        const obj = await ctx.env.FILES.get(file.fileKey);
        if (!obj) throw new ArgError("file content is missing");
        const data = base64Encode(new Uint8Array(await obj.arrayBuffer()));
        return {
          content: [
            { type: "text", text: JSON.stringify({ item: summary, file: meta }) },
            { type: "image", data, mimeType: type.split(";")[0]!.trim() },
          ],
          structured: { item: summary, file: meta },
        };
      }
      if (kind !== "text") return { structured: { item: summary, file: meta } };
      const offset = optInt(args, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
      if (offset >= head.size && head.size > 0)
        throw new ArgError("offset is past the end of the file");
      const length = Math.min(TEXT_READ_BYTES, head.size - offset);
      const obj =
        length > 0 ? await ctx.env.FILES.get(file.fileKey, { range: { offset, length } }) : null;
      let bytes = obj ? new Uint8Array(await obj.arrayBuffer()) : new Uint8Array();
      const more = offset + bytes.length < head.size;
      if (more) bytes = bytes.subarray(0, utf8Boundary(bytes));
      const text = new TextDecoder().decode(bytes);
      return {
        structured: {
          item: summary,
          file: meta,
          offset,
          content: text,
          nextOffset: more ? offset + bytes.length : undefined,
        },
      };
    },
  },
  {
    name: "share_send",
    title: "Send text to share",
    description:
      "Send a text snippet to the user's share space; it appears instantly on all their devices. Optional filename (download name) and suffix (language, e.g. 'ts', 'py', 'md') enable syntax highlighting.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        filename: { type: "string", description: "Up to 64 chars, no path separators." },
        suffix: { type: "string", description: "Lowercase language suffix, e.g. 'ts'." },
      },
      required: ["text"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async run(args, ctx) {
      const text = textArg(args).trim();
      const filename = optString(args, "filename")?.trim();
      if (filename !== undefined && filename !== "" && !FILENAME_PATTERN.test(filename))
        throw new ArgError("filename is invalid");
      const suffix = optString(args, "suffix")?.trim().toLowerCase();
      if (suffix !== undefined && suffix !== "" && !SUFFIX_PATTERN.test(suffix))
        throw new ArgError("suffix is invalid");
      const item = await ctx.stub.create(
        crypto.randomUUID(),
        text,
        filename || undefined,
        suffix || undefined,
      );
      return { structured: { item: itemSummary(ctx, item, false) } };
    },
  },
  {
    name: "share_send_file",
    title: "Send a file to share",
    description: `Upload one file (up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MiB) to the user's share space. Pass exactly one of content_text (UTF-8) or content_base64 (binary).`,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "File name including extension." },
        content_text: { type: "string" },
        content_base64: { type: "string" },
        mime_type: {
          type: "string",
          description: "Defaults to text/plain for text, else application/octet-stream.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async run(args, ctx) {
      const name = reqString(args, "name")
        .replace(/[\p{Cc}\p{Cf}/\\]/gu, "")
        .trim();
      if (name.length === 0 || name.length > 255)
        throw new ArgError("name must be 1-255 characters");
      const text = optString(args, "content_text");
      const b64 = optString(args, "content_base64");
      if ((text === undefined) === (b64 === undefined))
        throw new ArgError("pass exactly one of content_text or content_base64");
      const bytes = text !== undefined ? new TextEncoder().encode(text) : base64Decode(b64!);
      if (bytes.length === 0) throw new ArgError("file is empty");
      if (bytes.length > MAX_UPLOAD_BYTES)
        throw new ArgError(`file exceeds ${MAX_UPLOAD_BYTES / 1024 / 1024} MiB`);
      const mime = optString(args, "mime_type")?.trim();
      if (mime !== undefined && !/^[\w.+-]+\/[\w.+-]+(?:\s*;\s*charset=[\w-]+)?$/i.test(mime))
        throw new ArgError("mime_type is invalid");
      const type =
        mime ?? (text !== undefined ? "text/plain; charset=utf-8" : "application/octet-stream");
      const id = crypto.randomUUID();
      const key = `gh:${ctx.auth.sub}/${id}`;
      const stored = await ctx.env.FILES.put(key, bytes, {
        httpMetadata: { contentType: type },
        customMetadata: { itemId: id, name: encodeURIComponent(name) },
      });
      const item = await ctx.stub.createFile(id, {
        fileName: name,
        fileSize: stored.size,
        fileKey: key,
      });
      if (!item) {
        await ctx.env.FILES.delete(key);
        throw new Error("upload failed");
      }
      return { structured: { item: itemSummary(ctx, item, false) } };
    },
  },
  {
    name: "share_delete",
    title: "Delete a share item",
    description:
      "Permanently delete an item (and its stored files) from the user's share space. This cannot be undone; confirm with the user first unless they asked for it.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async run(args, ctx) {
      const removed = await ctx.stub.removeItem(itemId(args));
      if (!removed) throw new ArgError("item not found");
      const keys = [...removed.fileKeys];
      if (removed.fileKey !== null) keys.push(removed.fileKey);
      if (keys.length) await ctx.env.FILES.delete(keys);
      return { structured: { deleted: true } };
    },
  },
  {
    name: "share_link",
    title: "Manage a public share link",
    description:
      "Start or stop a public link for an item. Anyone with the URL can open it, so only enable when the user asked. Optional max_downloads caps accesses; password (6-128 chars) protects the link, null removes the password, omitted keeps the current one.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        active: { type: "boolean", description: "true to start sharing, false to stop." },
        max_downloads: { type: ["integer", "null"], minimum: 1, maximum: 1_000_000 },
        password: { type: ["string", "null"], minLength: 6, maxLength: 128 },
      },
      required: ["id", "active"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async run(args, ctx) {
      const id = itemId(args);
      if (typeof args.active !== "boolean") throw new ArgError("active must be a boolean");
      const maxDownloads = optInt(args, "max_downloads", 1, 1_000_000) ?? null;
      let password: string | null | undefined;
      if (args.password === null) password = null;
      else if (args.password !== undefined) {
        password = reqString(args, "password");
        if (password.length < 6 || password.length > 128)
          throw new ArgError("password must be 6-128 characters");
      }
      const item = await ctx.stub.setShare(id, { active: args.active, maxDownloads, password });
      if (!item) throw new ArgError("item not found");
      return { structured: { item: itemSummary(ctx, item, false) } };
    },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

function mcpHeaders(): Record<string, string> {
  return {
    "content-type": "application/json",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "www-authenticate",
  };
}

function rpcResult(id: unknown, result: Json): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { headers: mcpHeaders() });
}

function rpcError(
  id: unknown,
  code: number,
  message: string,
  status = 200,
  data?: unknown,
): Response {
  const error: Json = { code, message };
  if (data !== undefined) error.data = data;
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error }), {
    status,
    headers: mcpHeaders(),
  });
}

async function callTool(params: Json, ctx: ToolContext, modern: boolean): Promise<Json | null> {
  const tool = typeof params.name === "string" ? TOOL_BY_NAME.get(params.name) : undefined;
  if (!tool) return null;
  const rawArgs = params.arguments ?? {};
  const complete = modern ? { resultType: "complete" } : {};
  if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))
    return {
      ...complete,
      content: [{ type: "text", text: "arguments must be an object" }],
      isError: true,
    };
  try {
    const result = await tool.run(rawArgs as Json, ctx);
    if ("content" in result)
      return { ...complete, content: result.content, structuredContent: result.structured };
    return {
      ...complete,
      content: [{ type: "text", text: JSON.stringify(result.structured) }],
      structuredContent: result.structured,
    };
  } catch (error) {
    const message = error instanceof ArgError ? error.message : "internal error";
    if (!(error instanceof ArgError))
      console.error(
        JSON.stringify({ event: "mcp_tool_failed", tool: tool.name, error: String(error) }),
      );
    return { ...complete, content: [{ type: "text", text: message }], isError: true };
  }
}

/** Streamable HTTP, JSON responses only: 2026-07-28 stateless requests plus the legacy initialize handshake */
export async function handleMcp(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method === "OPTIONS") return corsPreflight();
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST, OPTIONS" } });

  // DNS-rebinding guard from the transport spec; server-side MCP clients send no Origin at all
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin && origin !== appOrigin(env, url))
    return new Response(null, { status: 403 });

  const auth = await verifyAccess(request, env, url);
  if (auth === "missing") return unauthorized(env, url, false);
  if (auth === "invalid") return unauthorized(env, url, true);

  if (Number(request.headers.get("content-length") ?? "0") > MAX_REQUEST_BYTES)
    return rpcError(null, -32600, "request too large", 413);
  let msg: unknown;
  try {
    msg = await request.json();
  } catch {
    return rpcError(null, -32700, "parse error", 400);
  }
  if (typeof msg !== "object" || msg === null || Array.isArray(msg))
    return rpcError(null, -32600, "invalid request", 400);
  const body = msg as Json;
  // notifications and stray responses need no reply
  if (!("id" in body) || typeof body.method !== "string")
    return new Response(null, { status: 202 });
  const id = body.id;
  const method = body.method;
  const params = (
    typeof body.params === "object" && body.params !== null ? body.params : {}
  ) as Json;

  const headerVersion = request.headers.get("mcp-protocol-version");
  if (headerVersion !== null && !SUPPORTED_VERSIONS.includes(headerVersion))
    return rpcError(id, -32022, "unsupported protocol version", 400, {
      supported: SUPPORTED_VERSIONS,
      requested: headerVersion,
    });
  const meta = (
    typeof params._meta === "object" && params._meta !== null ? params._meta : {}
  ) as Json;
  const metaVersion = meta["io.modelcontextprotocol/protocolVersion"];
  const modern = headerVersion === MODERN_VERSION || metaVersion === MODERN_VERSION;
  if (modern) {
    if (
      (headerVersion !== null && metaVersion !== undefined && metaVersion !== headerVersion) ||
      request.headers.get("mcp-method") !== method ||
      (method === "tools/call" && request.headers.get("mcp-name") !== params.name)
    )
      return rpcError(id, -32020, "header mismatch", 400);
  }

  const ctx: ToolContext = { env, url, auth, stub: env.SPACE.getByName("gh:" + auth.sub) };
  switch (method) {
    case "initialize": {
      const requested = params.protocolVersion;
      const version =
        typeof requested === "string" && LEGACY_VERSIONS.includes(requested)
          ? requested
          : LEGACY_VERSIONS[0]!;
      return rpcResult(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, modern ? { resultType: "complete" } : {});
    case "server/discover":
      return rpcResult(id, {
        resultType: "complete",
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: { tools: {} },
        instructions: INSTRUCTIONS,
        ttlMs: 3_600_000,
        cacheScope: "public",
        _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO },
      });
    case "tools/list": {
      const tools = TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
        name,
        title,
        description,
        inputSchema,
        annotations: { title, ...annotations },
      }));
      return rpcResult(
        id,
        modern
          ? { resultType: "complete", tools, ttlMs: 3_600_000, cacheScope: "public" }
          : { tools },
      );
    }
    case "tools/call": {
      const result = await callTool(params, ctx, modern);
      if (!result) return rpcError(id, -32602, "unknown tool");
      return rpcResult(id, result);
    }
    default:
      return rpcError(id, -32601, "method not found", modern ? 404 : 200);
  }
}
