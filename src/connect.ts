/**
 * Getting an API key without anyone copying one. The assistant shows the user a
 * link, the user says yes in the dashboard, and the server collects the key. It
 * is kept in a file for the next start and never shown to the assistant.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { EuromailClient } from "./client.js";

export const CONNECT_TOOL = "connect_account";

// Below the time after which MCP clients give up on a call.
const MAX_WAIT_MS = 25_000;

/**
 * Where a collected key is kept. Not the file the EuroMail skill uses: that one
 * can hold a key with more rights, which this must not overwrite.
 */
export function keyFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "euromail", "mailbox_key");
}

/** The key of an earlier connection, if there is one. */
export function savedKey(file = keyFile()): string | undefined {
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Written beside the old file and moved over it, so that the key is never readable by others or half written. */
function saveKey(file: string, key: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const draft = `${file}.${process.pid}.tmp`;
  writeFileSync(draft, `${key}\n`, { mode: 0o600 });
  renameSync(draft, file);
}

interface Pending {
  deviceCode: string;
  link: string;
  code: string;
  intervalMs: number;
}

interface Started {
  data: {
    device_code: string;
    user_code: string;
    verification_uri_complete: string;
    interval: number;
  };
}

interface Collected {
  data: { status: "pending" | "approved" | "denied"; api_key: string | null };
}

export class Connection {
  private pending: Pending | undefined;

  constructor(
    private readonly client: EuromailClient,
    private readonly file = keyFile(),
    private readonly maxWaitMs = MAX_WAIT_MS
  ) {}

  /** Starts a connection, or looks whether the user has answered. Returns what the assistant should do. */
  async step(agentName: string, replace: boolean): Promise<Record<string, unknown>> {
    if (this.pending) return this.collect(this.pending);
    if (this.client.connected && !replace) {
      return {
        status: "connected",
        next: "Use the mailbox tools. If the API refuses the key, call this again with replace true.",
      };
    }
    const { data } = (await this.client.send({
      method: "POST",
      path: "/connect",
      body: { name: agentName },
      withoutKey: true,
    })) as Started;
    this.pending = {
      deviceCode: data.device_code,
      link: data.verification_uri_complete,
      code: data.user_code,
      intervalMs: data.interval * 1000,
    };
    return this.waiting(this.pending);
  }

  private waiting({ link, code }: Pending): Record<string, unknown> {
    return {
      status: "waiting_for_user",
      link,
      code,
      next:
        "Show the user the link and the code, and ask them to open it and choose Connect. They can create a free account there. " +
        `Then call ${CONNECT_TOOL} again to finish.`,
    };
  }

  private async collect(pending: Pending): Promise<Record<string, unknown>> {
    const until = Date.now() + this.maxWaitMs;
    for (;;) {
      let answer: Collected["data"];
      try {
        const result = (await this.client.send({
          method: "POST",
          path: "/connect/token",
          body: { device_code: pending.deviceCode },
          withoutKey: true,
        })) as Collected;
        answer = result.data;
      } catch (err) {
        // The key may have been made and its answer lost, or the request is
        // gone. Either way this code gives no key any more.
        if (/\b404\b/.test(String(err))) {
          this.pending = undefined;
          throw new Error(`This link has expired or was already used. Call ${CONNECT_TOOL} again for a new one.`);
        }
        throw err;
      }
      if (answer.status === "denied") {
        this.pending = undefined;
        return { status: "refused", next: "The user refused. Do not ask again unless they tell you to." };
      }
      if (answer.status === "approved" && answer.api_key) {
        this.pending = undefined;
        return this.finish(answer.api_key);
      }
      if (Date.now() + pending.intervalMs > until) return this.waiting(pending);
      await new Promise((resolve) => setTimeout(resolve, pending.intervalMs));
    }
  }

  private finish(key: string): Record<string, unknown> {
    this.client.useKey(key);
    const connected = { status: "connected", next: "Call list_mailboxes, and create_mailbox if there is none." };
    try {
      saveKey(this.file, key);
      return connected;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { ...connected, warning: `The key works until this server stops, but could not be saved: ${reason}` };
    }
  }
}

export function registerConnect(server: McpServer, connection: Connection): void {
  server.registerTool(
    CONNECT_TOOL,
    {
      description:
        "Connect this server to the user's EuroMail account, when it has no API key or the API refuses the key. " +
        "The first call returns a link for the user. Call again after they have opened it: it waits up to 25 seconds " +
        "for their answer. The key can only read and write in agent mailboxes, and is never shown to you.",
      inputSchema: z
        .object({
          agent_name: z
            .string()
            .min(1)
            .max(120)
            .describe("What the user knows you by, such as Claude Code on Anna's laptop. Shown to them when they decide."),
          replace: z.boolean().optional().describe("Connect again although there is a key, such as one that was revoked."),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ agent_name, replace }) => {
      try {
        const result = await connection.step(agent_name, replace === true);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
      }
    }
  );
}
