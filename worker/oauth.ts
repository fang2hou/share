import {
  appOrigin,
  bytesToB64url,
  escapeHtml,
  originAllowed,
  readSession,
  requestLang,
  signToken,
  verifyToken,
} from "./auth.ts";
import { interpolate, messages } from "../shared/i18n.ts";
import { ID_PATTERN } from "../shared/protocol.ts";

export const OAUTH_SCOPE = "share";
const ACCESS_TTL_SEC = 60 * 60;
const CONSENT_TTL_SEC = 10 * 60;
const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME = 80;
const MAX_CIMD_BYTES = 16 * 1024;
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const BLOCKED_SCHEMES = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "file:",
  "blob:",
  "about:",
  "ws:",
  "wss:",
  "ftp:",
]);

type Client = { id: string; name: string; uri: string; redirectUris: string[] };

export type AccessGrant = { sub: string; grantId: string; clientName: string };

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers":
    "authorization, content-type, mcp-protocol-version, mcp-method, mcp-name",
  "access-control-expose-headers": "www-authenticate",
  "access-control-max-age": "86400",
};

export function corsPreflight(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { ...CORS_HEADERS, "cache-control": "no-store", ...extra },
  });
}

function oauthError(error: string, status = 400, description?: string): Response {
  return json(description ? { error, error_description: description } : { error }, status);
}

export function mcpResource(env: Env, url: URL): string {
  return appOrigin(env, url) + "/mcp";
}

function resourceMetadataUrl(env: Env, url: URL): string {
  return appOrigin(env, url) + "/.well-known/oauth-protected-resource/mcp";
}

export function protectedResourceMetadata(env: Env, url: URL): Response {
  return json(
    {
      resource: mcpResource(env, url),
      authorization_servers: [appOrigin(env, url)],
      scopes_supported: [OAUTH_SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "share.",
    },
    200,
    { "cache-control": "public, max-age=3600" },
  );
}

export function authorizationServerMetadata(env: Env, url: URL): Response {
  const origin = appOrigin(env, url);
  return json(
    {
      issuer: origin,
      authorization_endpoint: origin + "/oauth/authorize",
      token_endpoint: origin + "/oauth/token",
      registration_endpoint: origin + "/oauth/register",
      scopes_supported: [OAUTH_SCOPE],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    },
    200,
    { "cache-control": "public, max-age=3600" },
  );
}

/** 401 challenge pointing clients at the protected-resource metadata (RFC 9728 §5.1) */
export function unauthorized(env: Env, url: URL, invalidToken: boolean): Response {
  const params = [
    ...(invalidToken ? ['error="invalid_token"'] : []),
    `resource_metadata="${resourceMetadataUrl(env, url)}"`,
    `scope="${OAUTH_SCOPE}"`,
  ];
  return json({ error: invalidToken ? "invalid_token" : "unauthorized" }, 401, {
    "www-authenticate": "Bearer " + params.join(", "),
  });
}

function isLoopback(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}

/** https anywhere, http on loopback only (RFC 8252 §7.3), private-use schemes for native apps */
function validRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return url.hostname !== "";
  if (url.protocol === "http:") return isLoopback(url);
  return !BLOCKED_SCHEMES.has(url.protocol) && /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
}

/** exact match, except loopback redirects may use any port (RFC 8252 §7.3) */
function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    return (
      a.protocol === "http:" &&
      isLoopback(a) &&
      a.protocol === b.protocol &&
      a.hostname === b.hostname &&
      a.pathname === b.pathname &&
      a.search === b.search
    );
  } catch {
    return false;
  }
}

function cleanName(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  // control and bidi-override characters could disguise the name on the consent page
  const name = value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  return name ? name.slice(0, MAX_CLIENT_NAME) : fallback;
}

function displayTarget(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    return url.host
      ? url.protocol === "https:"
        ? url.host
        : url.protocol + "//" + url.host
      : url.protocol;
  } catch {
    return redirectUri;
  }
}

/** stateless DCR: the client_id is a signed copy of the registration itself (RFC 7591) */
export async function registerClient(request: Request, env: Env): Promise<Response> {
  if (Number(request.headers.get("content-length") ?? "0") > 16 * 1024)
    return oauthError("invalid_client_metadata", 413);
  let body: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return oauthError("invalid_client_metadata");
    body = parsed as Record<string, unknown>;
  } catch {
    return oauthError("invalid_client_metadata");
  }
  const redirectUris = body.redirect_uris;
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    redirectUris.length > MAX_REDIRECT_URIS ||
    !redirectUris.every(validRedirectUri)
  )
    return oauthError("invalid_redirect_uri");
  const authMethod = body.token_endpoint_auth_method ?? "none";
  if (authMethod !== "none")
    return oauthError("invalid_client_metadata", 400, "only public clients are supported");
  const uris = redirectUris as string[];
  const name = cleanName(body.client_name, displayTarget(uris[0]!));
  const issuedAt = Math.floor(Date.now() / 1000);
  const clientId = "dcr_" + (await signToken(env.SESSION_SECRET, "client", { n: name, r: uris }));
  return json(
    {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: OAUTH_SCOPE,
    },
    201,
  );
}

/** Client ID Metadata Document: the client_id is an https URL serving the client's metadata */
async function fetchClientMetadata(clientId: string): Promise<Client | null> {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.pathname === "/" || url.hash || url.username) return null;
  try {
    const res = await fetch(url, {
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
      cf: { cacheTtl: 300, cacheEverything: true },
    });
    if (res.status !== 200) return null;
    const text = await res.text();
    if (text.length > MAX_CIMD_BYTES) return null;
    const doc = JSON.parse(text) as Record<string, unknown>;
    if (doc.client_id !== clientId) return null;
    if ((doc.token_endpoint_auth_method ?? "none") !== "none") return null;
    const uris = doc.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      uris.length > MAX_REDIRECT_URIS ||
      !uris.every(validRedirectUri)
    )
      return null;
    return {
      id: clientId,
      name: cleanName(doc.client_name, url.host),
      uri: url.host,
      redirectUris: uris as string[],
    };
  } catch {
    return null;
  }
}

async function resolveClient(env: Env, clientId: string): Promise<Client | null> {
  if (clientId.startsWith("dcr_")) {
    const payload = await verifyToken(env.SESSION_SECRET, "client", clientId.slice(4));
    if (!payload || typeof payload.n !== "string" || !Array.isArray(payload.r)) return null;
    const uris = payload.r.filter((u): u is string => typeof u === "string");
    return { id: clientId, name: payload.n, uri: displayTarget(uris[0] ?? ""), redirectUris: uris };
  }
  if (clientId.startsWith("https://")) return fetchClientMetadata(clientId);
  return null;
}

/** RFC 8707: the only protected resource here is the MCP endpoint; the bare origin is accepted as an alias */
function resourceAllowed(env: Env, url: URL, resource: string | null): boolean {
  if (resource === null) return true;
  const canonical = mcpResource(env, url);
  return (
    resource === canonical ||
    resource === appOrigin(env, url) ||
    resource === appOrigin(env, url) + "/"
  );
}

function redirectWith(redirectUri: string, params: Record<string, string | undefined>): Response {
  const target = new URL(redirectUri);
  for (const [key, value] of Object.entries(params))
    if (value !== undefined) target.searchParams.set(key, value);
  return new Response(null, {
    status: 302,
    headers: { location: target.toString(), "cache-control": "no-store" },
  });
}

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex",
  // "no-referrer" would make browsers send `Origin: null` on the consent POST, failing originAllowed
  "referrer-policy": "same-origin",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
};

const PAGE_STYLE = `
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;background:#faf7f2;color:#1c1917;font:15px/1.6 "IBM Plex Sans",system-ui,-apple-system,"Hiragino Sans","PingFang SC","Microsoft YaHei","Malgun Gothic",sans-serif}
main{width:100%;max-width:440px;background:#fff;border:1px solid rgb(231 229 228/.8);border-radius:20px;padding:28px 24px}
.brand{font-weight:700;letter-spacing:-.02em;font-size:18px;margin:0 0 20px}
.brand span{color:#f97316}
h1{font-size:19px;line-height:1.4;margin:0 0 12px}
p{margin:0 0 12px;color:#44403c}
ul{margin:0 0 16px;padding-left:20px;color:#44403c}
li{margin:2px 0}
.note{font-size:13px;color:#78716c;background:#f5f5f4;border-radius:12px;padding:10px 12px}
.target{font-family:"IBM Plex Mono",ui-monospace,monospace;font-size:13px;word-break:break-all;color:#1c1917}
.who{font-size:13px;color:#78716c;margin-top:16px}
.actions{display:flex;gap:8px;margin-top:20px}
button{flex:1;height:42px;border-radius:12px;font:inherit;font-weight:600;cursor:pointer;border:1px solid #d6d3d1;background:#fff;color:#44403c}
button[value=allow]{background:#44403c;border-color:#44403c;color:#fff}
button:hover{filter:brightness(.96)}
`;

function page(lang: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>share.</title><style>${PAGE_STYLE}</style></head><body><main><p class="brand">share<span>.</span></p>${body}</main></body></html>`,
    { status, headers: PAGE_HEADERS },
  );
}

function invalidRequestPage(request: Request, reason: string): Response {
  console.warn(JSON.stringify({ event: "oauth_authorize_rejected", reason }));
  const lang = requestLang(request);
  return page(lang, `<p>${escapeHtml(messages[lang].consentInvalid)}</p>`, 400);
}

type ConsentRequest = {
  sub: string;
  cid: string;
  cn: string;
  cu: string;
  ru: string;
  cc: string;
  st?: string;
  res: string;
  exp: number;
};

/** GET /oauth/authorize: validate, ensure a GitHub-backed session, then ask for consent */
export async function authorize(request: Request, env: Env, url: URL): Promise<Response> {
  const q = url.searchParams;
  const client = await resolveClient(env, q.get("client_id") ?? "");
  if (!client) return invalidRequestPage(request, "unknown_client");
  let redirectUri = q.get("redirect_uri");
  if (redirectUri === null && client.redirectUris.length === 1)
    redirectUri = client.redirectUris[0]!;
  if (!redirectUri || !client.redirectUris.some((r) => redirectMatches(r, redirectUri)))
    return invalidRequestPage(request, "redirect_uri");

  const state = q.get("state") ?? undefined;
  const iss = appOrigin(env, url);
  const fail = (error: string): Response => redirectWith(redirectUri, { error, state, iss });
  if (q.get("response_type") !== "code") return fail("unsupported_response_type");
  const challenge = q.get("code_challenge") ?? "";
  if (q.get("code_challenge_method") !== "S256" || !CODE_CHALLENGE_PATTERN.test(challenge))
    return fail("invalid_request");
  if (!resourceAllowed(env, url, q.get("resource"))) return fail("invalid_target");
  if (state !== undefined && state.length > 1024) return fail("invalid_request");

  const session = await readSession(request, env);
  if (!session)
    return new Response(null, {
      status: 302,
      headers: {
        location: "/auth/login?next=" + encodeURIComponent(url.pathname + url.search),
        "cache-control": "no-store",
      },
    });

  const consent: ConsentRequest = {
    sub: session.sub,
    cid: client.id,
    cn: client.name,
    cu: client.uri,
    ru: redirectUri,
    cc: challenge,
    st: state,
    res: mcpResource(env, url),
    exp: Math.floor(Date.now() / 1000) + CONSENT_TTL_SEC,
  };
  const token = await signToken(env.SESSION_SECRET, "consent", consent);
  const lang = requestLang(request);
  const m = messages[lang];
  const strong = (s: string): string => `<strong>${escapeHtml(s)}</strong>`;
  const body = `
<h1>${interpolate(escapeHtml(m.consentTitle), { client: strong(client.name) })}</h1>
<p>${escapeHtml(m.consentIntro)}</p>
<ul><li>${escapeHtml(m.consentItems)}</li><li>${escapeHtml(m.consentShareLinks)}</li><li>${escapeHtml(m.consentAgentBoard)}</li></ul>
<p>${interpolate(escapeHtml(m.consentRedirect), { target: `<span class="target">${escapeHtml(displayTarget(redirectUri))}</span>` })}</p>
<p class="note">${escapeHtml(m.consentUnverified)}</p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="request" value="${escapeHtml(token)}">
<div class="actions"><button type="submit" name="decision" value="deny">${escapeHtml(m.consentDeny)}</button><button type="submit" name="decision" value="allow">${escapeHtml(m.consentAllow)}</button></div>
</form>
<p class="who">${interpolate(escapeHtml(m.consentSignedIn), { login: strong(session.login) })}</p>`;
  return page(lang, body);
}

/** POST /oauth/authorize: the consent form; the signed request binds every parameter to this session */
export async function authorizeDecision(request: Request, env: Env, url: URL): Promise<Response> {
  if (!originAllowed(request, env)) return invalidRequestPage(request, "origin");
  const session = await readSession(request, env);
  if (!session) return invalidRequestPage(request, "no_session");
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return invalidRequestPage(request, "form");
  }
  const raw = form.get("request");
  const decision = form.get("decision");
  if (typeof raw !== "string") return invalidRequestPage(request, "form");
  const consent = (await verifyToken(
    env.SESSION_SECRET,
    "consent",
    raw,
  )) as Partial<ConsentRequest> | null;
  if (
    !consent ||
    consent.sub !== session.sub ||
    typeof consent.cid !== "string" ||
    typeof consent.cn !== "string" ||
    typeof consent.cu !== "string" ||
    typeof consent.ru !== "string" ||
    typeof consent.cc !== "string" ||
    typeof consent.res !== "string"
  )
    return invalidRequestPage(request, "consent_token");
  const iss = appOrigin(env, url);
  if (decision !== "allow")
    return redirectWith(consent.ru, { error: "access_denied", state: consent.st, iss });
  const stub = env.SPACE.getByName("gh:" + session.sub);
  const { grantId, code } = await stub.oauthCreateGrant({
    clientId: consent.cid,
    clientName: consent.cn,
    clientUri: consent.cu,
    redirectUri: consent.ru,
    codeChallenge: consent.cc,
    resource: consent.res,
  });
  return redirectWith(consent.ru, {
    code: `${session.sub}.${grantId}.${code}`,
    state: consent.st,
    iss,
  });
}

/** opaque `<sub>.<grantId>.<secret>`: the prefix routes to the owner's Durable Object */
function parseGrantSecret(
  value: string | null,
): { sub: string; grantId: string; secret: string } | null {
  const match = /^(\d{1,20})\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(value ?? "");
  if (!match || !ID_PATTERN.test(match[2]!)) return null;
  return { sub: match[1]!, grantId: match[2]!, secret: match[3]! };
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return bytesToB64url(new Uint8Array(digest));
}

async function issueTokens(
  env: Env,
  sub: string,
  grantId: string,
  clientId: string,
  resource: string,
  refresh: string,
): Promise<Response> {
  const accessToken = await signToken(env.SESSION_SECRET, "access", {
    sub,
    gid: grantId,
    cid: clientId,
    aud: resource,
    exp: Math.floor(Date.now() / 1000) + ACCESS_TTL_SEC,
  });
  return json({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_SEC,
    refresh_token: `${sub}.${grantId}.${refresh}`,
    scope: OAUTH_SCOPE,
  });
}

/** POST /oauth/token: public clients only; PKCE on every code, rotation on every refresh */
export async function token(request: Request, env: Env, url: URL): Promise<Response> {
  if (Number(request.headers.get("content-length") ?? "0") > 16 * 1024)
    return oauthError("invalid_request", 413);
  let form: URLSearchParams;
  try {
    const type = request.headers.get("content-type") ?? "";
    if (!type.startsWith("application/x-www-form-urlencoded")) return oauthError("invalid_request");
    form = new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer()));
  } catch {
    return oauthError("invalid_request");
  }
  const clientId = form.get("client_id") ?? "";
  if (!clientId) return oauthError("invalid_client", 401);
  const resource = form.get("resource");
  if (!resourceAllowed(env, url, resource)) return oauthError("invalid_target");

  const grantType = form.get("grant_type");
  if (grantType === "authorization_code") {
    const code = parseGrantSecret(form.get("code"));
    const verifier = form.get("code_verifier") ?? "";
    const redirectUri = form.get("redirect_uri") ?? "";
    if (!code || !CODE_VERIFIER_PATTERN.test(verifier)) return oauthError("invalid_grant");
    const stub = env.SPACE.getByName("gh:" + code.sub);
    const result = await stub.oauthExchangeCode({
      grantId: code.grantId,
      code: code.secret,
      clientId,
      redirectUri,
      codeChallenge: await s256(verifier),
      resource: resource === null ? null : mcpResource(env, url),
    });
    if (!result) return oauthError("invalid_grant");
    return issueTokens(env, code.sub, code.grantId, clientId, result.resource, result.refresh);
  }
  if (grantType === "refresh_token") {
    const refresh = parseGrantSecret(form.get("refresh_token"));
    if (!refresh) return oauthError("invalid_grant");
    const stub = env.SPACE.getByName("gh:" + refresh.sub);
    const result = await stub.oauthRefresh({
      grantId: refresh.grantId,
      refresh: refresh.secret,
      clientId,
    });
    if (!result) return oauthError("invalid_grant");
    return issueTokens(
      env,
      refresh.sub,
      refresh.grantId,
      clientId,
      result.resource,
      result.refresh,
    );
  }
  return oauthError("unsupported_grant_type");
}

/** bearer validation: signature, expiry, audience (RFC 8707), and a live grant */
export async function verifyAccess(
  request: Request,
  env: Env,
  url: URL,
): Promise<AccessGrant | "missing" | "invalid"> {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return "missing";
  const payload = await verifyToken(env.SESSION_SECRET, "access", match[1]!);
  if (
    !payload ||
    typeof payload.sub !== "string" ||
    typeof payload.gid !== "string" ||
    typeof payload.exp !== "number" ||
    payload.aud !== mcpResource(env, url)
  )
    return "invalid";
  const live = await env.SPACE.getByName("gh:" + payload.sub).oauthTouch(payload.gid);
  if (!live) return "invalid";
  return { sub: payload.sub, grantId: payload.gid, clientName: live.clientName };
}
