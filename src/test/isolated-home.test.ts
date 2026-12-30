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
const shared = [...directories, ".gemini/config/mcp_config.json", ".gitconfig", ".gitignore_global"];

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
  // 0-byte empty placeholder auto-created by agy CLI should be replaced with host symlink on repair.
  mkdirSync(join(host, ".gemini/config"), { recursive: true });
  writeFileSync(join(host, ".gemini/config/mcp_config.json"), '{"mcpServers":{}}');
  writeFileSync(join(home, ".gemini/config/mcp_config.json"), "");
  assert.ok(!homes.diagnoseIsolatedHome(home, options).ok);
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.ok(lstatSync(join(home, ".gemini/config/mcp_config.json")).isSymbolicLink());
  assert.equal(
    realpathSync(join(home, ".gemini/config/mcp_config.json")),
    realpathSync(join(host, ".gemini/config/mcp_config.json")),
  );
  unlinkSync(join(home, ".gitconfig"));
  writeFileSync(join(home, ".gitconfig"), "local");
  writeFileSync(join(home, "Library"), "not-a-directory");
  assert.ok(!homes.repairIsolatedHome(home, options).ok);
  assert.ok(!homes.diagnoseIsolatedHome(home, options).ok);
  assert.equal(readFileSync(join(home, "Library"), "utf8"), "not-a-directory");
  assert.equal(readFileSync(join(home, ".gitconfig"), "utf8"), "local");
});

test("real local Library caches are allowed while Library/Keychains and escaping symlinks stay blocked", t => {
  const { root, home, options } = fixture(t);
  const host = options.hostHome;
  assert.ok(homes.prepareIsolatedHome(home, options).ok);

  // Real Library/Caches/Homebrew with nested files and an internal relative symlink is allowed.
  const brewDownloads = join(home, "Library", "Caches", "Homebrew", "downloads");
  mkdirSync(brewDownloads, { recursive: true });
  writeFileSync(join(brewDownloads, "abc--pkg.tar.gz"), "bottle");
  symlinkSync("downloads/abc--pkg.tar.gz", join(home, "Library", "Caches", "Homebrew", "pkg--1.0"));
  assert.ok(homes.diagnoseIsolatedHome(home, options).ok);
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.equal(homes.homeForLaunch({ mode: "isolated", homePath: home }, options), realpathSync(home));

  // Library/Keychains as a real directory fails closed and is preserved for manual inspection.
  const keychains = join(home, "Library", "Keychains");
  mkdirSync(keychains);
  const realKeychainsDiag = homes.diagnoseIsolatedHome(home, options);
  assert.ok(!realKeychainsDiag.ok);
  assert.deepEqual(realKeychainsDiag.issues, [{
    path: "Library/Keychains",
    message: "Inspect and move this path manually.",
  }]);
  assert.deepEqual(homes.repairIsolatedHome(home, options), {
    ok: false,
    error: "Library/Keychains: Inspect and move this path manually.",
  });
  assert.ok(lstatSync(keychains).isDirectory());
  rmSync(keychains, { recursive: true, force: true });

  // Library/Keychains as a symlink (even internal) is flagged and unlinked on repair.
  symlinkSync(join(home, "Library", "Caches"), keychains);
  const symKeychainsDiag = homes.diagnoseIsolatedHome(home, options);
  assert.ok(!symKeychainsDiag.ok);
  assert.deepEqual(symKeychainsDiag.issues, [{
    path: "Library/Keychains",
    message: "Unsafe symlink. Run doctor --fix.",
  }]);
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.equal(lstatSync(keychains, { throwIfNoEntry: false }), undefined);

  // Escaping symlinks inside Library/ (direct absolute, relative, and chained) are flagged and unlinked.
  const hostPrefs = join(host, "Library", "Preferences");
  mkdirSync(hostPrefs, { recursive: true });
  const absEscape = join(home, "Library", "Preferences");
  symlinkSync(hostPrefs, absEscape);
  const relEscape = join(home, "Library", "Caches", "escape");
  symlinkSync("../../../../outside-target", relEscape);
  const chainedEscape = join(home, "Library", "chained");
  symlinkSync("Preferences", chainedEscape);
  const escapeDiag = homes.diagnoseIsolatedHome(home, options);
  assert.ok(!escapeDiag.ok);
  for (const rel of ["Library/Preferences", "Library/Caches/escape", "Library/chained"]) {
    assert.ok(
      escapeDiag.issues.some((issue) => issue.path === rel && issue.message === "Unsafe symlink. Run doctor --fix."),
      rel,
    );
  }
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  for (const path of [absEscape, relEscape, chainedEscape]) {
    assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, path);
  }
  assert.ok(homes.diagnoseIsolatedHome(home, options).ok);
  assert.ok(existsSync(join(brewDownloads, "abc--pkg.tar.gz")));
  assert.ok(lstatSync(join(home, "Library", "Caches", "Homebrew", "pkg--1.0")).isSymbolicLink());

  // Library as a symlink remains strictly forbidden; host target stays intact.
  const hostLibraryFile = join(host, "Library", "host-keep.txt");
  mkdirSync(join(host, "Library"), { recursive: true });
  writeFileSync(hostLibraryFile, "host-library");
  rmSync(join(home, "Library"), { recursive: true, force: true });
  symlinkSync(join(host, "Library"), join(home, "Library"));
  const rootSymlinkDiag = homes.diagnoseIsolatedHome(home, options);
  assert.ok(!rootSymlinkDiag.ok);
  assert.deepEqual(rootSymlinkDiag.issues, [{
    path: "Library",
    message: "Unsafe symlink. Run doctor --fix.",
  }]);
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.equal(lstatSync(join(home, "Library"), { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(hostLibraryFile, "utf8"), "host-library");
});

test("Library depth cap, symlink-plus-dotdot traversal, missing shared link ordering, and .cache symlinks fail closed", t => {
  const { root, home, options } = fixture(t);
  const host = options.hostHome;
  const hostSsh = join(host, ".ssh");
  mkdirSync(hostSsh, { recursive: true });
  writeFileSync(join(hostSsh, "known_hosts"), "host-ssh");
  mkdirSync(join(host, "Library"), { recursive: true });
  writeFileSync(join(host, "Library", "marker"), "host-lib");
  assert.ok(homes.prepareIsolatedHome(home, options).ok);

  // B1: Subdirectory beyond MAX_LIBRARY_SCAN_DEPTH (8) fails closed instead of being silently skipped.
  const deepDir = join(home, "Library", ...Array.from({ length: 10 }, (_, i) => `d${i}`));
  mkdirSync(deepDir, { recursive: true });
  const depthDiag = homes.diagnoseIsolatedHome(home, options);
  assert.ok(!depthDiag.ok);
  assert.ok(depthDiag.issues.some((issue) =>
    issue.path === "Library/" + Array.from({ length: 9 }, (_, i) => `d${i}`).join("/") &&
    issue.message === "Inspect and move this path manually."
  ));
  assert.equal(homes.repairIsolatedHome(home, options).ok, false);
  rmSync(join(home, "Library"), { recursive: true, force: true });

  // B2: Symlink + .. traversal (Library/Preferences -> ../.ssh/../Library) resolves to host Library via native realpath.
  mkdirSync(join(home, "Library"), { recursive: true });
  const dotdotLink = join(home, "Library", "Preferences");
  symlinkSync("../.ssh/../Library", dotdotLink);
  assert.ok(!homes.diagnoseIsolatedHome(home, options).ok);
  assert.ok(homes.diagnoseIsolatedHome(home, options).issues.some((issue) =>
    issue.path === "Library/Preferences" && issue.message === "Unsafe symlink. Run doctor --fix."
  ));
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.equal(lstatSync(dotdotLink, { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(join(host, "Library", "marker"), "utf8"), "host-lib");

  // B2: Dangling symlink inside Library fails closed as unsafe symlink.
  const dangling = join(home, "Library", "dangling");
  symlinkSync("does-not-exist", dangling);
  assert.ok(!homes.diagnoseIsolatedHome(home, options).ok);
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.equal(lstatSync(dangling, { throwIfNoEntry: false }), undefined);

  // B3: When .ssh initially points to an internal directory (not dangling!) and
  // Library/Preferences -> ../.ssh exists, inspectLinks restores .ssh to host .ssh
  // BEFORE inspectLibrary resolves Library/Preferences, catching and removing it.
  const internalSsh = join(home, ".internal-ssh");
  mkdirSync(internalSsh, { recursive: true });
  unlinkSync(join(home, ".ssh"));
  symlinkSync(internalSsh, join(home, ".ssh"));
  symlinkSync("../.ssh", dotdotLink);
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.ok(lstatSync(join(home, ".ssh")).isSymbolicLink());
  assert.equal(realpathSync(join(home, ".ssh")), realpathSync(hostSsh));
  assert.equal(lstatSync(dotdotLink, { throwIfNoEntry: false }), undefined);
  assert.ok(homes.diagnoseIsolatedHome(home, options).ok);
  assert.equal(readFileSync(join(hostSsh, "known_hosts"), "utf8"), "host-ssh");
  rmSync(internalSsh, { recursive: true, force: true });

  // Library entry-count cap fails closed on diagnose and repair.
  const caches = join(home, "Library", "Caches");
  mkdirSync(caches, { recursive: true });
  for (let i = 0; i < 6; i += 1) {
    writeFileSync(join(caches, `item-${i}`), String(i));
  }
  const cappedOptions = { ...options, maxLibraryEntries: 5 };
  assert.ok(!homes.diagnoseIsolatedHome(home, cappedOptions).ok);
  assert.equal(homes.repairIsolatedHome(home, cappedOptions).ok, false);
  rmSync(caches, { recursive: true, force: true });

  // B4: .cache and .cache/homebrew symlinks are flagged and unlinked; regular files fail closed; real dirs pass.
  const outsideCache = join(root, "outside-cache");
  mkdirSync(outsideCache, { recursive: true });
  symlinkSync(outsideCache, join(home, ".cache"));
  assert.ok(homes.diagnoseIsolatedHome(home, options).issues.some((issue) =>
    issue.path === ".cache" && issue.message === "Unsafe symlink. Run doctor --fix."
  ));
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.equal(lstatSync(join(home, ".cache"), { throwIfNoEntry: false }), undefined);

  writeFileSync(join(home, ".cache"), "cache-file");
  assert.ok(homes.diagnoseIsolatedHome(home, options).issues.some((issue) =>
    issue.path === ".cache" && issue.message === "Inspect and move this path manually."
  ));
  assert.equal(homes.repairIsolatedHome(home, options).ok, false);
  assert.equal(readFileSync(join(home, ".cache"), "utf8"), "cache-file");
  unlinkSync(join(home, ".cache"));

  mkdirSync(join(home, ".cache"), { recursive: true });
  symlinkSync(outsideCache, join(home, ".cache", "homebrew"));
  assert.ok(homes.diagnoseIsolatedHome(home, options).issues.some((issue) =>
    issue.path === ".cache/homebrew" && issue.message === "Unsafe symlink. Run doctor --fix."
  ));
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.equal(lstatSync(join(home, ".cache", "homebrew"), { throwIfNoEntry: false }), undefined);
  assert.ok(existsSync(outsideCache));

  writeFileSync(join(home, ".cache", "homebrew"), "homebrew-file");
  assert.ok(homes.diagnoseIsolatedHome(home, options).issues.some((issue) =>
    issue.path === ".cache/homebrew" && issue.message === "Inspect and move this path manually."
  ));
  assert.equal(homes.repairIsolatedHome(home, options).ok, false);
  assert.equal(readFileSync(join(home, ".cache", "homebrew"), "utf8"), "homebrew-file");
  unlinkSync(join(home, ".cache", "homebrew"));

  mkdirSync(join(home, ".cache", "homebrew"), { recursive: true });
  assert.ok(homes.diagnoseIsolatedHome(home, options).ok);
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

test("isolated accounts force file token storage and Linux drops keyring env vars while host preserves them", () => {
  const base = {
    HOME: "/host",
    DBUS_SESSION_BUS_ADDRESS: "bus",
    GNOME_KEYRING_CONTROL: "keyring",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
  };
  const target = { homePath: "/account", proxyUrl: null };
  for (const key of ["DBUS_SESSION_BUS_ADDRESS", "GNOME_KEYRING_CONTROL"] as const) {
    assert.equal(buildIsolatedEnv(target, base, "linux")[key], undefined);
    assert.equal(buildIsolatedEnv({ ...target, mode: "isolated" }, base, "linux")[key], undefined);
    assert.equal(buildIsolatedEnv({ ...target, mode: "host" }, base, "linux")[key], base[key]);
    assert.equal(buildIsolatedEnv({ ...target, homePath: base.HOME }, base, "linux")[key], base[key]);
    assert.equal(buildIsolatedEnv({ ...target, mode: "isolated" }, base, "darwin")[key], base[key]);
  }
  for (const platform of ["darwin", "linux", "win32"] as const) {
    assert.equal(buildIsolatedEnv(target, base, platform).AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(buildIsolatedEnv({ ...target, mode: "isolated" }, base, platform).AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(buildIsolatedEnv({ ...target, mode: "host" }, base, platform).AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "0");
    assert.equal(buildIsolatedEnv({ ...target, homePath: base.HOME }, base, platform).AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "0");
    assert.equal(buildIsolatedEnv({ ...target, mode: "host" }, { HOME: "/host" }, platform).AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
  }
  const withBrewCache = buildIsolatedEnv({ ...target, homePath: "/account" }, {
    ...base,
    HOMEBREW_CACHE: "/host/Library/Caches/Homebrew",
  }, "darwin");
  assert.equal(withBrewCache.HOMEBREW_CACHE, join("/account", ".cache", "homebrew"));
});

test("doctor diagnoses and repair migrates legacy unified fallback tokens safely", t => {
  const { home, options } = fixture(t);
  assert.ok(homes.prepareIsolatedHome(home, options).ok);
  const cliDir = join(home, ".gemini", "antigravity-cli");
  const legacyPath = join(cliDir, "antigravity-oauth-token-unified");
  const targetPath = join(cliDir, "antigravity-oauth-token");

  // Symlink or empty legacy files are ignored and never copied.
  writeFileSync(join(options.hostHome, "host-secret"), "do-not-copy");
  symlinkSync(join(options.hostHome, "host-secret"), legacyPath);
  assert.ok(homes.diagnoseIsolatedHome(home, options).ok);
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.equal(lstatSync(targetPath, { throwIfNoEntry: false }), undefined);
  unlinkSync(legacyPath);

  writeFileSync(legacyPath, "");
  assert.ok(homes.diagnoseIsolatedHome(home, options).ok);
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.equal(lstatSync(targetPath, { throwIfNoEntry: false }), undefined);

  // Regular non-empty legacy token is reported by doctor and copied to 0600 file on repair.
  writeFileSync(legacyPath, '{"token":{"access_token":"legacy-sample"}}', { mode: 0o644 });
  const before = homes.diagnoseIsolatedHome(home, options);
  assert.ok(!before.ok);
  assert.ok(before.issues.some((issue) => issue.path === ".gemini/antigravity-cli/antigravity-oauth-token"));
  assert.equal(lstatSync(targetPath, { throwIfNoEntry: false }), undefined);

  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.ok(homes.diagnoseIsolatedHome(home, options).ok);
  assert.equal(readFileSync(targetPath, "utf8"), '{"token":{"access_token":"legacy-sample"}}');
  assert.equal(readFileSync(legacyPath, "utf8"), '{"token":{"access_token":"legacy-sample"}}');
  if (process.platform !== "win32") {
    assert.equal(lstatSync(targetPath).mode & 0o777, 0o600);
  }

  // Existing target token is never overwritten by the legacy file.
  writeFileSync(targetPath, '{"token":{"access_token":"refreshed-sample"}}', { mode: 0o600 });
  assert.ok(homes.repairIsolatedHome(home, options).ok);
  assert.equal(readFileSync(targetPath, "utf8"), '{"token":{"access_token":"refreshed-sample"}}');
});
