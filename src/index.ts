#!/usr/bin/env node

/**
 * EuroMail MCP server.
 *
 * Exposes the EuroMail email API to AI assistants over the Model Context
 * Protocol (stdio transport).
 */

import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { EuromailClient } from "./client.js";
import { Connection, registerConnect, savedKey } from "./connect.js";
import { chosenGroups, instructionsFor, readOnlyMode, registerTools, type Offer } from "./tools.js";

let client: EuromailClient;
let offer: Offer;
let canConnect: boolean;
try {
  // Without a key of the user's own, the server connects by itself, and the key
  // it gets opens mailboxes only.
  canConnect = !process.env.EUROMAIL_API_KEY;
  offer = {
    readOnly: readOnlyMode(),
    groups: chosenGroups() ?? (canConnect ? new Set(["mailboxes"]) : undefined),
    canConnect,
  };
  client = new EuromailClient(process.env, canConnect ? savedKey() : undefined);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
) as { version: string };

const server = new McpServer({ name: "euromail", version }, { instructions: instructionsFor(offer) });
registerTools(server, client, offer);
if (canConnect) registerConnect(server, new Connection(client));

await server.connect(new StdioServerTransport());
console.error("EuroMail MCP server running on stdio" + (offer.readOnly ? " (read-only)" : ""));
