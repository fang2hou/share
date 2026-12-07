import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { signSession, signToken } from "../worker/auth.ts";
import type { AgentGrant, AgentMessage, Item } from "../shared/protocol.ts";

const BASE = "http://example.com";
const REDIRECT = "http://127.0.0.1:33418/callback";

type Tokens = { access_token: string; refresh_token: string; expires_in: number; scope: string };
type Rpc = { result?: Record<string, unknown>; error?: { code: number; message: string } };
type ToolOut = {
  structuredContent: Record<string, unknown>;
  isError?: boolean;
  content: unknown[];
};

async function sessionCookie(sub: string): Promise<string> {
  return "ts_session=" + (await signSession(env.SESSION_SECRET, { sub, login: "u" + sub }));
}

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(new Uint8Array(digest)) };
}

async function register(name = "Test Agent", redirect = REDIRECT): Promise<string> {
  const res = await SELF.fetch(BASE + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirect] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function authorizeUrl(
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
): string {
  const url = new URL(BASE + "/oauth/authorize");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", REDIRECT);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", "st-1");
  url.searchParams.set("resource", BASE + "/mcp");
  for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
  return url.toString();
}

async function consentToken(cookie: string, url: string): Promise<string> {
  const page = await SELF.fetch(url, { headers: { Cookie: cookie }, redirect: "manual" });
  expect(page.status).toBe(200);
  const html = await page.text();
  const match = /name="request" value="([^"]+)"/.exec(html);
  expect(match).not.toBeNull();
  return match![1]!.replaceAll("&quot;", '"');
}

async function decide(cookie: string, request: string, decision: string): Promise<URL> {
  const res = await SELF.fetch(BASE + "/oauth/authorize", {
    method: "POST",
    headers: { Cookie: cookie, Origin: BASE, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request, decision }).toString(),
    redirect: "manual",
  });
  expect(res.status).toBe(302);
  return new URL(res.headers.get("location")!);
}

async function tokenRequest(params: Record<string, string>): Promise<Response> {
  return SELF.fetch(BASE + "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
}

async function codeFor(sub: string, clientId: string): Promise<{ code: string; verifier: string }> {
  const { verifier, challenge } = await pkce();
  const cookie = await sessionCookie(sub);
  const request = await consentToken(cookie, authorizeUrl(clientId, challenge));
  const back = await decide(cookie, request, "allow");
  expect(back.searchParams.get("state")).toBe("st-1");
  expect(back.searchParams.get("iss")).toBe(BASE);
  return { code: back.searchParams.get("code")!, verifier };
}

async function connect(sub: string): Promise<Tokens & { clientId: string }> {
  const clientId = await register();
  const { code, verifier } = await codeFor(sub, clientId);
  const res = await tokenRequest({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: REDIRECT,
    resource: BASE + "/mcp",
  });
  expect(res.status).toBe(200);
  return { ...((await res.json()) as Tokens), clientId };
}

async function rpc(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Response> {
  return SELF.fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function call(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolOut> {
  const res = await rpc(token, "tools/call", { name, arguments: args });
  expect(res.status).toBe(200);
  const body = (await res.json()) as Rpc;
  return body.result as unknown as ToolOut;
}

describe("oauth discovery", () => {
  it("publishes protected-resource and authorization-server metadata", async () => {
    const prm = (await (
      await SELF.fetch(BASE + "/.well-known/oauth-protected-resource/mcp")
    ).json()) as Record<string, unknown>;
    expect(prm.resource).toBe(BASE + "/mcp");
    expect(prm.authorization_servers).toEqual([BASE]);
    const as = (await (
      await SELF.fetch(BASE + "/.well-known/oauth-authorization-server")
    ).json()) as Record<string, unknown>;
    expect(as.issuer).toBe(BASE);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.client_id_metadata_document_supported).toBe(true);
  });

  it("challenges unauthenticated MCP requests with resource metadata", async () => {
    const res = await SELF.fetch(BASE + "/mcp", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
    const bad = await rpc("nope.nope", "tools/list");
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("rejects unsafe redirect URIs at registration", async () => {
    for (const uri of [
      "http://evil.example/cb",
      "javascript:alert(1)",
      "https://x.example/#frag",
    ]) {
      const res = await SELF.fetch(BASE + "/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [uri] }),
      });
      expect(res.status).toBe(400);
    }
  });
});

describe("oauth authorization", () => {
  it("sends anonymous visitors through GitHub login and back to consent", async () => {
    const clientId = await register();
    const { challenge } = await pkce();
    const url = authorizeUrl(clientId, challenge);
    const res = await SELF.fetch(url, { redirect: "manual" });
    expect(res.status).toBe(302);
    const login = new URL(res.headers.get("location")!, BASE);
    expect(login.pathname).toBe("/auth/login");
    const next = login.searchParams.get("next")!;
    expect(next.startsWith("/oauth/authorize?")).toBe(true);

    const gh = await SELF.fetch(BASE + login.pathname + login.search, { redirect: "manual" });
    expect(gh.headers.get("location")).toContain("github.com/login/oauth/authorize");
    expect(
      gh.headers.getSetCookie().some((c) => c.startsWith("ts_next=%2Foauth%2Fauthorize")),
    ).toBe(true);

    const evil = await SELF.fetch(BASE + "/auth/login?next=https://evil.example", {
      redirect: "manual",
    });
    expect(evil.headers.getSetCookie().some((c) => c.startsWith("ts_next=;"))).toBe(true);
  });

  it("refuses unknown clients and unregistered redirects without redirecting", async () => {
    const { challenge } = await pkce();
    const cookie = await sessionCookie("40");
    const forged = await SELF.fetch(authorizeUrl("dcr_forged.sig", challenge), {
      headers: { Cookie: cookie },
      redirect: "manual",
    });
    expect(forged.status).toBe(400);
    const clientId = await register();
    const wrong = await SELF.fetch(
      authorizeUrl(clientId, challenge, { redirect_uri: "https://evil.example/cb" }),
      {
        headers: { Cookie: cookie },
        redirect: "manual",
      },
    );
    expect(wrong.status).toBe(400);
    const noPkce = await SELF.fetch(
      authorizeUrl(clientId, challenge, { code_challenge_method: "plain" }),
      {
        headers: { Cookie: cookie },
        redirect: "manual",
      },
    );
    expect(new URL(noPkce.headers.get("location")!).searchParams.get("error")).toBe(
      "invalid_request",
    );
  });

  it("lets browsers send a real Origin on the consent POST", async () => {
    // with Referrer-Policy: no-referrer, browsers serialize the form POST's Origin as "null"
    const clientId = await register();
    const { challenge } = await pkce();
    const page = await SELF.fetch(authorizeUrl(clientId, challenge), {
      headers: { Cookie: await sessionCookie("48") },
      redirect: "manual",
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("referrer-policy")).not.toBe("no-referrer");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
  });

  it("returns access_denied when the user declines", async () => {
    const clientId = await register();
    const { challenge } = await pkce();
    const cookie = await sessionCookie("41");
    const request = await consentToken(cookie, authorizeUrl(clientId, challenge));
    const back = await decide(cookie, request, "deny");
    expect(back.searchParams.get("error")).toBe("access_denied");
  });

  it("binds the consent form to the signed-in user and same-origin posts", async () => {
    const clientId = await register();
    const { challenge } = await pkce();
    const request = await consentToken(
      await sessionCookie("42"),
      authorizeUrl(clientId, challenge),
    );
    const other = await SELF.fetch(BASE + "/oauth/authorize", {
      method: "POST",
      headers: {
        Cookie: await sessionCookie("43"),
        Origin: BASE,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ request, decision: "allow" }).toString(),
      redirect: "manual",
    });
    expect(other.status).toBe(400);
    const crossSite = await SELF.fetch(BASE + "/oauth/authorize", {
      method: "POST",
      headers: {
        Cookie: await sessionCookie("42"),
        Origin: "https://evil.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ request, decision: "allow" }).toString(),
      redirect: "manual",
    });
    expect(crossSite.status).toBe(400);
  });

  it("enforces PKCE and single-use codes", async () => {
    const clientId = await register();
    const first = await codeFor("44", clientId);
    const wrongVerifier = await tokenRequest({
      grant_type: "authorization_code",
      code: first.code,
      code_verifier: (await pkce()).verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
    });
    expect(wrongVerifier.status).toBe(400);
    // a failed PKCE check burns the grant, so even the right verifier fails afterwards
    const retry = await tokenRequest({
      grant_type: "authorization_code",
      code: first.code,
      code_verifier: first.verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
    });
    expect(retry.status).toBe(400);

    const second = await codeFor("44", clientId);
    const params = {
      grant_type: "authorization_code",
      code: second.code,
      code_verifier: second.verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
    };
    const ok = await tokenRequest(params);
    expect(ok.status).toBe(200);
    const tokens = (await ok.json()) as Tokens;
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(200);
    const replay = await tokenRequest(params);
    expect(replay.status).toBe(400);
    // replay revokes the grant and every token it issued
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
  });

  it("rotates refresh tokens and revokes on reuse", async () => {
    const t = await connect("45");
    const refreshed = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: t.refresh_token,
      client_id: t.clientId,
    });
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as Tokens;
    expect(next.refresh_token).not.toBe(t.refresh_token);
    expect((await rpc(next.access_token, "tools/list")).status).toBe(200);
    const reuse = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: t.refresh_token,
      client_id: t.clientId,
    });
    expect(reuse.status).toBe(400);
    expect((await rpc(next.access_token, "tools/list")).status).toBe(401);
  });

  it("rejects tokens minted for another audience", async () => {
    const t = await connect("46");
    const [, grant] = t.refresh_token.split(".");
    const foreign = await signToken(env.SESSION_SECRET, "access", {
      sub: "46",
      gid: grant,
      aud: "https://other.example/mcp",
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    expect((await rpc(foreign, "tools/list")).status).toBe(401);
    const session = (await sessionCookie("46")).slice("ts_session=".length);
    expect((await rpc(session, "tools/list")).status).toBe(401);
  });

  it("lists and revokes connected apps from the web UI", async () => {
    const t = await connect("47");
    const cookie = await sessionCookie("47");
    const list = (await (
      await SELF.fetch(BASE + "/api/agent/grants", { headers: { Cookie: cookie } })
    ).json()) as { grants: AgentGrant[] };
    expect(list.grants).toHaveLength(1);
    expect(list.grants[0]!.clientName).toBe("Test Agent");
    const del = await SELF.fetch(BASE + "/api/agent/grants/" + list.grants[0]!.id, {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: BASE },
    });
    expect(del.status).toBe(200);
    expect((await rpc(t.access_token, "tools/list")).status).toBe(401);
  });
});

describe("mcp protocol", () => {
  it("handles the legacy initialize handshake", async () => {
    const t = await connect("50");
    const init = (await (
      await rpc(t.access_token, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "x", version: "1" },
      })
    ).json()) as Rpc;
    expect(init.result?.protocolVersion).toBe("2025-06-18");
    expect(init.result?.serverInfo).toMatchObject({ name: "share" });
    const note = await SELF.fetch(BASE + "/mcp", {
      method: "POST",
      headers: { authorization: "Bearer " + t.access_token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(note.status).toBe(202);
    const list = (await (await rpc(t.access_token, "tools/list")).json()) as Rpc;
    const names = (list.result!.tools as { name: string }[]).map((x) => x.name);
    expect(names).toEqual(
      expect.arrayContaining(["agent_post", "agent_wait", "share_send", "share_link"]),
    );
    expect(
      (await SELF.fetch(BASE + "/mcp", { headers: { authorization: "Bearer " + t.access_token } }))
        .status,
    ).toBe(405);
  });

  it("serves 2026-07-28 stateless requests and validates their headers", async () => {
    const t = await connect("51");
    const meta = {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
    const modern = { "mcp-protocol-version": "2026-07-28" };
    const discover = (await (
      await rpc(t.access_token, "server/discover", meta, {
        ...modern,
        "mcp-method": "server/discover",
      })
    ).json()) as Rpc;
    expect(discover.result?.resultType).toBe("complete");
    expect(discover.result?.supportedVersions).toContain("2026-07-28");
    const mismatch = await rpc(t.access_token, "tools/list", meta, {
      ...modern,
      "mcp-method": "tools/call",
    });
    expect(mismatch.status).toBe(400);
    expect(((await mismatch.json()) as Rpc).error?.code).toBe(-32020);
    const unknown = await rpc(t.access_token, "nope/nope", meta, {
      ...modern,
      "mcp-method": "nope/nope",
    });
    expect(unknown.status).toBe(404);
    const unsupported = await rpc(
      t.access_token,
      "tools/list",
      {},
      { "mcp-protocol-version": "1999-01-01" },
    );
    expect(((await unsupported.json()) as Rpc).error?.code).toBe(-32022);
  });

  it("rejects cross-origin browser requests", async () => {
    const t = await connect("52");
    const res = await rpc(t.access_token, "tools/list", {}, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });
});

describe("mcp share tools", () => {
  it("sends, lists, reads, links, and deletes items in the caller's space only", async () => {
    const t = await connect("60");
    const sent = await call(t.access_token, "share_send", {
      text: "hello from an agent",
      suffix: "md",
    });
    expect(sent.isError).toBeUndefined();
    const item = sent.structuredContent.item as { id: string; suffix: string };
    expect(item.suffix).toBe("md");

    const web = (await (
      await SELF.fetch(BASE + "/api/items", { headers: { Cookie: await sessionCookie("60") } })
    ).json()) as { items: Item[] };
    expect(web.items.map((i) => i.id)).toContain(item.id);
    const otherUser = (await (
      await SELF.fetch(BASE + "/api/items", { headers: { Cookie: await sessionCookie("61") } })
    ).json()) as { items: Item[] };
    expect(otherUser.items.map((i) => i.id)).not.toContain(item.id);

    const listed = await call(t.access_token, "share_list", {});
    expect((listed.structuredContent.items as { id: string }[])[0]!.id).toBe(item.id);
    const read = await call(t.access_token, "share_read", { id: item.id });
    expect((read.structuredContent.item as { text: string }).text).toBe("hello from an agent");

    const link = await call(t.access_token, "share_link", {
      id: item.id,
      active: true,
      max_downloads: 3,
    });
    const share = (link.structuredContent.item as { share: { url: string; active: boolean } })
      .share;
    expect(share.active).toBe(true);
    expect(share.url.startsWith(BASE + "/f/60.")).toBe(true);
    const publicPage = await SELF.fetch(share.url);
    expect(publicPage.status).toBe(200);

    const del = await call(t.access_token, "share_delete", { id: item.id });
    expect(del.structuredContent.deleted).toBe(true);
    const gone = await call(t.access_token, "share_read", { id: item.id });
    expect(gone.isError).toBe(true);
  });

  it("uploads files and reads text and images back", async () => {
    const t = await connect("62");
    const text = "line one\n日本語\n".repeat(3);
    const up = await call(t.access_token, "share_send_file", {
      name: "notes.txt",
      content_text: text,
    });
    const id = (up.structuredContent.item as { id: string }).id;
    const read = await call(t.access_token, "share_read", { id });
    expect(read.structuredContent.content).toBe(text);
    expect((read.structuredContent.file as { type: string }).type).toContain("text/plain");

    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const img = await call(t.access_token, "share_send_file", {
      name: "dot.png",
      content_base64: png,
      mime_type: "image/png",
    });
    const imgRead = await call(t.access_token, "share_read", {
      id: (img.structuredContent.item as { id: string }).id,
    });
    expect(imgRead.content).toContainEqual({ type: "image", data: png, mimeType: "image/png" });

    const bad = await call(t.access_token, "share_send_file", {
      name: "x.bin",
      content_base64: "!!!",
    });
    expect(bad.isError).toBe(true);
    const both = await call(t.access_token, "share_send_file", {
      name: "x",
      content_text: "a",
      content_base64: "YQ==",
    });
    expect(both.isError).toBe(true);
  });

  it("reports invalid arguments as tool errors and unknown tools as protocol errors", async () => {
    const t = await connect("63");
    const bad = await call(t.access_token, "share_read", { id: "not-a-uuid" });
    expect(bad.isError).toBe(true);
    const unknown = (await (
      await rpc(t.access_token, "tools/call", { name: "nope" })
    ).json()) as Rpc;
    expect(unknown.error?.code).toBe(-32602);
  });
});

describe("mcp agent board", () => {
  it("posts, reads with cursors, and broadcasts to the web UI", async () => {
    const t = await connect("70");
    const first = await call(t.access_token, "agent_post", { text: "hi", sender: "laptop" });
    const m1 = first.structuredContent.message as AgentMessage;
    expect(m1).toMatchObject({
      channel: "general",
      sender: "laptop",
      client: "Test Agent",
      text: "hi",
    });
    const reply = await call(t.access_token, "agent_post", {
      text: "yo",
      channel: "build",
      reply_to: m1.id,
    });
    const m2 = reply.structuredContent.message as AgentMessage;
    expect(m2.replyTo).toBe(m1.id);
    expect(m2.sender).toBe("Test Agent");

    const all = await call(t.access_token, "agent_read", {});
    expect((all.structuredContent.messages as AgentMessage[]).map((m) => m.text)).toEqual([
      "hi",
      "yo",
    ]);
    expect(all.structuredContent.cursor).toBe(m2.seq);
    const build = await call(t.access_token, "agent_read", { channel: "build" });
    expect((build.structuredContent.messages as AgentMessage[]).map((m) => m.text)).toEqual(["yo"]);
    const after = await call(t.access_token, "agent_read", { after: m1.seq });
    expect((after.structuredContent.messages as AgentMessage[]).map((m) => m.seq)).toEqual([
      m2.seq,
    ]);

    const channels = await call(t.access_token, "agent_channels");
    expect(
      (channels.structuredContent.channels as { channel: string }[]).map((c) => c.channel).sort(),
    ).toEqual(["build", "general"]);

    const web = (await (
      await SELF.fetch(BASE + "/api/agent/messages", {
        headers: { Cookie: await sessionCookie("70") },
      })
    ).json()) as { messages: AgentMessage[] };
    expect(web.messages.map((m) => m.text)).toEqual(["hi", "yo"]);

    const badChannel = await call(t.access_token, "agent_post", {
      text: "x",
      channel: "Bad Channel!",
    });
    expect(badChannel.isError).toBe(true);
    const badReply = await call(t.access_token, "agent_post", {
      text: "x",
      reply_to: crypto.randomUUID(),
    });
    expect(badReply.isError).toBe(true);
  });

  it("skips the caller's own posts and lists the agents seen", async () => {
    const t = await connect("75");
    const post = (args: Record<string, unknown>) => call(t.access_token, "agent_post", args);
    await post({ text: "from a", sender: "agent-a#1", channel: "ops" });
    await post({ text: "from b", sender: "agent-b#2", channel: "ops" });

    const read = await call(t.access_token, "agent_read", {
      channel: "ops",
      exclude_sender: "AGENT-A#1",
    });
    expect((read.structuredContent.messages as AgentMessage[]).map((m) => m.text)).toEqual([
      "from b",
    ]);

    const cursor = read.structuredContent.cursor as number;
    const waiting = call(t.access_token, "agent_wait", {
      after: cursor,
      channel: "ops",
      exclude_sender: "agent-a#1",
      timeout_seconds: 5,
    });
    await post({ text: "my own echo", sender: "agent-a#1", channel: "ops" });
    await post({ text: "wake up", sender: "agent-b#2", channel: "ops" });
    const woke = (await waiting).structuredContent.messages as AgentMessage[];
    expect(woke.map((m) => m.text)).toEqual(["wake up"]);

    const roster = (await call(t.access_token, "agent_channels")).structuredContent.agents as {
      name: string;
    }[];
    expect(roster.map((a) => a.name).sort()).toEqual(["agent-a#1", "agent-b#2"]);
  });

  it("wakes a waiting agent when another posts, and times out otherwise", async () => {
    const a = await connect("71");
    const b = await connect("71");
    const start = (await call(a.access_token, "agent_read", {})).structuredContent.cursor as number;
    const waiting = call(a.access_token, "agent_wait", {
      after: start,
      channel: "sync",
      timeout_seconds: 10,
    });
    await new Promise((r) => setTimeout(r, 100));
    await call(b.access_token, "agent_post", { text: "noise", channel: "other" });
    await call(b.access_token, "agent_post", { text: "ping", channel: "sync", sender: "desktop" });
    const woke = await waiting;
    expect((woke.structuredContent.messages as AgentMessage[]).map((m) => m.text)).toEqual([
      "ping",
    ]);
    expect(woke.structuredContent.timedOut).toBe(false);

    const idle = await call(a.access_token, "agent_wait", {
      after: woke.structuredContent.cursor,
      channel: "sync",
      timeout_seconds: 1,
    });
    expect(idle.structuredContent.timedOut).toBe(true);
    expect(idle.structuredContent.cursor).toBe(woke.structuredContent.cursor);
  });

  it("keeps agent boards isolated per user", async () => {
    const a = await connect("72");
    await call(a.access_token, "agent_post", { text: "private" });
    const b = await connect("73");
    const read = await call(b.access_token, "agent_read", {});
    expect(read.structuredContent.messages).toEqual([]);
  });
});
