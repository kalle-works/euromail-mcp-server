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
import { chosenGroups, instructionsFor, readOnlyMode, registerTools, type Offer } from "./tools.js";

let client: EuromailClient;
let offer: Offer;
try {
  offer = { readOnly: readOnlyMode(), groups: chosenGroups() };
  client = new EuromailClient();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
) as { version: string };

const server = new McpServer({ name: "euromail", version }, { instructions: instructionsFor(offer) });
registerTools(server, client, offer);

await server.connect(new StdioServerTransport());
console.error("EuroMail MCP server running on stdio" + (offer.readOnly ? " (read-only)" : ""));
