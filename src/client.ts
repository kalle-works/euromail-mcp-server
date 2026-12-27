/**
 * HTTP client for the EuroMail REST API.
 */

const DEFAULT_BASE_URL = "https://api.euromail.dev";
const REQUEST_TIMEOUT_MS = 30_000;

/** Failures that pass by themselves: throttling, a deploy, a proxy without a backend. */
const TRANSIENT_STATUS = new Set([429, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
// MCP clients give up on a call after a minute by default. A last attempt that
// starts within this time still ends before that.
const RETRY_WINDOW_MS = 20_000;

/** The request may have reached the API, but its outcome is unknown. */
export class OutcomeUnknownError extends Error {}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type QueryValue = string | number | boolean | undefined;

/** One API call, described without any transport detail. Paths exclude the `/v1` prefix. */
export interface ApiRequest {
  method: HttpMethod;
  path: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
  /** `text` returns the raw body (CSV export) instead of parsing JSON. */
  response?: "json" | "text";
  /** The API answers 408 when a mailbox has no message to give; that is an empty result, not a failure. */
  emptyOn408?: boolean;
  /** A GET that changes something, so a failed one is not sent again. */
  once?: boolean;
  /** For the calls that get a key. Every other call needs one. */
  withoutKey?: boolean;
}

export class EuromailClient {
  private readonly baseUrl: string;
  private apiKey: string;

  /**
   * `savedKey` is the key of an earlier connection, for when the environment has none.
   * `caller` is for the hosted server, which calls the API for someone else from inside its network.
   */
  constructor(env: NodeJS.ProcessEnv = process.env, savedKey = "", private readonly caller?: { forwardedFor?: string }) {
    this.apiKey = env.EUROMAIL_API_KEY || savedKey;
    this.baseUrl = (env.EUROMAIL_API_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");

    const url = new URL(this.baseUrl);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !local && !caller) {
      throw new Error(
        `EUROMAIL_API_URL must use https (got ${url.protocol}//${url.host}); the API key travels with every request.`
      );
    }
  }

  get connected(): boolean {
    return this.apiKey !== "";
  }

  useKey(key: string): void {
    this.apiKey = key;
  }

  /** Runs a request. Reads that fail for a passing reason are tried again; nothing else is. */
  async send(req: ApiRequest): Promise<unknown> {
    if (!this.connected && !req.withoutKey) {
      throw new Error("Not connected to a EuroMail account yet. Call connect_account first.");
    }
    const repeatable = req.method === "GET" && !req.once;
    const started = Date.now();
    for (let attempt = 1; ; attempt++) {
      const outcome = await this.attempt(req);
      if (!("error" in outcome)) return outcome.value;

      const wait = Math.max(outcome.retryAfterMs ?? 0, 500 * 2 ** (attempt - 1));
      const giveUp =
        !outcome.transient || attempt === MAX_ATTEMPTS || Date.now() - started + wait > RETRY_WINDOW_MS;
      if (repeatable && !giveUp) {
        await sleep(wait);
        continue;
      }
      throw outcome.unknown && !repeatable ? new OutcomeUnknownError(outcome.error.message) : outcome.error;
    }
  }

  private async failed(req: ApiRequest, res: Response): Promise<Outcome> {
    const outcome = await failure(req, res);
    // Everyone shares the hosted server, and calls sent again count against the
    // API's limit for all. There the app decides when to try again.
    return "transient" in outcome && res.status === 429 && this.caller ? { ...outcome, transient: false } : outcome;
  }

  private async attempt(req: ApiRequest): Promise<Outcome> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(req.query ?? {})) {
      if (value !== undefined) params.set(key, String(value));
    }
    const qs = params.toString();
    const url = `${this.baseUrl}/v1${req.path}${qs ? `?${qs}` : ""}`;

    const headers: Record<string, string> = {
      Accept: req.response === "text" ? "text/csv, application/json" : "application/json",
      "User-Agent": "euromail-mcp-server",
    };
    if (!req.withoutKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (this.caller?.forwardedFor) headers["X-Forwarded-For"] = this.caller.forwardedFor;
    if (req.body !== undefined) headers["Content-Type"] = "application/json";

    try {
      const res = await fetch(url, {
        method: req.method,
        headers,
        body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) return await this.failed(req, res);
      if (res.status === 204) return { value: { success: true } };
      return { value: req.response === "text" ? await res.text() : await res.json() };
    } catch (err) {
      if (err instanceof DOMException && err.name === "TimeoutError") {
        const error = new Error(
          `Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s: ${req.method} /v1${req.path}`
        );
        return { error, transient: true, unknown: true };
      }
      const code = (err as { cause?: { code?: string } } | undefined)?.cause?.code;
      const reason = code ?? (err instanceof Error ? err.message : String(err));
      return {
        error: new Error(`No answer from the API (${reason}): ${req.method} /v1${req.path}`),
        transient: true,
        unknown: !NEVER_CONNECTED.has(code ?? ""),
      };
    }
  }
}

type Outcome =
  | { value: unknown }
  | {
      error: Error;
      /** Worth trying again, if the request can be repeated. */
      transient: boolean;
      /** The API may have done what was asked. */
      unknown: boolean;
      retryAfterMs?: number;
    };

/** Network errors from before a connection existed, so the API saw nothing. */
const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

async function failure(req: ApiRequest, res: Response): Promise<Outcome> {
  const text = await res.text();
  // Check the code too: a proxy in between can answer 408 for its own reasons.
  if (req.emptyOn408 && res.status === 408 && errorCode(text) === "NO_MESSAGE") return { value: { data: null } };

  const seconds = Number(res.headers?.get("retry-after") || NaN);
  const later = Number.isFinite(seconds) ? ` Try again in ${seconds} seconds.` : "";
  return {
    error: new Error(`API error ${res.status}: ${describeError(text)}${later}`),
    transient: TRANSIENT_STATUS.has(res.status),
    // A gateway can lose the answer to a request that was carried out. The
    // API's own 503 is a refusal, but a proxy's looks the same.
    unknown: res.status === 408 || res.status >= 500,
    retryAfterMs: later ? seconds * 1000 : undefined,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function errorCode(text: string): string | undefined {
  try {
    return (JSON.parse(text) as { error?: { code?: string } }).error?.code;
  } catch {
    return undefined;
  }
}

/** The API answers errors as `{"error": {"code", "message"}}`; fall back to the raw body. */
function describeError(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
    const message = parsed.error?.message;
    if (message) return parsed.error?.code ? `${message} (${parsed.error.code})` : message;
  } catch {
    // not JSON; use the body, shortened (a proxy's HTML error page is noise)
  }
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}
