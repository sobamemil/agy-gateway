import assert from "node:assert/strict";
import { test } from "node:test";
import { formatAccounts, parseTerminalArgs, selectPin } from "../cli/terminal-core.js";

test("terminal parser handles daemon aliases, separates child flags and rejects invalid options", () => {
  for (const args of [[], ["serve"], ["start"]]) {
    assert.equal(parseTerminalArgs(args).command, "serve");
  }
  for (const alias of ["list", "ls", "accounts"]) {
    assert.equal(parseTerminalArgs([alias]).command, "list");
  }
  const parsed = parseTerminalArgs(["exec", "--bucket", "3p", "--account", "ALPHA", "--model", "m", "--", "-v", "--help"]);
  assert.equal(parsed.command, "run");
  assert.equal(parsed.bucket, "3p");
  assert.equal(parsed.account, "ALPHA");
  assert.equal(parsed.model, "m");
  assert.deepEqual(parsed.extraArgs, ["-v", "--help"]);
  assert.equal(parseTerminalArgs(["run"]).bucket, "auto");
  for (const args of [["bad"], ["list", "--fix"], ["doctor", "--bucket", "auto"], ["run", "--bucket", "bad"],
    ["run", "--account"], ["run", "--model", "--account"], ["run", "--auth-token", ""]]) {
    assert.throws(() => parseTerminalArgs(args));
  }
});

test("table aligns remaining percentages and pinning checks status and exact IDs", () => {
  const account = { id: "ID", alias: "One", status: "ok", mode: "host" as const, homePath: "/host",
    proxyUrl: null, gemini: "90%/52%", thirdParty: "-/-" };
  const accounts = [account, { ...account, id: "two", alias: "Longer", status: "needs_login" }];
  assert.equal(selectPin(accounts, "oNE"), account);
  assert.equal(selectPin(accounts, "ID"), account);
  assert.throws(() => selectPin(accounts, "id"), /not found/i);
  for (const status of ["paused", "disabled", "needs_login", "tos_error"]) {
    assert.throws(() => selectPin([{ ...account, status }], "one"), new RegExp(status));
  }
  const rows = formatAccounts(accounts).split("\n");
  const wide = formatAccounts([{ ...account, alias: "東京駅" }]).split("\n");
  assert.ok(wide[0].startsWith("ALIAS   MODE"));
  assert.ok(wide[1].startsWith("東京駅  host"));
  assert.equal(rows.length, 3);
  assert.equal(rows[0].indexOf("MODE"), rows[1].indexOf("host"));
  assert.equal(rows[0].indexOf("GEMINI"), rows[2].indexOf("90%"));
});
