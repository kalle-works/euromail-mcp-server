import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import { connect as connectSocket, type AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { hostedConfig, hostedServer, MAX_BODY_BYTES } from "./http.js";
import { offeredTools } from "./tools.js";

const RESOURCE = "https://mcp.example/mcp";
const READ = ["mailbox:read", "emails:read"];
const ALL = [...READ, "mailbox:write", "emails:send"];

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

interface Seen {
  method: string;
  path: string;
  authorization?: string;
  forwardedFor?: string;
}

describe("the hosted server", () => {
  let seen: Seen[] = [];
  let connection: { status: number; body: unknown };
  let v1Status = 200;
  /** Tokens that belong to another account than the one in `connection`. */
  let accounts: Record<string, string> = {};
  let holdMine: (() => Promise<void>) | undefined;
  const api = createServer(async (req, res) => {
    seen.push({
      method: req.method!,
      path: req.url!,
      authorization: req.headers.authorization,
      forwardedFor: req.headers["x-forwarded-for"]?.toString(),
    });
    const account = accounts[req.headers.authorization ?? ""];
    const known = account ? { status: 200, body: { resource: RESOURCE, scopes: ALL, account } } : connection;
    const answer = req.url === "/oauth/connection" ? known : { status: v1Status, body: { data: [{ address: "a@b.example" }] } };
    if (holdMine && req.url === "/v1/agent-mailboxes" && req.headers.authorization === "Bearer em_oat_mine") {
      await holdMine();
    }
    res.writeHead(answer.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
  let server: Server;
  let base: string;

  before(async () => {
    const apiUrl = await listen(api);
    server = hostedServer({ resource: new URL(RESOURCE), apiUrl, issuer: "https://api.example" });
    base = await listen(server);
  });
  after(() => {
    server.closeAllConnections();
    server.close();
    api.closeAllConnections();
    api.close();
  });
  beforeEach(() => {
    seen = [];
    v1Status = 200;
    accounts = {};
    holdMine = undefined;
    connection = { status: 200, body: { resource: RESOURCE, scopes: ALL, account: "mine" } };
  });

  const connect = async (token = "em_oat_mine") => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}`, "X-Forwarded-For": "203.0.113.7" } },
      })
    );
    return client;
  };
  const toolCall = (args: Record<string, unknown> = {}) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "list_mailboxes", arguments: args },
  });
  const post = (headers: Record<string, string>, body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("calls the API as the app, with the caller's address", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "list_mailboxes", arguments: {} });
    assert.match(JSON.stringify(result.content), /a@b\.example/);
    const call = seen.find((s) => s.path.startsWith("/v1/"));
    assert.deepEqual(call, {
      method: "GET",
      path: "/v1/agent-mailboxes",
      authorization: "Bearer em_oat_mine",
      forwardedFor: "203.0.113.7",
    });
    await client.close();
  });

  it("offers only new support mail on the restricted ChatGPT connection", async () => {
    connection.body = { resource: RESOURCE, scopes: ["mailbox:write", "platform:support-send"], account: "mine" };
    const client = await connect();
    try {
      const offered = (await client.listTools()).tools;
      assert.deepEqual(offered.map((t) => t.name).sort(), ["list_senders", "send_mailbox_message"]);
      assert.match(client.getInstructions() ?? "", /support@euromail\.dev/);
      for (const t of offered) {
        assert.deepEqual(t._meta?.securitySchemes, [{ type: "oauth2", scopes: ["mailbox:write"] }]);
      }
      const send = offered.find((t) => t.name === "send_mailbox_message")!;
      assert.equal(send.inputSchema.properties?.thread_id, undefined);
      assert.equal(send.annotations?.destructiveHint, true);
      const mailbox_id = "00000000-0000-4000-8000-000000000001";
      const message = { mailbox_id, to: "new@example.com", subject: "Hello", text_body: "Hi" };
      for (const call of [
        { name: "list_mailboxes", arguments: {} },
        { name: "send_mailbox_message", arguments: { ...message, thread_id: mailbox_id } },
      ]) {
        assert.ok(await client.callTool(call).then((r) => r.isError === true, () => true));
      }
      assert.equal(seen.some((r) => r.path.startsWith("/v1/")), false);
      await client.callTool({ name: "list_senders", arguments: {} });
      await client.callTool({ name: "send_mailbox_message", arguments: message });
      assert.deepEqual(seen.filter((r) => r.path.startsWith("/v1/")).map((r) => [r.method, r.path]), [
        ["GET", "/v1/senders"],
        ["POST", `/v1/agent-mailboxes/${mailbox_id}/messages`],
      ]);
    } finally {
      await client.close();
    }
    // A restricted request must not change the tools of the next connection.
    connection.body = { resource: RESOURCE, scopes: ALL, account: "other" };
    const ordinary = await connect();
    try {
      const tools = (await ordinary.listTools()).tools;
      assert.ok(tools.some((t) => t.name === "list_mailboxes"));
      assert.ok(tools.find((t) => t.name === "send_mailbox_message")?.inputSchema.properties?.thread_id);
    } finally {
      await ordinary.close();
    }
  });

  it("offers what the person allowed", async () => {
    let client = await connect();
    const all = (await client.listTools()).tools;
    await client.close();
    connection.body = { resource: RESOURCE, scopes: READ };
    client = await connect();
    const read = (await client.listTools()).tools;
    assert.match(client.getInstructions() ?? "", /allowed reading only/);
    const refused = await client.callTool({ name: "send_email", arguments: {} }).then(
      (r) => r.isError === true,
      () => true
    );
    assert.ok(refused);
    await client.close();

    assert.ok(all.some((t) => t.name === "send_email"));
    assert.ok(all.every((t) => !/delete|cancel|domain|connect_account|validate/.test(t.name)));
    assert.ok(read.length > 0 && read.length < all.length);
    assert.ok(read.every((t) => t.annotations?.readOnlyHint));
    assert.deepEqual(read[0]._meta?.securitySchemes, [{ type: "oauth2", scopes: READ }]);
    assert.ok(!seen.some((s) => s.method === "POST"), "nothing was sent");
  });

  it("serves apps of the 2025 specification without a session", async () => {
    const res = await post({ Authorization: "Bearer em_oat_mine", "MCP-Protocol-Version": "2025-06-18" });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /list_mailboxes/);
  });

  const mine = { Authorization: "Bearer em_oat_mine", "MCP-Protocol-Version": "2025-06-18" };
  const calls = () => seen.filter((s) => s.path.startsWith("/v1/")).length;

  it("makes one call of one request", async () => {
    assert.equal((await post(mine, Array.from({ length: 100 }, () => toolCall()))).status, 400);
    assert.equal(calls(), 0);
    v1Status = 429;
    assert.equal((await post(mine, toolCall())).status, 200);
    assert.equal(calls(), 1, "a throttled call is not sent again");
  });

  it("refuses what it cannot read", async () => {
    assert.equal((await post(mine, "{")).status, 400);
    assert.equal((await post(mine, "x".repeat(MAX_BODY_BYTES + 1))).status, 413);
    const unannounced = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 3; i++) controller.enqueue(new Uint8Array(1024 * 1024));
        controller.close();
      },
    });
    const init = { method: "POST", headers: mine, body: unannounced, duplex: "half" } as RequestInit;
    const status = await fetch(`${base}/mcp`, init).then((r) => r.status, () => 413);
    assert.equal(status, 413);
  });

  it("holds only so many large requests at once, and recovers", async () => {
    // Valid calls padded with JSON whitespace hold their body budget until the
    // API answers. Explicitly hold two in flight rather than assuming a burst
    // of requests overlaps on every machine.
    const padded = (bytes: number) => JSON.stringify(toolCall()).padEnd(bytes, " ");
    const large = padded(Math.floor(MAX_BODY_BYTES * 0.75));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const bothEntered = new Promise<void>((resolve) => { entered = resolve; });
    let active = 0;
    holdMine = () => {
      if (++active === 2) entered();
      return gate;
    };
    const held = [post(mine, large), post(mine, large)];
    try {
      await Promise.race([
        bothEntered,
        Promise.race(held).then((response) => {
          throw new Error(`Request finished before both were in flight: ${response.status}`);
        }),
      ]);
      // Two bodies use at least 3 MiB of this account's 4 MiB share. The
      // third cannot fit, but the other account still has room.
      assert.equal((await post(mine, large)).status, 503);
      accounts["Bearer em_oat_other"] = "other";
      assert.equal((await post({ ...mine, Authorization: "Bearer em_oat_other" }, toolCall())).status, 200);
    } finally {
      holdMine = undefined;
      release();
      const responses = await Promise.all(held);
      assert.ok(responses.every((response) => response.status === 200));
    }
    for (let i = 0; i < 15; i++) assert.equal((await post(mine, large)).status, 200);
  });

  /** Announces a body and sends only `sent` of it. Resolves with the answer's status. */
  const stall = (token: string, sent: string, announced = MAX_BODY_BYTES) => {
    const { hostname, port } = new URL(base);
    const headers = { "Content-Type": "application/json", "Content-Length": announced, Authorization: `Bearer ${token}` };
    const req = request({ hostname, port, path: "/mcp", method: "POST", headers });
    const status = new Promise<number>((resolve) => {
      req.on("response", (res) => resolve(res.resume().statusCode!));
      req.on("error", () => resolve(0));
    });
    req.write(sent);
    return { status, end: () => req.destroy() };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

  it("is not taken up by requests that announce much and send little", async () => {
    const stalled = Array.from({ length: 12 }, (_, i) => stall(`em_oat_mine${i}`, "{"));
    await settle();
    accounts["Bearer em_oat_other"] = "other";
    assert.equal((await post({ Authorization: "Bearer em_oat_other" }, toolCall())).status, 200);
    assert.equal((await post(mine, toolCall())).status, 200);
    const [first] = await Promise.all(stalled.map((s) => s.status));
    assert.equal(first, 408, "a body that does not arrive is given up");
  });

  it("counts what a body in tiny pieces takes, not only its size", async () => {
    const { hostname, port } = new URL(base);
    const socket = connectSocket(Number(port), hostname);
    const started = Date.now();
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    // The server may close before it has read everything, which loses its answer.
    socket.resume().on("error", () => {});
    socket.write("POST /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer em_oat_mine\r\nTransfer-Encoding: chunked\r\n\r\n");
    for (let i = 0; i < 200 && !socket.destroyed; i++) {
      const more = socket.write("1\r\nx\r\n".repeat(1000));
      if (!more) await Promise.race([closed, new Promise((resolve) => socket.once("drain", resolve))]);
    }
    await closed;
    assert.ok(Date.now() - started < 8000, "turned away for its cost, before the time a body has runs out");
    assert.equal((await post(mine, toolCall())).status, 200);
  });

  it("gives one account one share, whatever number of tokens it has", async () => {
    const nearly = "x".repeat(MAX_BODY_BYTES - 1000);
    const stalled = Array.from({ length: 8 }, (_, i) => stall(`em_oat_mine${i}`, nearly));
    const statuses = Promise.all(stalled.map((s) => s.status));
    await settle();
    accounts["Bearer em_oat_other"] = "other";
    const large = toolCall({ filler: nearly });
    assert.equal((await post({ Authorization: "Bearer em_oat_other" }, large)).status, 200);
    stalled.forEach((s) => s.end());
    assert.ok((await statuses).includes(503), "the rest of one account's requests are turned away");
    await settle();
    assert.equal((await post(mine, large)).status, 200, "the share is given back");
  });

  it("sends an app without a good token to sign in", async () => {
    const unsigned = await post({});
    assert.equal(unsigned.status, 401);
    const challenge = unsigned.headers.get("www-authenticate")!;
    assert.match(challenge, /resource_metadata="https:\/\/mcp\.example\/\.well-known\/oauth-protected-resource\/mcp"/);
    assert.match(challenge, /scope="mailbox:read emails:read mailbox:write emails:send"/);
    assert.doesNotMatch(challenge, /error=/);

    assert.equal((await post({ Authorization: "Bearer em_live_somebodys-key" })).status, 401);
    assert.equal(seen.length, 0, "an API key is not sent on");

    connection = { status: 401, body: {} };
    const ended = await post({ Authorization: "Bearer em_oat_old" });
    assert.equal(ended.status, 401);
    assert.match(ended.headers.get("www-authenticate")!, /error="invalid_token"/);

    connection = { status: 200, body: { resource: "https://other.example/mcp", scopes: ALL } };
    assert.equal((await post({ Authorization: "Bearer em_oat_other" })).status, 401, "a token for another server");
  });

  it("does not send the person to sign in again when the API is down", async () => {
    connection = { status: 503, body: {} };
    assert.equal((await post({ Authorization: "Bearer em_oat_mine" })).status, 503);
  });

  it("tells apps where to sign in", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const res = await fetch(base + path);
      assert.equal(res.headers.get("access-control-allow-origin"), "*");
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.resource, RESOURCE);
      assert.deepEqual(body.authorization_servers, ["https://api.example"]);
    }
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/other`)).status, 404);
    const preflight = await fetch(`${base}/mcp`, { method: "OPTIONS" });
    assert.equal(preflight.status, 204);
  });

  it("refuses to start without its addresses", () => {
    assert.throws(() => hostedConfig({ MCP_URL: RESOURCE }), /EUROMAIL_ISSUER_URL/);
    assert.throws(() => hostedConfig({ EUROMAIL_ISSUER_URL: "https://api.example" }), /MCP_URL/);
  });
});

/**
 * The API opens these routes to a connected app and no others:
 * crates/euromail-common/src/oauth/access.rs in euromail.dev. A tool outside
 * them would be offered and then refused.
 */
describe("the tools of the hosted server", () => {
  const MAILBOX = "/agent-mailboxes/ID";
  const read = [
    "GET /emails",
    "GET /emails/ID",
    "GET /agent-mailboxes",
    `GET ${MAILBOX}/messages`,
    `GET ${MAILBOX}/messages/ID`,
    `GET ${MAILBOX}/messages/search`,
    `GET ${MAILBOX}/messages/ID/attachments`,
    `GET ${MAILBOX}/threads`,
    `GET ${MAILBOX}/threads/ID`,
  ];
  const write = [
    `GET ${MAILBOX}/messages/next`,
    "GET /senders",
    "POST /agent-mailboxes",
    `POST ${MAILBOX}/messages`,
    `POST ${MAILBOX}/messages/ID/ack`,
    `POST ${MAILBOX}/messages/ID/nack`,
    `POST ${MAILBOX}/messages/ID/reply`,
    `POST ${MAILBOX}/messages/ID/forward`,
    `POST ${MAILBOX}/threads/ID/reply`,
    "POST /emails",
    "POST /emails/batch",
  ];
  const routes = (readOnly: boolean) =>
    offeredTools({ hosted: true, readOnly })
      .map((def) => def.request({ id: "ID", mailbox_id: "ID", message_id: "ID", thread_id: "ID" }))
      .map((req) => `${req.method} ${req.path}`)
      .sort();

  it("call only what the API opens to a connected app", () => {
    assert.deepEqual(routes(true), [...read].sort());
    assert.deepEqual(routes(false), [...read, ...write].sort());
  });
});
