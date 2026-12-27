import { describe, it, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EuromailClient } from "./client.js";
import { Connection, savedKey } from "./connect.js";

const started = {
  device_code: "secret-device-code",
  user_code: "BCDF-GHJK",
  verification_uri_complete: "https://dashboard.euromail.dev/connect?code=BCDF-GHJK",
  interval: 0.001,
};
const pending = { status: "pending", api_key: null };
const newFile = () => join(mkdtempSync(join(tmpdir(), "euromail-")), "deep", "mailbox_key");

/** Answers in turn. A number is an error status. */
function answer(...answers: unknown[]) {
  mock.method(globalThis, "fetch", async () => {
    const data = answers.shift();
    if (data === undefined) throw new Error("one call too many");
    const status = typeof data === "number" ? data : 200;
    return { ok: status === 200, status, json: async () => ({ data }), text: async () => "gone" };
  });
}

describe("connect_account", () => {
  afterEach(() => mock.restoreAll());

  it("gives the user a link, then keeps the key without showing it", async () => {
    answer(started, pending, { status: "approved", api_key: "em_live_new" });
    const file = newFile();
    const client = new EuromailClient({});
    const connection = new Connection(client, file);

    const first = await connection.step("Claude", false);
    assert.equal(first.link, started.verification_uri_complete);
    assert.equal(first.code, "BCDF-GHJK");
    assert.doesNotMatch(JSON.stringify(first), /secret-device-code/);

    const second = await connection.step("Claude", false);
    assert.equal(second.status, "connected");
    assert.doesNotMatch(JSON.stringify(second), /em_live_new/);
    assert.equal(client.connected, true);
    assert.equal(readFileSync(file, "utf8"), "em_live_new\n");
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(savedKey(file), "em_live_new");

    // Connected: it asks nobody again unless told to.
    assert.equal((await connection.step("Claude", false)).status, "connected");
  });

  it("returns the same link while the user has not answered", async () => {
    answer(started, pending);
    const connection = new Connection(new EuromailClient({}), newFile(), 0);
    const first = await connection.step("Claude", false);
    assert.deepEqual(await connection.step("Claude", false), first);
  });

  it("stops at a no, and starts again after an expired link", async () => {
    answer(started, { status: "denied", api_key: null }, started, 404, started);
    const client = new EuromailClient({});
    const connection = new Connection(client, newFile());
    await connection.step("Claude", false);
    assert.equal((await connection.step("Claude", false)).status, "refused");
    await connection.step("Claude", false);
    await assert.rejects(connection.step("Claude", false), /expired or was already used/);
    assert.equal((await connection.step("Claude", false)).status, "waiting_for_user");
    assert.equal(client.connected, false);
  });

  it("works for this run when the key cannot be saved", async () => {
    answer(started, { status: "approved", api_key: "em_live_new" });
    const client = new EuromailClient({});
    const connection = new Connection(client, "/dev/null/mailbox_key");
    await connection.step("Claude", false);
    const done = await connection.step("Claude", false);
    assert.equal(client.connected, true);
    assert.match(String(done.warning), /could not be saved/);
  });
});
