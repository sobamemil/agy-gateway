import assert from "node:assert/strict";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as homes from "../cli/isolated-home.js";
import { buildIsolatedEnv } from "../cli/agy-env.js";

const directories = [
  ".gemini/config/rules", ".gemini/config/skills", ".gemini/antigravity-cli/skills",
  ".gemini/antigravity-cli/hooks", ".gemini/antigravity-cli/knowledge", ".config/git", ".ssh",
];
const shared = [...directories, ".gitconfig", ".gitignore_global"];

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "gateway-homes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hostHome = join(root, "host");
  const accountsRoot = join(root, "accounts");
  mkdirSync(hostHome);
  mkdirSync(accountsRoot, { mode: 0o700 });
  return { root, home: join(accountsRoot, "alpha"), options: { hostHome, accountsRoot } };
}

test("only allowlisted links are created and removal preserves every host target", async t => {
  const { home, options } = fixture(t);
  const host = options.hostHome;
  for (const entry of directories) {
    mkdirSync(join(host, entry), { recursive: true });
  }
  const markers = shared.map(entry => join(host, entry, directories.includes(entry) ? "marker" : ""));
  const blocked = ["Library", ".agy-gateway", ".aws", ".gnupg", ".kube", ".netrc", ".gemini/installation_id",
    ...["settings.json", "conversations", "daemon", "oauth_creds.json"].map(name => ".gemini/antigravity-cli/" + name)];
  for (const entry of blocked) {
    mkdirSync(join(host, entry), { recursive: true });
  }
  for (const marker of markers) {
    writeFileSync(marker, "unchanged");
  }
  const before = markers.map(path => lstatSync(path).ino);
  assert.ok(homes.prepareIsolatedHome(home, options).ok);
  for (const entry of shared) {
    assert.ok(lstatSync(join(home, entry)).isSymbolicLink(), entry);
    assert.equal(realpathSync(join(home, entry)), realpathSync(join(host, entry)));
  }
  assert.ok(lstatSync(join(home, ".gemini")).isDirectory());
  for (const entry of blocked) {
    assert.equal(lstatSync(join(home, entry), { throwIfNoEntry: false }), undefined);
  }
  assert.deepEqual(await homes.removeIsolatedHome(home, options), { ok: true, removed: true });
  assert.ok(!existsSync(home));
  assert.deepEqual(markers.map(path => lstatSync(path).ino), before);
  for (const marker of markers) {
    assert.equal(readFileSync(marker, "utf8"), "unchanged");
  }
});

test("repair fixes dangling, wrong and missing links and mode, leaving real conflicts alone", t => {
  const { home, root, options } = fixture(t);
  const host = options.hostHome;
  assert.ok(!homes.diagnoseIsolatedHome(home, options).ok);
  assert.ok(!existsSync(home));
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  mkdirSync(join(host, ".ssh"));
  writeFileSync(join(host, ".gitconfig"), "host");
  mkdirSync(join(host, "Library"));
  symlinkSync(join(host, "Library"), join(home, "Library"));
  symlinkSync(join(root, "missing"), join(home, ".ssh"));
  symlinkSync(host, join(home, ".gitignore_global"));
  chmodSync(home, 0o755);
  const report = homes.diagnoseIsolatedHome(home, options);
  assert.ok(!report.ok);
  for (const term of ["Library", ".gitconfig", ".ssh", ".gitignore_global", "0700"]) {
    assert.ok(JSON.stringify(report.issues).includes(term), term);
  }
  assert.ok(lstatSync(join(home, "Library")).isSymbolicLink());
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.ok(homes.diagnoseIsolatedHome(home, options).ok);
  const inode = lstatSync(join(home, ".ssh")).ino;
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.equal(lstatSync(join(home, ".ssh")).ino, inode);
  unlinkSync(join(home, ".gitconfig"));
  writeFileSync(join(home, ".gitconfig"), "local");
  mkdirSync(join(home, "Library"));
  homes.repairIsolatedHome(home, options);
  assert.ok(!homes.diagnoseIsolatedHome(home, options).ok);
  assert.ok(lstatSync(join(home, "Library")).isDirectory());
  assert.equal(readFileSync(join(home, ".gitconfig"), "utf8"), "local");
});

test("unsafe source kinds and symlink ancestors never expose unintended host paths", t => {
  const { root, home, options } = fixture(t);
  const host = options.hostHome;
  mkdirSync(join(root, "outside/git"), { recursive: true });
  symlinkSync(join(root, "outside"), join(host, ".config"));
  mkdirSync(join(host, ".gitconfig"));
  symlinkSync(join(host, ".gitconfig"), join(host, ".ssh"));
  writeFileSync(join(host, ".gemini"), "wrong kind");
  homes.prepareIsolatedHome(home, options);
  assert.ok(existsSync(home));
  for (const entry of shared) {
    assert.ok(!lstatSync(join(home, entry), { throwIfNoEntry: false }));
  }
});

test("rejects symlink destinations, outside, host and nested escapes before writes", t => {
  const { root, home, options } = fixture(t);
  const { hostHome } = options;
  symlinkSync(hostHome, home);
  for (const path of [home, hostHome, join(home, "new/deep"), options.accountsRoot]) {
    assert.ok(!homes.repairIsolatedHome(path, options).ok);
  }
  assert.ok(!existsSync(join(hostHome, "new")));
  unlinkSync(home);
  assert.ok(!homes.repairIsolatedHome(home, { ...options, mode: "host" }).ok);
  assert.ok(!homes.repairIsolatedHome(join(hostHome, "new"), { hostHome, accountsRoot: root }).ok);
  assert.ok(!existsSync(join(hostHome, "new")));
  assert.ok(!existsSync(home));
  mkdirSync(home);
  symlinkSync(hostHome, join(home, ".gemini"));
  assert.ok(!homes.repairIsolatedHome(home, options).ok);
  assert.ok(!existsSync(join(hostHome, "config")));
  assert.ok(!homes.diagnoseIsolatedHome(home, options).ok);
});

test("Linux isolates keyrings, explicit host and Darwin preserve them", () => {
  const base = { HOME: "/host", DBUS_SESSION_BUS_ADDRESS: "bus", GNOME_KEYRING_CONTROL: "keyring" };
  const target = { homePath: "/account", proxyUrl: null };
  for (const key of ["DBUS_SESSION_BUS_ADDRESS", "GNOME_KEYRING_CONTROL"] as const) {
    assert.equal(buildIsolatedEnv(target, base, "linux")[key], undefined);
    assert.equal(buildIsolatedEnv({ ...target, mode: "isolated" }, base, "linux")[key], undefined);
    assert.equal(buildIsolatedEnv({ ...target, mode: "host" }, base, "linux")[key], base[key]);
    assert.equal(buildIsolatedEnv({ ...target, homePath: base.HOME }, base, "linux")[key], base[key]);
    assert.equal(buildIsolatedEnv({ ...target, mode: "isolated" }, base, "darwin")[key], base[key]);
  }
});
