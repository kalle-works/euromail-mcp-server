/**
 * The hosted server: MCP over HTTP for apps that a person signed in to.
 *
 * It keeps nothing. Every request carries the app's access token, the API says
 * what the token may do, and the tools call the API with the same token. Mail
 * passes through and is never logged.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { EuromailClient } from "./client.js";
import { ALL_SCOPES, instructionsFor, registerTools, type Offer } from "./tools.js";
import { version } from "./version.js";

const TOKEN_PREFIX = "em_oat_";
const DOCS = "https://euromail.dev/docs/guides/mcp-server/";
const CHECK_TIMEOUT_MS = 10_000;
/** As much as the API takes. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
/**
 * What the bodies of all requests under way may add up to. A body takes several
 * times its size in memory once it is read, and stays until the answer is sent.
 * Counted as it arrives, so that announcing a large one takes nothing.
 */
const MAX_BODY_BYTES_TOGETHER = 6 * MAX_BODY_BYTES;
/** One account's share of that, so that nobody takes it all from the others. */
const MAX_BODY_BYTES_EACH = 2 * MAX_BODY_BYTES;
/** Counted for each piece a body arrives in, since a piece of one byte takes this much too. */
const PIECE_BYTES = 512;
/** How long a body may take to arrive. */
const BODY_TIMEOUT_MS = 10_000;

export interface HostedConfig {
  /** The address people give their app, which the tokens are made for. */
  resource: URL;
  /** The API as this server reaches it. */
  apiUrl: string;
  /** The API as the world knows it, which is who gives the tokens. */
  issuer: string;
}

/** Reads the settings. A missing one is refused: a guess would send apps to the wrong place to sign in. */
export function hostedConfig(env: NodeJS.ProcessEnv = process.env): HostedConfig {
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set.`);
    return value.replace(/\/+$/, "");
  };
  const issuer = need("EUROMAIL_ISSUER_URL");
  return { resource: new URL(need("MCP_URL")), issuer, apiUrl: (env.EUROMAIL_API_URL || issuer).replace(/\/+$/, "") };
}

type Checked = { status: "ok"; scopes: string[]; account: string } | { status: "refused" } | { status: "unavailable" };

/** Asks the API what a token may do. Asked for every request, so a revoked connection ends at once. */
async function check(config: HostedConfig, token: string, forwardedFor?: string): Promise<Checked> {
  // Anything else, an API key above all, is not sent on.
  if (!token.startsWith(TOKEN_PREFIX)) return { status: "refused" };
  try {
    const res = await fetch(`${config.apiUrl}/oauth/connection`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "User-Agent": "euromail-mcp-server",
        ...(forwardedFor && { "X-Forwarded-For": forwardedFor }),
      },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (res.status === 401) return { status: "refused" };
    if (!res.ok) throw new Error(`the API answered ${res.status}`);
    const { resource, scopes, account } = (await res.json()) as { resource: string; scopes: string[]; account: string };
    // A token for another server must not work here.
    return new URL(resource).href === config.resource.href ? { status: "ok", scopes, account } : { status: "refused" };
  } catch (err) {
    console.error(`Could not check a token: ${err instanceof Error ? err.message : String(err)}`);
    return { status: "unavailable" };
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

function bearer(req: IncomingMessage): string {
  return /^bearer +(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
}

type Body =
  | { status: "read"; text: string }
  | { status: "too_large" }
  | { status: "no_room" }
  | { status: "too_slow" };

/** Reads the body, asking `take` for room for each piece of it. */
async function readBody(req: IncomingMessage, take: (bytes: number) => boolean): Promise<Body> {
  const chunks: Buffer[] = [];
  let size = 0;
  let timer: NodeJS.Timeout | undefined;
  const tooSlow = new Promise<"too_slow">((resolve) => {
    timer = setTimeout(() => resolve("too_slow"), BODY_TIMEOUT_MS);
  });
  // Not `for await`, which would close the connection before we can answer.
  const pieces = req.iterator({ destroyOnReturn: false }) as AsyncIterator<Buffer>;
  try {
    for (;;) {
      const next = pieces.next();
      // It fails when the connection closes after we stopped waiting for it.
      next.catch(() => {});
      const piece = await Promise.race([next, tooSlow]);
      if (piece === "too_slow") return { status: "too_slow" };
      if (piece.done) return { status: "read", text: Buffer.concat(chunks).toString("utf8") };
      size += piece.value.length;
      if (size > MAX_BODY_BYTES) return { status: "too_large" };
      if (!take(piece.value.length + PIECE_BYTES)) return { status: "no_room" };
      chunks.push(piece.value);
    }
  } finally {
    clearTimeout(timer);
  }
}

/** An error of JSON-RPC, for a request whose id we do not know. */
function sendRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  // The rest of the body is not read, so the connection cannot be used again.
  send(res, status, { jsonrpc: "2.0", id: null, error: { code, message } }, { Connection: "close" });
}

export function hostedServer(config: HostedConfig): Server {
  // RFC 9728 puts the document under the resource's path. Some apps ask at the root.
  const wellKnown = "/.well-known/oauth-protected-resource";
  const metadataPath = `${wellKnown}${config.resource.pathname}`;
  const metadataUrl = new URL(metadataPath, config.resource).href;
  const metadata = {
    resource: config.resource.href,
    authorization_servers: [config.issuer],
    scopes_supported: ALL_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "EuroMail.dev",
    resource_documentation: DOCS,
  };

  const mcp = toNodeHandler(
    createMcpHandler(
      ({ authInfo, requestInfo }) => {
        if (!authInfo) throw new Error("A request came through without a token.");
        const offer: Offer = {
          hosted: true,
          readOnly: !authInfo.scopes.includes("mailbox:write"),
          supportOnly: authInfo.scopes.includes("platform:support-send"),
        };
        const server = new McpServer(
          { name: "euromail", title: "EuroMail.dev", version },
          { instructions: instructionsFor(offer) }
        );
        const client = new EuromailClient({ EUROMAIL_API_URL: config.apiUrl }, authInfo.token, {
          forwardedFor: requestInfo?.headers.get("x-forwarded-for") ?? undefined,
        });
        registerTools(server, client, offer);
        return server;
      },
      { onerror: (err) => console.error(`MCP request failed: ${err.name}`) }
    )
  );

  let bytesUnderWay = 0;
  const bytesByAccount = new Map<string, number>();

  /** Reads the body here, because the SDK would take a batch of any length and start a call for each entry. */
  async function serve(req: IncomingMessage & { auth?: AuthInfo }, res: ServerResponse, account: string): Promise<void> {
    if (req.method !== "POST") return mcp(req, res);
    const tooLarge = `The request is over ${MAX_BODY_BYTES / 1024 / 1024} MB.`;
    if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES) return sendRpcError(res, 413, -32600, tooLarge);
    let taken = 0;
    const take = (bytes: number): boolean => {
      const own = (bytesByAccount.get(account) ?? 0) + bytes;
      if (own > MAX_BODY_BYTES_EACH || bytesUnderWay + bytes > MAX_BODY_BYTES_TOGETHER) return false;
      taken += bytes;
      bytesUnderWay += bytes;
      bytesByAccount.set(account, own);
      return true;
    };
    try {
      const read = await readBody(req, take);
      if (read.status === "too_large") return sendRpcError(res, 413, -32600, tooLarge);
      if (read.status === "too_slow") return sendRpcError(res, 408, -32600, "The request took too long to arrive.");
      if (read.status === "no_room") {
        return send(res, 503, { error: "temporarily_unavailable" }, { "Retry-After": "2", Connection: "close" });
      }
      let body: unknown;
      try {
        body = JSON.parse(read.text);
      } catch {
        return sendRpcError(res, 400, -32700, "The body is not valid JSON.");
      }
      if (Array.isArray(body)) return sendRpcError(res, 400, -32600, "Send one message at a time, not a batch.");
      await mcp(req, res, body);
    } finally {
      bytesUnderWay -= taken;
      const left = (bytesByAccount.get(account) ?? 0) - taken;
      if (left > 0) bytesByAccount.set(account, left);
      else bytesByAccount.delete(account);
    }
  }

  async function handle(req: IncomingMessage & { auth?: AuthInfo }, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0];
    // Browser apps such as the MCP inspector. Nothing here reads a cookie.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST, DELETE",
        "Access-Control-Allow-Headers":
          req.headers["access-control-request-headers"] ?? "Authorization, Content-Type, Accept, MCP-Protocol-Version",
        "Access-Control-Max-Age": "86400",
      });
      res.end();
      return;
    }
    if (path === "/health") return send(res, 200, { status: "ok", version });
    if (path === metadataPath || path === wellKnown) {
      return send(res, 200, metadata, { "Cache-Control": "public, max-age=3600" });
    }
    if (path.replace(/\/$/, "") !== config.resource.pathname) {
      return send(res, 404, { error: "not_found", mcp: config.resource.href, documentation: DOCS });
    }

    const token = bearer(req);
    const forwardedFor = req.headers["x-forwarded-for"]?.toString();
    const checked = await check(config, token, forwardedFor);
    if (checked.status === "unavailable") {
      return send(res, 503, { error: "temporarily_unavailable" }, { "Retry-After": "5" });
    }
    if (checked.status === "refused") {
      const error = req.headers.authorization ? 'error="invalid_token", ' : "";
      return send(res, 401, { error: "invalid_token", error_description: "Sign in to EuroMail to connect." }, {
        "WWW-Authenticate": `Bearer ${error}resource_metadata="${metadataUrl}", scope="${ALL_SCOPES.join(" ")}"`,
      });
    }
    req.auth = { token, clientId: "", scopes: checked.scopes, resource: config.resource };
    await serve(req, res, checked.account);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      console.error(`Request failed: ${err instanceof Error ? err.name : "unknown error"}`);
      if (!res.headersSent) send(res, 500, { error: "server_error" });
      else res.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  return server;
}
