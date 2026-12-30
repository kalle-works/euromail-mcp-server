import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { z, type ZodTypeAny } from "zod";
import { OutcomeUnknownError, type ApiRequest, type EuromailClient } from "./client.js";
import { CONNECT_TOOL } from "./connect.js";
import {
  annotationsFor,
  chosenGroups,
  groupOf,
  instructionsFor,
  offeredTools,
  readOnlyMode,
  registerTools,
  runTool,
  tools,
  type ToolDef,
} from "./tools.js";

// The published OpenAPI document. `npm run check:published` fails when it
// differs from what the API serves; `-- --write` refreshes it.
type Schema = Record<string, any>;
const spec = JSON.parse(
  readFileSync(new URL("../test/fixtures/openapi.json", import.meta.url), "utf8")
) as { paths: Record<string, Record<string, any>>; components: { schemas: Record<string, Schema> } };

function resolve(schema: Schema | undefined): Schema {
  let s = schema ?? {};
  while (s.$ref) s = spec.components.schemas[s.$ref.split("/").pop()!];
  return s;
}

/** Property schemas and required names of an object schema, merging allOf/oneOf branches. */
function objectShape(schema: Schema | undefined): { props: Schema; required: string[] } | undefined {
  const s = resolve(schema);
  const branches = [...(s.allOf ?? []), ...(s.oneOf ?? []), ...(s.anyOf ?? [])];
  const merged = { props: { ...(s.properties ?? {}) } as Schema, required: [...(s.required ?? [])] };
  let found = s.properties !== undefined;
  for (const branch of branches) {
    const sub = objectShape(branch);
    if (sub) {
      found = true;
      Object.assign(merged.props, sub.props);
      merged.required.push(...sub.required);
    }
  }
  return found ? merged : undefined;
}

/** A string the pattern of an identifier accepts. */
const SAMPLES = ["x", "6f1c1b6e-0000-4000-8000-00000000000a", "1766664000000-0"];

/** A value for a zod type; `min` fills required fields only. */
function sample(type: ZodTypeAny, min: boolean): unknown {
  const def = (type as any)._zod.def;
  switch (def.type) {
    case "optional":
    case "nullable":
      return sample(def.innerType, min);
    case "string":
      return SAMPLES.find((s) => type.safeParse(s).success);
    case "number":
      return 1;
    case "boolean":
      return true;
    case "enum":
      return Object.values(def.entries)[0];
    case "union":
      return sample(def.options[0], min);
    case "array":
      return [sample(def.element, min)];
    case "record":
      return {};
    case "object":
      return sampleShape(def.shape, min);
    default:
      throw new Error(`sample(): unsupported zod type ${def.type}`);
  }
}

function sampleShape(shape: Record<string, ZodTypeAny>, min: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, type] of Object.entries(shape)) {
    if (min && type.isOptional()) continue;
    out[key] = sample(type, min);
  }
  return out;
}

function findOperation(method: string, path: string): Schema | undefined {
  const exact = spec.paths[path]?.[method.toLowerCase()];
  if (exact) return exact;
  for (const [template, ops] of Object.entries(spec.paths)) {
    const re = new RegExp(`^${template.replace(/\{[^}]+\}/g, "[^/]+")}$`);
    if (re.test(path) && ops[method.toLowerCase()]) return ops[method.toLowerCase()];
  }
  return undefined;
}

/** Every key must be declared by the schema, recursing into arrays of objects. */
function assertKnownKeys(value: unknown, schema: Schema | undefined, where: string): void {
  const s = resolve(schema);
  if (Array.isArray(value)) {
    for (const item of value) assertKnownKeys(item, s.items, `${where}[]`);
    return;
  }
  const shape = objectShape(s);
  if (!shape || typeof value !== "object" || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    assert.ok(key in shape.props, `${where}: field "${key}" is not in the API schema`);
    assertKnownKeys(child, shape.props[key], `${where}.${key}`);
  }
}

/** Every field the API requires must be present in a request built from required tool input only. */
function assertRequiredKeys(value: unknown, schema: Schema | undefined, where: string): void {
  const s = resolve(schema);
  if (Array.isArray(value)) {
    for (const item of value) assertRequiredKeys(item, s.items, `${where}[]`);
    return;
  }
  const shape = objectShape(s);
  if (!shape || typeof value !== "object" || value === null) return;
  for (const name of shape.required) {
    assert.ok(name in value, `${where}: API requires "${name}" but the tool does not make it mandatory`);
  }
  for (const [key, child] of Object.entries(value)) {
    assertRequiredKeys(child, shape.props[key], `${where}.${key}`);
  }
}

// Fields a tool refuses together: the full sample leaves these out.
const EXCLUSIVE: Record<string, string[]> = { add_contacts: ["email", "metadata"] };

function build(def: ToolDef, min: boolean) {
  const args = sampleShape(def.inputSchema as Record<string, ZodTypeAny>, min);
  if (!min) for (const field of EXCLUSIVE[def.name] ?? []) delete args[field];
  return def.request(z.object(def.inputSchema).parse(args));
}

describe("tool requests match the published OpenAPI document", () => {
  it("has unique tool names", () => {
    const names = tools.map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
  });

  it("keeps inbound mail and mailbox attachment links separate from binary downloads", () => {
    const download = spec.paths["/v1/inbound/{id}/attachments/{index}"]?.get;
    assert.equal(download?.operationId, "download_attachment");
    assert.equal(download.responses[200].content["application/octet-stream"]?.schema.format, "binary");

    for (const [name, operation] of [
      ["get_inbound_email", "get_inbound_email"],
      ["list_message_attachments", "get_attachment_urls"],
    ]) {
      const def = tools.find((t) => t.name === name);
      assert.ok(def, `no tool named ${name}`);
      const req = build(def, true);
      assert.equal(findOperation(req.method, `/v1${req.path}`)?.operationId, operation);
    }
  });

  for (const def of tools) {
    it(def.name, () => {
      const full = build(def, false);
      const path = `/v1${full.path}`;
      const op = findOperation(full.method, path);
      assert.ok(op, `${full.method} ${path} is not an operation in the API`);

      // The client handles empty 204s, CSV exports and JSON, but not raw files.
      const mediaType = full.response === "text" ? "text/csv" : "application/json";
      const successes = Object.keys(op.responses).filter((code) => code.startsWith("2"));
      assert.ok(successes.length, `${full.method} ${path} declares no successful response`);
      for (const code of successes) {
        if (code === "204") continue;
        assert.ok(op.responses[code].content?.[mediaType], `${full.method} ${path}: ${code} must offer ${mediaType}`);
      }

      const queryNames = new Set<string>(
        (op.parameters ?? []).filter((p: Schema) => p.in === "query").map((p: Schema) => p.name)
      );
      for (const key of Object.keys(full.query ?? {})) {
        assert.ok(queryNames.has(key), `query parameter "${key}" is not accepted by ${full.method} ${path}`);
      }

      const bodySchema = op.requestBody?.content?.["application/json"]?.schema;
      if (full.body !== undefined) {
        assert.ok(bodySchema, `${full.method} ${path} takes no JSON body`);
        assertKnownKeys(full.body, bodySchema, "body");
        assertRequiredKeys(build(def, true).body, bodySchema, "body");
      } else if (bodySchema) {
        assert.deepEqual(resolve(bodySchema).required ?? [], [], `${full.method} ${path} needs a body`);
      }
    });
  }
});

describe("agent mailbox sends", () => {
  const request = (name: string, args: Record<string, unknown>) => {
    const def = tools.find((t) => t.name === name);
    assert.ok(def, `no tool named ${name}`);
    return def.request(z.object(def.inputSchema).parse(args));
  };
  const sends = [
    {
      name: "reply_to_message",
      args: { mailbox_id: "a0000000-0000-4000-8000-000000000001", message_id: "a0000000-0000-4000-8000-000000000002", text_body: "Thanks" },
      path: "/agent-mailboxes/a0000000-0000-4000-8000-000000000001/messages/a0000000-0000-4000-8000-000000000002/reply",
    },
    {
      name: "reply_to_thread",
      args: { mailbox_id: "a0000000-0000-4000-8000-000000000001", thread_id: "a0000000-0000-4000-8000-000000000003", text_body: "Thanks" },
      path: "/agent-mailboxes/a0000000-0000-4000-8000-000000000001/threads/a0000000-0000-4000-8000-000000000003/reply",
    },
    {
      name: "send_mailbox_message",
      args: { mailbox_id: "a0000000-0000-4000-8000-000000000001", to: "a@example.com", subject: "Hello", text_body: "Hi" },
      path: "/agent-mailboxes/a0000000-0000-4000-8000-000000000001/messages",
    },
    {
      name: "forward_message",
      args: { mailbox_id: "a0000000-0000-4000-8000-000000000001", message_id: "a0000000-0000-4000-8000-000000000002", to: "a@example.com" },
      path: "/agent-mailboxes/a0000000-0000-4000-8000-000000000001/messages/a0000000-0000-4000-8000-000000000002/forward",
    },
  ];

  for (const send of sends) {
    it(`${send.name} sends the idempotency key in the body, and no key member without one`, () => {
      const keyed = request(send.name, { ...send.args, idempotency_key: "order-42" });
      assert.equal(keyed.method, "POST");
      assert.equal(keyed.path, send.path);
      assert.equal((keyed.body as Record<string, unknown>).idempotency_key, "order-42");

      const unkeyed = request(send.name, send.args);
      assert.equal(unkeyed.path, send.path);
      assert.ok(!("idempotency_key" in (unkeyed.body as object)), "body has an idempotency_key member");
    });
  }

  it("a reply passes on reply_all, the copies and the files", () => {
    const extra = {
      reply_all: true,
      cc: ["bob@example.com"],
      bcc: ["eve@example.com"],
      attachments: [{ filename: "a.txt", content: "aGk=", content_type: "text/plain" }],
    };
    for (const send of sends.filter((s) => s.name.startsWith("reply_to"))) {
      assert.deepEqual(request(send.name, { ...send.args, ...extra }).body, { text_body: "Thanks", ...extra });
    }
  });

  it("forward_message leaves the files to the API's default unless told", () => {
    const { args } = sends.find((s) => s.name === "forward_message")!;
    assert.deepEqual(request("forward_message", args).body, { to: "a@example.com" });
    assert.deepEqual(request("forward_message", { ...args, include_attachments: false }).body, {
      to: "a@example.com",
      include_attachments: false,
    });
  });

  it("send_mailbox_message sends the recipients, subject, bodies and thread as given", () => {
    const req = request("send_mailbox_message", {
      mailbox_id: "a0000000-0000-4000-8000-000000000001",
      to: "Ada <ada@example.com>",
      cc: ["bob@example.com"],
      subject: "Following up",
      text_body: "Any news?",
      html_body: "<p>Any news?</p>",
      thread_id: "6f1c1b6e-0000-4000-8000-000000000001",
    });
    assert.deepEqual(req.body, {
      to: "Ada <ada@example.com>",
      cc: ["bob@example.com"],
      subject: "Following up",
      text_body: "Any news?",
      html_body: "<p>Any news?</p>",
      thread_id: "6f1c1b6e-0000-4000-8000-000000000001",
    });
  });
});

describe("runTool", () => {
  const client = (response: () => Promise<unknown>) =>
    ({ send: response }) as unknown as EuromailClient;
  const byName = (name: string) => tools.find((t) => t.name === name)!;

  it("returns API failures to the model as an error result", async () => {
    const result = await runTool(
      byName("get_email"),
      client(async () => {
        throw new Error("API error 404: not found: email");
      }),
      { id: "abc" }
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /API error 404: not found: email/);
  });

  it("returns the whole sent message, thread and record included", async () => {
    const sent = {
      data: {
        id: "e1",
        status: "queued",
        message_id: "<m1@example.com>",
        to: "ada@example.com",
        cc: ["bob@example.com"],
        subject: "Re: Your question",
        thread_id: "t1",
        mailbox_message_id: null,
        recorded: false,
      },
    };
    const result = await runTool(byName("reply_to_thread"), client(async () => sent), {
      mailbox_id: "a0000000-0000-4000-8000-000000000001",
      thread_id: "t1",
      text_body: "Thanks",
    });
    assert.equal(result.isError, undefined);
    // Fenced, as the subject repeats what the other side wrote.
    const json = result.content[0].text.split("\n").slice(3, -1).join("\n");
    assert.deepEqual(JSON.parse(json), sent);
  });

  it("marks mailbox message content as untrusted", async () => {
    const result = await runTool(
      byName("read_mailbox_messages"),
      client(async () => ({ messages: [] })),
      { mailbox_id: "m1" }
    );
    assert.match(result.content[0].text, /^WARNING: untrusted external content/);
  });
});

describe("annotations and read-only mode", () => {
  /** The tools a client sees, over a real MCP connection. */
  async function listed(options: { readOnly?: boolean } = {}) {
    const server = new McpServer({ name: "euromail", version: "0" });
    registerTools(server, {} as EuromailClient, options);
    const mcp = new Client({ name: "test", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), mcp.connect(clientSide)]);
    try {
      return (await mcp.listTools()).tools;
    } finally {
      await mcp.close();
    }
  }

  it("clients see every hint on every tool", async () => {
    const seen = await listed();
    assert.equal(seen.length, tools.length);
    for (const t of seen) {
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
        assert.equal(typeof t.annotations?.[hint], "boolean", `${t.name} has no ${hint}`);
      }
    }
  });

  it("the effect fits the HTTP method", () => {
    for (const def of tools) {
      const { method } = build(def, true);
      // validate_email reads through a POST; get_next_message is a GET that takes the message.
      if (def.name === "validate_email") assert.equal(def.effect, "read");
      else if (def.name === "get_next_message") assert.notEqual(def.effect, "read");
      else assert.equal(def.effect === "read", method === "GET", `${def.name}: ${def.effect} by ${method}`);
      if (method === "DELETE") assert.equal(def.effect, "delete", def.name);
      if (method === "PUT") assert.equal(def.effect, "change", def.name);
    }
  });

  it("every tool that can send mail is marked destructive and not repeatable", () => {
    const senders = tools.filter((t) => t.effect === "send").map((t) => t.name);
    assert.deepEqual(senders.sort(), [
      "add_contacts", // a list can have a welcome email
      "forward_message",
      "reply_to_message",
      "reply_to_thread",
      "retry_dead_letter",
      "send_batch_emails",
      "send_email",
      "send_mailbox_message",
    ]);
    for (const def of tools.filter((t) => t.effect === "send")) {
      const hints = annotationsFor(def);
      assert.equal(hints.destructiveHint, true);
      assert.equal(hints.idempotentHint, false);
    }
  });

  it("read-only mode offers only tools that change nothing", async () => {
    const names = (await listed({ readOnly: true })).map((t) => t.name);
    assert.ok(names.includes("list_emails"));
    assert.deepEqual(names, tools.filter((t) => t.effect === "read" && t.name !== "list_senders").map((t) => t.name));
    for (const name of ["send_email", "delete_domain", "update_template", "get_next_message"]) {
      assert.ok(!names.includes(name), name);
    }
  });

  it("reads EUROMAIL_READ_ONLY, and refuses a value it does not understand", () => {
    for (const on of ["true", "1", "TRUE"]) assert.equal(readOnlyMode({ EUROMAIL_READ_ONLY: on }), true);
    for (const off of [undefined, "", "false", "0"]) assert.equal(readOnlyMode({ EUROMAIL_READ_ONLY: off }), false);
    assert.throws(() => readOnlyMode({ EUROMAIL_READ_ONLY: "yes please" }), /must be true or false/);
  });
});

describe("tool groups", () => {
  const names = (group: string) => offeredTools({ groups: chosenGroups({ EUROMAIL_TOOLS: group }) }).map((t) => t.name);

  it("put every tool in a group, by the API area it calls", () => {
    const areas: Record<string, string> = {
      "agent-mailboxes": "mailboxes",
      "contact-lists": "contacts",
      "dead-letters": "dead-letters",
      "inbound-routes": "inbound",
      validate: "emails",
      senders: "emails",
      "audit-logs": "account",
      billing: "account",
    };
    const any = "6f1c1b6e-0000-4000-8000-00000000000a";
    const args = new Proxy({}, { get: () => any, ownKeys: () => [] });
    for (const t of tools) {
      const area = t.request(args).path.split("/")[1];
      assert.equal(groupOf(t.name), areas[area] ?? area, t.name);
    }
  });

  it("offer only the groups asked for, and everything when none is", () => {
    assert.equal(names("mailboxes").length, 15);
    assert.deepEqual(names(" Suppressions , account ").length, 7);
    assert.equal(offeredTools({ groups: chosenGroups({}) }).length, tools.length);
    assert.equal(offeredTools({ groups: chosenGroups({ EUROMAIL_TOOLS: " , " }) }).length, tools.length);
    assert.ok(offeredTools({ readOnly: true, groups: new Set(["mailboxes"]) }).every((t) => t.effect === "read"));
  });

  it("refuse a group that does not exist", () => {
    assert.throws(() => chosenGroups({ EUROMAIL_TOOLS: "mailboxes,maibox" }), /unknown groups: maibox\. Choose from mailboxes/);
    assert.throws(() => chosenGroups({ EUROMAIL_TOOLS: "constructor" }), /unknown groups/);
  });

  it("get instructions that name only tools on offer", () => {
    for (const offer of [{}, { readOnly: true }, ...["mailboxes", "emails", "account"].map((g) => ({ groups: new Set([g]) }))]) {
      const offered = new Set(offeredTools(offer).map((t) => t.name));
      const text = instructionsFor(offer);
      for (const t of tools) {
        if (new RegExp(`\\b${t.name}\\b`).test(text)) assert.ok(offered.has(t.name), `${t.name} in: ${text}`);
      }
    }
    assert.match(instructionsFor({}), /list_mailboxes.*get_next_message.*ack_message/);
  });
});

describe("domain settings", () => {
  it("update_domain sends only the settings given, null included, and returns the MX records", async () => {
    const id = "6f1c1b6e-0000-4000-8000-00000000000a";
    const records = [{ type: "MX", host: "example.com", value: "mail1.euromail.dev", priority: 10 }];
    const { requests, text } = await callOverMcp(
      "update_domain",
      { id, inbound_enabled: true, click_tracking: null },
      () => ({ data: { id, inbound_enabled: true }, inbound_dns_records: records })
    );
    assert.deepEqual(requests, [
      { method: "PATCH", path: `/domains/${id}`, body: { inbound_enabled: true, click_tracking: null } },
    ]);
    assert.match(text, /mail1\.euromail\.dev/);
  });
});

/** Calls a tool through a real MCP server, recording the API requests it makes. */
async function callOverMcp(
  name: string,
  args: Record<string, unknown>,
  respond: (req: ApiRequest) => unknown = () => ({ data: {} })
) {
  const requests: ApiRequest[] = [];
  const api = {
    send: async (req: ApiRequest) => {
      requests.push(req);
      return respond(req);
    },
  } as unknown as EuromailClient;
  const server = new McpServer({ name: "euromail", version: "0" });
  registerTools(server, api);
  const mcp = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), mcp.connect(clientSide)]);
  try {
    const result = await mcp.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0].text;
    return { requests, isError: result.isError === true, text };
  } finally {
    await mcp.close();
  }
}

describe("input the API would not see", () => {
  const email = { from: "a@example.com", to: "b@example.com", subject: "S", text_body: "T" };

  for (const [name, args, field] of [
    ["send_email", { ...email, sendAt: "2027-01-01T00:00:00Z" }, "sendAt"],
    ["send_batch_emails", { emails: [{ ...email, sendAt: "2027-01-01T00:00:00Z" }] }, "sendAt"],
    ["send_email", { ...email, attachments: [{ filename: "a", content: "", content_type: "b", url: "c" }] }, "url"],
    ["add_contacts", { list_id: "a0000000-0000-4000-8000-000000000004", contacts: [{ email: "a@example.com", name: "Ada" }] }, "name"],
    ["get_account", { verbose: true }, "verbose"],
  ] as Array<[string, Record<string, unknown>, string]>) {
    it(`${name} refuses the unknown field "${field}" and calls nothing`, async () => {
      const { requests, isError, text } = await callOverMcp(name, args);
      assert.equal(isError, true);
      assert.match(text, new RegExp(field));
      assert.deepEqual(requests, []);
    });
  }

  it("add_contacts refuses a single email next to a list, which the API would ignore", async () => {
    const { requests, isError } = await callOverMcp("add_contacts", {
      list_id: "a0000000-0000-4000-8000-000000000004",
      email: "a@example.com",
      contacts: [{ email: "b@example.com" }],
    });
    assert.equal(isError, true);
    assert.deepEqual(requests, []);
  });

  it("send_batch_emails passes the schedule, copies, reply address, attachments and key on", async () => {
    const full = {
      ...email,
      send_at: "2027-01-01T00:00:00Z",
      cc: ["c@example.com"],
      reply_to: "r@example.com",
      attachments: [{ filename: "a.txt", content: "QQ==", content_type: "text/plain" }],
      idempotency_key: "k1",
    };
    const { requests } = await callOverMcp("send_batch_emails", { emails: [full] });
    assert.deepEqual(requests[0].body, { emails: [full] });
  });

  it("the send tools offer every field the API accepts", () => {
    const body = spec.paths["/v1/emails"].post.requestBody.content["application/json"].schema;
    const accepted = Object.keys(objectShape(body)!.props).sort();
    const send = tools.find((t) => t.name === "send_email")!.inputSchema;
    const batch = tools.find((t) => t.name === "send_batch_emails")!.inputSchema;
    assert.deepEqual(Object.keys(send).sort(), accepted);
    assert.deepEqual(Object.keys((batch.emails as z.ZodArray<z.ZodObject>).element.shape).sort(), accepted);
  });
});

describe("taking mailbox messages one at a time", () => {
  it("get_next_message does not wait unless asked, and marks the message untrusted", async () => {
    const { requests, text } = await callOverMcp("get_next_message", { mailbox_id: "a0000000-0000-4000-8000-000000000001" });
    assert.deepEqual(requests, [
      { method: "GET", path: "/agent-mailboxes/a0000000-0000-4000-8000-000000000001/messages/next", query: { timeout: 0 }, emptyOn408: true, once: true },
    ]);
    assert.match(text, /^WARNING: untrusted external content/);
  });

  it("get_next_message refuses a wait longer than the request timeout allows", async () => {
    const { requests, isError } = await callOverMcp("get_next_message", { mailbox_id: "a0000000-0000-4000-8000-000000000001", wait_seconds: 60 });
    assert.equal(isError, true);
    assert.deepEqual(requests, []);
  });

  for (const action of ["ack", "nack"]) {
    it(`${action}_message sends the lease token`, async () => {
      const { requests } = await callOverMcp(`${action}_message`, {
        mailbox_id: "a0000000-0000-4000-8000-000000000001",
        message_id: "a0000000-0000-4000-8000-000000000002",
        lease_token: "tok",
      });
      assert.deepEqual(requests, [
        { method: "POST", path: `/agent-mailboxes/a0000000-0000-4000-8000-000000000001/messages/a0000000-0000-4000-8000-000000000002/${action}`, body: { lease_token: "tok" } },
      ]);
    });
  }
});

describe("updates keep the fields the caller omits", () => {
  const cases = [
    {
      name: "update_contact_list",
      path: "/contact-lists/a0000000-0000-4000-8000-000000000005",
      args: { id: "a0000000-0000-4000-8000-000000000005", name: "New" },
      current: { name: "Old", description: "Customers", double_opt_in: true },
      sent: { name: "New", description: "Customers", double_opt_in: true },
    },
    {
      name: "update_template",
      path: "/templates/a0000000-0000-4000-8000-000000000005",
      args: { id: "a0000000-0000-4000-8000-000000000005", name: "T", subject: "S", html_body: "<p>new</p>" },
      current: { html_body: "<p>old</p>", text_body: "old", preheader: null },
      sent: { name: "T", subject: "S", html_body: "<p>new</p>", text_body: "old", preheader: null },
    },
    {
      name: "update_inbound_route",
      path: "/inbound-routes/a0000000-0000-4000-8000-000000000005",
      args: { id: "a0000000-0000-4000-8000-000000000005", pattern: "help@", match_type: "exact", priority: 0, is_active: true },
      current: { webhook_url: "https://example.com/hook" },
      sent: {
        pattern: "help@",
        match_type: "exact",
        priority: 0,
        is_active: true,
        webhook_url: "https://example.com/hook",
      },
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const { requests } = await callOverMcp(c.name, c.args, () => ({ data: c.current }));
      assert.deepEqual(requests, [
        { method: "GET", path: c.path },
        { method: "PUT", path: c.path, body: c.sent },
      ]);
    });
  }

  it("clears a field given as null, and skips the read when nothing is omitted", async () => {
    const { requests } = await callOverMcp("update_contact_list", {
      id: "a0000000-0000-4000-8000-000000000005",
      name: "N",
      description: null,
      double_opt_in: false,
    });
    assert.deepEqual(requests, [
      { method: "PUT", path: "/contact-lists/a0000000-0000-4000-8000-000000000005", body: { name: "N", description: null, double_opt_in: false } },
    ]);
  });

  it("changes nothing when the current value cannot be read", async () => {
    const { requests, isError } = await callOverMcp("update_contact_list", { id: "a0000000-0000-4000-8000-000000000005", name: "N" });
    assert.equal(isError, true);
    assert.deepEqual(requests.map((r) => r.method), ["GET"]);
  });

  it("every optional field of a PUT is kept, or left as it is by the API", () => {
    // The API itself keeps skip_spam_webhooks when it is omitted.
    const keptByApi = ["skip_spam_webhooks"];
    for (const def of tools) {
      if (build(def, true).method !== "PUT") continue;
      const optional = Object.entries(def.inputSchema as Record<string, ZodTypeAny>)
        .filter(([key, type]) => type.isOptional() && !keptByApi.includes(key))
        .map(([key]) => key);
      assert.deepEqual([...(def.keepOmitted?.fields ?? [])].sort(), optional.sort(), def.name);
      if (!def.keepOmitted) continue;
      const read = def.keepOmitted.read({ id: "a0000000-0000-4000-8000-000000000005" });
      const op = findOperation(read.method, `/v1${read.path}`);
      const response = objectShape(op?.responses["200"].content["application/json"].schema);
      const returned = Object.keys(objectShape(response?.props.data)?.props ?? {});
      for (const field of optional) assert.ok(returned.includes(field), `${def.name}: GET does not return ${field}`);
    }
  });
});

describe("allowed values", () => {
  it("webhook events are the ones the API lists", () => {
    const schema = resolve(spec.paths["/v1/webhooks"].post.requestBody.content["application/json"].schema);
    const described = (schema.properties.events.description as string).replace(/\s+/g, " ");
    const listed = described.match(/Event types to receive: (.*?insights\.generated)/)![1];
    const events = tools.find((t) => t.name === "create_webhook")!.inputSchema.events as z.ZodArray<
      z.ZodEnum<Record<string, string>>
    >;
    assert.deepEqual([...events.element.options].sort(), listed.split(/, (?:and |or )?| (?:and|or) /).sort());
  });

  it("list_emails does not offer delivered, a status no email gets", async () => {
    const { isError, requests } = await callOverMcp("list_emails", { status: "delivered" });
    assert.equal(isError, true);
    assert.deepEqual(requests, []);
  });

  it("add_suppression does not offer bounce, which the API fails on", async () => {
    const { isError, requests } = await callOverMcp("add_suppression", { email_address: "a@example.com", reason: "bounce" });
    assert.equal(isError, true);
    assert.deepEqual(requests, []);
  });
});

describe("documentation", () => {
  const names = [...tools.map((t) => t.name), CONNECT_TOOL];
  // The docs site's guide is checked by `npm run check:published`.
  const docs = [new URL("../README.md", import.meta.url)];

  for (const doc of docs) {
    it(`${doc.pathname.split("/").slice(-3).join("/")} lists exactly the tools the server exposes`, () => {
      const text = readFileSync(doc, "utf8");
      const mentioned = new Set(
        [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]).filter((n) => !n.startsWith("euromail_"))
      );
      const toolLike = [...mentioned].filter((n) => !["double_opt_in", "reply_all", "lease_token", "max_body_chars", "include_source", "text_from_html"].includes(n));
      assert.deepEqual(
        names.filter((n) => !mentioned.has(n)),
        [],
        "tools missing from the doc"
      );
      assert.deepEqual(
        toolLike.filter((n) => !names.includes(n)),
        [],
        "doc names tools the server does not expose"
      );
    });
  }
});

describe("identifiers", () => {
  const ID = "a0000000-0000-4000-8000-000000000005";

  it("refuses an id that is not a UUID, before any request", async () => {
    for (const id of ["..", "x", "", `${ID}/cancel`, `${ID}\n`]) {
      const { isError, requests } = await callOverMcp("delete_template", { id });
      assert.equal(isError, true, JSON.stringify(id));
      assert.deepEqual(requests, []);
    }
    const { requests } = await callOverMcp("delete_template", { id: ID.toUpperCase() });
    assert.equal(requests.length, 1);
  });

  it("takes the stream id of a dead letter, and nothing else", async () => {
    assert.equal((await callOverMcp("delete_dead_letter", { id: "1766664000000-0" })).requests.length, 1);
    assert.deepEqual((await callOverMcp("delete_dead_letter", { id: ".." })).requests, []);
  });

  it("does not let an email address lead to another path", async () => {
    for (const email of [".", "..", ""]) {
      const { isError, requests } = await callOverMcp("remove_contact", { list_id: ID, email });
      assert.equal(isError, true, JSON.stringify(email));
      assert.deepEqual(requests, []);
    }
    const { requests } = await callOverMcp("remove_suppression", { email: "a/../b@example.com" });
    assert.equal((requests[0] as { path: string }).path, "/suppressions/a%2F..%2Fb%40example.com");
  });

  it("every path parameter is checked: no tool accepts dots alone", () => {
    for (const def of tools) {
      const args = sampleShape(def.inputSchema as Record<string, ZodTypeAny>, true);
      for (const key of Object.keys(def.inputSchema).filter((k) => /(^|_)id$/.test(k))) {
        assert.equal(z.object(def.inputSchema).safeParse({ ...args, [key]: ".." }).success, false, `${def.name}.${key}`);
      }
    }
  });
});

describe("a call whose outcome is unknown", () => {
  const ID = "a0000000-0000-4000-8000-000000000005";
  const run = async (name: string, args: Record<string, unknown>, error: Error = new OutcomeUnknownError("Request timed out")) => {
    const sent: ApiRequest[] = [];
    const client = {
      send: async (req: ApiRequest) => {
        sent.push(req);
        throw error;
      },
    } as unknown as EuromailClient;
    const result = await runTool(tools.find((t) => t.name === name)!, client, args);
    assert.equal(result.isError, true);
    return { text: result.content[0].text as string, sent };
  };
  const mail = { from: "a@example.com", to: "b@example.com", subject: "S", text_body: "Hi" };

  it("names the key to repeat a send with, also when the caller gave none", async () => {
    const { text, sent } = await run("send_email", mail);
    const key = (sent[0].body as { idempotency_key: string }).idempotency_key;
    assert.match(key, /^mcp-[0-9a-f-]{36}$/);
    assert.ok(text.includes(`idempotency_key "${key}"`), text);

    const own = await run("send_email", { ...mail, idempotency_key: "order-42" });
    assert.equal((own.sent[0].body as { idempotency_key: string }).idempotency_key, "order-42");
    assert.ok(own.text.includes('idempotency_key "order-42"'), own.text);
  });

  it("does not advise repeating a batch without keys, or a change without looking", async () => {
    assert.match((await run("send_batch_emails", { emails: [mail] })).text, /only if every email had its own idempotency_key/);
    assert.match((await run("cancel_scheduled_email", { id: ID })).text, /Check the current state/);
  });

  it("adds nothing to an ordinary error", async () => {
    assert.equal((await run("send_email", mail, new Error("API error 422: no"))).text, "Error: API error 422: no");
  });
});
