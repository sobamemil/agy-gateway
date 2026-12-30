import { randomBytes } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { redactedErrorMessage } from "../core/redact.js";

export const GATEWAY_DIRECTORY = ".agy-gateway";
export const ACCOUNTS_DIRECTORY = "accounts";

// Each link shares the host target, including writes. Keep all parent directories private.
const SHARED_LINK_MAP = [
  { path: ".gemini/config/rules", kind: "dir" },
  { path: ".gemini/config/skills", kind: "dir" },
  { path: ".gemini/config/mcp_config.json", kind: "file" },
  { path: ".gemini/antigravity-cli/skills", kind: "dir" },
  { path: ".gemini/antigravity-cli/hooks", kind: "dir" },
  { path: ".gemini/antigravity-cli/knowledge", kind: "dir" },
  { path: ".gitconfig", kind: "file" },
  { path: ".gitignore_global", kind: "file" },
  { path: ".config/git", kind: "dir" },
  { path: ".ssh", kind: "dir" },
] as const;
const PRIVATE_DIRECTORIES = [".gemini", ".gemini/config", ".gemini/antigravity-cli", ".config"];
const FILE_TOKEN_RELATIVE_PATH = ".gemini/antigravity-cli/antigravity-oauth-token";
const UNIFIED_FALLBACK_TOKEN_RELATIVE_PATH = ".gemini/antigravity-cli/antigravity-oauth-token-unified";
const DIRECTORY_MODE = 0o700;
const TOKEN_FILE_MODE = 0o600;
const MAX_SLUG_CHARACTERS = 32;
const RANDOM_SUFFIX_BYTES = 3;

export interface IsolatedHomeOptions {
  readonly mode?: "host" | "isolated";
  readonly accountsRoot?: string;
  readonly hostHome?: string;
  readonly maxLibraryEntries?: number;
}

export type PathValidation =
  | { readonly ok: true; readonly relativePath: string }
  | { readonly ok: false; readonly error: string };

export type PrepareHomeResult =
  | { readonly ok: true; readonly homePath: string; readonly linkedSources: readonly string[] }
  | { readonly ok: false; readonly error: string };

export type RemoveHomeResult = { readonly ok: true; readonly removed: boolean } | { readonly ok: false; readonly error: string };

export function defaultGatewayHome(hostHome: string = homedir()): string {
  const override = process.env.AGY_GATEWAY_HOME?.trim();
  return override ? resolve(override) : join(hostHome, GATEWAY_DIRECTORY);
}

export function defaultAccountsRoot(hostHome: string = homedir()): string {
  return join(defaultGatewayHome(hostHome), ACCOUNTS_DIRECTORY);
}

export const SANDBOX_CWD_DIRECTORY = "sandbox-cwd";

export function defaultSandboxCwd(hostHome: string = homedir()): string {
  return join(defaultGatewayHome(hostHome), SANDBOX_CWD_DIRECTORY);
}

/** Ensure the empty 0700 sandbox working directory used for read-only /v1 print calls. */
export function ensureSandboxCwd(path: string): string {
  const existing = lstatIfPresent(path);
  if (existing !== null && (existing.isSymbolicLink() || !existing.isDirectory())) {
    throw new Error("Sandbox working directory must be a real directory (not a symlink).");
  }
  mkdirSync(path, { recursive: true, mode: DIRECTORY_MODE });
  chmodSync(path, DIRECTORY_MODE);
  return realpathSync(path);
}

/** Pure lexical guard: homePath must be a strict, relative descendant of accountsRoot. */
export function validateIsolatedHomePath(accountsRoot: string, homePath: string): PathValidation {
  if (homePath.includes("\0") || accountsRoot.includes("\0")) {
    return { ok: false, error: "Path contains a null byte." };
  }
  const root = resolve(accountsRoot);
  const target = resolve(homePath);
  const relativePath = relative(root, target);
  if (relativePath.length === 0) {
    return { ok: false, error: "Refusing to use the accounts root itself as an isolated home." };
  }
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    return { ok: false, error: "Isolated home must stay strictly inside the accounts root." };
  }
  return { ok: true, relativePath };
}

function lstatIfPresent(path: string): Stats | null {
  return lstatSync(path, { throwIfNoEntry: false }) ?? null;
}

export interface HomeIssue {
  readonly path: string;
  readonly message: string;
}

export interface HomeDiagnosis {
  readonly ok: boolean;
  readonly issues: readonly HomeIssue[];
}

function checkDirectory(path: string): boolean {
  const entry = lstatIfPresent(path);
  if (entry && !entry.isDirectory()) {
    throw new Error(`${path} must be a real directory, without symlinks.`);
  }
  return entry !== null;
}

// Stored paths can use the canonical spelling of /var on macOS.
function resolveIsolatedTarget(homePath: string, options: IsolatedHomeOptions, create: boolean) {
  if (options.mode === "host") {
    throw new Error("Refusing to manage a host account.");
  }
  const host = resolve(options.hostHome ?? homedir());
  const realHost = existsSync(host) ? realpathSync(host) : host;
  const root = resolve(options.accountsRoot ?? defaultAccountsRoot(host));
  const lexical = validateIsolatedHomePath(root, homePath);
  const insideHost = validateIsolatedHomePath(host, root);
  if (insideHost.ok) {
    const parts = insideHost.relativePath.split(sep);
    for (let index = 1; index < parts.length; index += 1) {
      checkDirectory(join(realHost, ...parts.slice(0, index)));
    }
  } else {
    checkDirectory(dirname(root));
  }
  const present = checkDirectory(root);
  if (!present && (!create || !lexical.ok)) {
    throw new Error("Missing accounts root or invalid isolated home.");
  }
  if (!present) {
    mkdirSync(root, { recursive: true, mode: DIRECTORY_MODE });
  }
  checkDirectory(root);
  const realRoot = realpathSync(root);
  const validated = lexical.ok ? lexical : validateIsolatedHomePath(realRoot, homePath);
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  const target = join(realRoot, validated.relativePath);
  if (realRoot === realHost || validateIsolatedHomePath(realRoot, realHost).ok) {
    throw new Error("Refusing to manage the host home directory.");
  }
  return { realRoot, target, relativePath: validated.relativePath, hostHome: host, realHost };
}

function inspectDirectories(
  root: string, relativePath: string, repair: boolean, issues: HomeIssue[],
): void {
  const components = relativePath.split(sep);
  const paths = components.map((_, index) => join(root, ...components.slice(0, index + 1)));
  const home = join(root, relativePath);
  for (const path of [...paths, ...PRIVATE_DIRECTORIES.map(name => join(home, name))]) {
    if (!checkDirectory(path)) {
      if (!repair) {
        issues.push({ path, message: "Missing private directory. Run doctor --fix." });
        continue;
      }
      try {
        mkdirSync(path, { mode: DIRECTORY_MODE });
      } catch (error) {
        // A concurrent launch can create the same directory. Recheck its kind before chmod.
        if (!checkDirectory(path)) {
          throw error;
        }
      }
    }
    if (process.platform !== "win32" && (lstatSync(path).mode & 0o7777) !== DIRECTORY_MODE) {
      if (repair) {
        chmodSync(path, DIRECTORY_MODE);
      } else {
        issues.push({ path, message: "Expected mode 0700. Run doctor --fix." });
      }
    }
  }
}

function safeSource(hostHome: string, entry: typeof SHARED_LINK_MAP[number]): boolean {
  const components = entry.path.split("/");
  for (let index = 0; index < components.length; index += 1) {
    const info = lstatIfPresent(join(hostHome, ...components.slice(0, index + 1)));
    const directory = index < components.length - 1 || entry.kind === "dir";
    if (!info || !(directory ? info.isDirectory() : info.isFile())) {
      return false;
    }
  }
  return true;
}

function unlinkSharedLink(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (lstatIfPresent(path)) {
      throw error;
    }
  }
}

function ensureSharedLink(source: string, destination: string, kind: "dir" | "file"): void {
  try {
    symlinkSync(source, destination, kind);
  } catch (error) {
    if (!lstatIfPresent(destination)?.isSymbolicLink() || readlinkSync(destination) !== source) {
      throw error;
    }
  }
}

function inspectLinks(home: string, host: string, repair: boolean, issues: HomeIssue[]): string[] {
  const linked: string[] = [];
  for (const entry of SHARED_LINK_MAP) {
    const source = join(host, entry.path);
    const destination = join(home, entry.path);
    const allowed = safeSource(host, entry);
    const current = lstatIfPresent(destination);
    if (current && !current.isSymbolicLink()) {
      if (allowed && entry.kind === "file" && current.isFile() && current.size === 0) {
        if (!repair) {
          issues.push({ path: entry.path, message: "Empty placeholder blocks sharing. Run doctor --fix." });
          continue;
        }
        unlinkSharedLink(destination);
      } else {
        if (allowed) {
          issues.push({ path: entry.path, message: "Local content blocks sharing. Inspect manually." });
        }
        continue;
      }
    }
    if (current && current.isSymbolicLink()) {
      if (allowed && readlinkSync(destination) === source) {
        linked.push(source);
        continue;
      }
      if (!repair) {
        const problem = existsSync(destination) ? "Unexpected" : "Dangling";
        issues.push({ path: entry.path, message: `${problem} symlink. Run doctor --fix.` });
        continue;
      }
      unlinkSharedLink(destination);
    }
    if (allowed) {
      if (repair) {
        ensureSharedLink(source, destination, entry.kind);
        linked.push(source);
      } else {
        issues.push({ path: entry.path, message: "Missing shared link. Run doctor --fix." });
      }
    }
  }
  return linked;
}

function migrateLegacyFallbackToken(source: string, destination: string): void {
  const temp = join(
    dirname(destination),
    `.antigravity-oauth-token.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  try {
    copyFileSync(source, temp, constants.COPYFILE_EXCL);
    if (process.platform !== "win32") {
      chmodSync(temp, TOKEN_FILE_MODE);
    }
    try {
      linkSync(temp, destination);
    } catch (error) {
      // A concurrent launch may have migrated the same token file first.
      if (lstatIfPresent(destination) === null) {
        throw error;
      }
    }
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Temp file may not exist if copyFileSync threw before creation.
    }
  }
}

function inspectTokenStorage(home: string, repair: boolean, issues: HomeIssue[]): void {
  const destination = join(home, ...FILE_TOKEN_RELATIVE_PATH.split("/"));
  if (lstatIfPresent(destination) !== null) {
    return;
  }
  const source = join(home, ...UNIFIED_FALLBACK_TOKEN_RELATIVE_PATH.split("/"));
  const legacy = lstatIfPresent(source);
  if (legacy === null || !legacy.isFile() || legacy.size === 0) {
    return;
  }
  if (!repair) {
    issues.push({
      path: FILE_TOKEN_RELATIVE_PATH,
      message: "Legacy unified fallback token needs migration for file token storage. Run doctor --fix.",
    });
    return;
  }
  migrateLegacyFallbackToken(source, destination);
}

const MAX_LIBRARY_SCAN_DEPTH = 8;
const MAX_LIBRARY_SCAN_ENTRIES = 10_000;
const CACHE_DIRECTORIES = [".cache", ".cache/homebrew"] as const;

function isSymlinkInsideHome(linkPath: string, realHome: string): boolean {
  try {
    const resolved = realpathSync.native(linkPath);
    return validateIsolatedHomePath(realHome, resolved).ok;
  } catch {
    return false;
  }
}

function inspectCacheDirectories(target: string, repair: boolean, issues: HomeIssue[]): void {
  for (const rel of CACHE_DIRECTORIES) {
    const path = join(target, ...rel.split("/"));
    const entry = lstatIfPresent(path);
    if (!entry) {
      return;
    }
    if (entry.isSymbolicLink()) {
      if (repair) {
        unlinkSharedLink(path);
      } else {
        issues.push({ path: rel, message: "Unsafe symlink. Run doctor --fix." });
      }
      return;
    }
    if (!entry.isDirectory()) {
      issues.push({ path: rel, message: "Inspect and move this path manually." });
      return;
    }
  }
}

function inspectLibrary(target: string, repair: boolean, issues: HomeIssue[], maxEntries: number): void {
  const library = join(target, "Library");
  const entry = lstatIfPresent(library);
  if (!entry) {
    return;
  }
  if (entry.isSymbolicLink()) {
    if (repair) {
      unlinkSharedLink(library);
    } else {
      issues.push({ path: "Library", message: "Unsafe symlink. Run doctor --fix." });
    }
    return;
  }
  if (!entry.isDirectory()) {
    issues.push({ path: "Library", message: "Inspect and move this path manually." });
    return;
  }
  let realHome: string;
  try {
    realHome = realpathSync.native(target);
  } catch {
    issues.push({ path: "Library", message: "Inspect and move this path manually." });
    return;
  }
  const unsafeLinks: Array<{ readonly path: string; readonly rel: string }> = [];
  const stack: Array<{ readonly dir: string; readonly rel: string; readonly depth: number }> = [
    { dir: library, rel: "Library", depth: 0 },
  ];
  let scannedEntries = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    let dir;
    try {
      dir = opendirSync(current.dir);
    } catch {
      issues.push({ path: current.rel, message: "Inspect and move this path manually." });
      continue;
    }
    try {
      for (let dirent = dir.readSync(); dirent !== null; dirent = dir.readSync()) {
        scannedEntries += 1;
        if (scannedEntries > maxEntries) {
          issues.push({ path: current.rel, message: "Inspect and move this path manually." });
          stack.length = 0;
          break;
        }
        const name = dirent.name;
        const childPath = join(current.dir, name);
        const childRel = `${current.rel}/${name}`;
        const child = lstatIfPresent(childPath);
        if (!child) {
          continue;
        }
        const isKeychains = current.depth === 0 && name.toLowerCase() === "keychains";
        if (child.isSymbolicLink()) {
          if (isKeychains || !isSymlinkInsideHome(childPath, realHome)) {
            unsafeLinks.push({ path: childPath, rel: childRel });
          }
          continue;
        }
        if (isKeychains) {
          issues.push({ path: childRel, message: "Inspect and move this path manually." });
          continue;
        }
        if (child.isDirectory()) {
          if (current.depth < MAX_LIBRARY_SCAN_DEPTH) {
            stack.push({ dir: childPath, rel: childRel, depth: current.depth + 1 });
          } else {
            issues.push({ path: childRel, message: "Inspect and move this path manually." });
          }
        }
      }
    } catch {
      issues.push({ path: current.rel, message: "Inspect and move this path manually." });
    } finally {
      dir.closeSync();
    }
  }
  for (const link of unsafeLinks) {
    if (repair) {
      unlinkSharedLink(link.path);
    } else {
      issues.push({ path: link.rel, message: "Unsafe symlink. Run doctor --fix." });
    }
  }
}

function isProtectedPath(path: string): boolean {
  return path === "Library" || path.startsWith("Library/") || path === ".cache" || path === ".cache/homebrew";
}

function inspectHome(homePath: string, options: IsolatedHomeOptions, repair: boolean) {
  const issues: HomeIssue[] = [];
  const { realRoot, relativePath, target, hostHome } = resolveIsolatedTarget(homePath, options, repair);
  inspectDirectories(realRoot, relativePath, repair, issues);
  const linkedSources = inspectLinks(target, hostHome, repair, issues);
  inspectCacheDirectories(target, repair, issues);
  inspectLibrary(target, repair, issues, options.maxLibraryEntries ?? MAX_LIBRARY_SCAN_ENTRIES);
  inspectTokenStorage(target, repair, issues);
  return { homePath: target, linkedSources, issues };
}

export function diagnoseIsolatedHome(homePath: string, options: IsolatedHomeOptions = {}): HomeDiagnosis {
  try {
    const { issues } = inspectHome(homePath, options, false);
    return { ok: issues.length === 0, issues };
  } catch (error) {
    return { ok: false, issues: [{ path: homePath, message: redactedErrorMessage(error, 300) }] };
  }
}

export function repairIsolatedHome(homePath: string, options: IsolatedHomeOptions = {}): PrepareHomeResult {
  try {
    const result = inspectHome(homePath, options, true);
    const leak = result.issues.find(issue => isProtectedPath(issue.path));
    if (leak) {
      return { ok: false, error: `${leak.path}: ${leak.message}` };
    }
    return { ok: true, homePath: result.homePath, linkedSources: result.linkedSources };
  } catch (error) {
    return { ok: false, error: redactedErrorMessage(error, 300) };
  }
}

export const prepareIsolatedHome = repairIsolatedHome;

export function homeForLaunch(
  account: { readonly mode?: "isolated" | "host"; readonly homePath: string },
  options: IsolatedHomeOptions = {},
): string {
  if (account.mode !== "isolated") {
    return account.homePath;
  }
  const result = repairIsolatedHome(account.homePath, options);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.homePath;
}

/** Delete an isolated home only after proving it is a real directory strictly inside accountsRoot. */
export async function removeIsolatedHome(
  homePath: string,
  options: IsolatedHomeOptions = {},
): Promise<RemoveHomeResult> {
  try {
    const { target, relativePath, realRoot, realHost } = resolveIsolatedTarget(homePath, options, false);
    if (relativePath.includes(sep)) {
      return { ok: false, error: "Only direct account slugs are removable." };
    }
    const existing = lstatIfPresent(target);
    if (existing === null) {
      return { ok: true, removed: false };
    }
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      return { ok: false, error: "Refusing to remove a non-directory or symlink account home." };
    }
    const canonical = realpathSync(target);
    if (dirname(canonical) !== realRoot || canonical === realHost) {
      return { ok: false, error: "Refusing to remove an unsafe account home." };
    }
    await rm(canonical, { recursive: true, force: false, maxRetries: 2 });
    return { ok: true, removed: true };
  } catch (error) {
    return { ok: false, error: redactedErrorMessage(error, 300) };
  }
}

/** Pure slug generator for isolated account directories (ASCII lowercase). */
export function slugifyAlias(alias: string): string {
  const ascii = alias
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const slug = ascii
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const bounded = [...slug].slice(0, MAX_SLUG_CHARACTERS).join("").replace(/-+$/g, "");
  return bounded.length > 0 ? bounded : "account";
}

/** Pick a fresh isolated home path that does not collide with an existing directory. */
export function allocateLoginHomePath(accountsRoot: string, alias: string): string {
  const base = join(accountsRoot, slugifyAlias(alias));
  if (!existsSync(base)) {
    return base;
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = `${base}-${randomBytes(RANDOM_SUFFIX_BYTES).toString("hex")}`;
    if (!existsSync(candidate)) {
      return candidate;
    }
  }
  return `${base}-${Date.now().toString(36)}`;
}
