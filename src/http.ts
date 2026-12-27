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
/** A batch with attachments. The API has its own, lower limits per email. */
const MAX_BODY_BYTES = 30 * 1024 * 1024;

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

type Checked = { status: "ok"; scopes: string[] } | { status: "refused" } | { status: "unavailable" };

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
    const { resource, scopes } = (await res.json()) as { resource: string; scopes: string[] };
    // A token for another server must not work here.
    return new URL(resource).href === config.resource.href ? { status: "ok", scopes } : { status: "refused" };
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
        const offer: Offer = { hosted: true, readOnly: !authInfo.scopes.includes("mailbox:write") };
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
      { maxRequestBodySize: MAX_BODY_BYTES, onerror: (err) => console.error(`MCP request failed: ${err.name}`) }
    )
  );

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
    await mcp(req, res);
  }

  return createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      console.error(`Request failed: ${err instanceof Error ? err.name : "unknown error"}`);
      if (!res.headersSent) send(res, 500, { error: "server_error" });
      else res.destroy();
    });
  });
}
