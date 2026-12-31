import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (file: string) =>
  JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));

// The MCP Registry rejects a publish when these disagree, and by then the
// npm version is already out.
test("server.json matches package.json", () => {
  const pkg = read("package.json");
  const server = read("server.json");
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages[0].identifier, pkg.name);
  assert.equal(server.packages[0].version, pkg.version);
  assert.ok(server.description.length <= 100);
});

// The registry accepts HTTPS icon URLs, not arbitrary data URIs or file paths.
// This is the existing first-party, scalable EuroMail favicon.
test("server.json advertises the official EuroMail icon", () => {
  const server = read("server.json");
  assert.equal(server.$schema, "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json");
  assert.deepEqual(server.icons, [{
    src: "https://euromail.dev/static/favicon.svg",
    mimeType: "image/svg+xml",
    sizes: ["any"],
  }]);
  const url = new URL(server.icons[0].src);
  assert.equal(url.origin, "https://euromail.dev");
  assert.ok(server.icons[0].src.length <= 255);
});
