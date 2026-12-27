import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  type Stats,
} from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { redactedErrorMessage } from "../core/redact.js";

export const GATEWAY_DIRECTORY = ".agy-gateway";
export const ACCOUNTS_DIRECTORY = "accounts";

/** Only these shared, read-only customization directories are symlinked into isolated homes. */
const SHARED_LINK_MAP: readonly { readonly source: string; readonly destination: string }[] = [
  { source: join(".gemini", "config", "rules"), destination: join(".gemini", "config", "rules") },
  { source: join(".gemini", "antigravity-cli", "skills"), destination: join(".gemini", "antigravity-cli", "skills") },
];
const PRIVATE_DIRECTORIES = [".gemini", join(".gemini", "config"), join(".gemini", "antigravity-cli")] as const;
const DIRECTORY_MODE = 0o700;
const MAX_SLUG_CHARACTERS = 32;
const RANDOM_SUFFIX_BYTES = 3;

export interface IsolatedHomeOptions {
  readonly accountsRoot?: string;
  readonly hostHome?: string;
}

export type PathValidation =
  | { readonly ok: true; readonly relativePath: string }
  | { readonly ok: false; readonly error: string };

export type PrepareHomeResult =
  | { readonly ok: true; readonly homePath: string; readonly linkedSources: readonly string[] }
  | { readonly ok: false; readonly error: string };

export type RemoveHomeResult = { readonly ok: true; readonly removed: boolean } | { readonly ok: false; readonly error: string };

export function defaultGatewayHome(hostHome: string = homedir()): string {
  return join(hostHome, GATEWAY_DIRECTORY);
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

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return "";
}

function lstatIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function ensureSafeAccountsRoot(accountsRoot: string): string {
  const existing = lstatIfPresent(accountsRoot);
  if (existing === null) {
    mkdirSync(accountsRoot, { recursive: true, mode: DIRECTORY_MODE });
  }
  const created = lstatSync(accountsRoot);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error("Accounts root must be a real directory (not a symlink).");
  }
  chmodSync(accountsRoot, DIRECTORY_MODE);
  return realpathSync(accountsRoot);
}

interface ResolvedIsolatedTarget {
  readonly realRoot: string;
  readonly target: string;
  readonly relativePath: string;
}

type ResolveTargetResult =
  | { readonly ok: true; readonly value: ResolvedIsolatedTarget }
  | { readonly ok: false; readonly error: string };

/**
 * Validate both lexical and canonical spellings. On macOS /var is a symlink to /private/var,
 * so a stored canonical homePath must still validate against a lexical accountsRoot.
 */
function resolveIsolatedTarget(accountsRoot: string, homePath: string): ResolveTargetResult {
  const lexicalRoot = resolve(accountsRoot);
  const lexicalTarget = resolve(homePath);
  const lexicalValidation = validateIsolatedHomePath(lexicalRoot, lexicalTarget);
  if (!existsSync(lexicalRoot)) {
    if (!lexicalValidation.ok) {
      return lexicalValidation;
    }
    const realRoot = ensureSafeAccountsRoot(accountsRoot);
    return { ok: true, value: { realRoot, target: join(realRoot, lexicalValidation.relativePath), relativePath: lexicalValidation.relativePath } };
  }
  const realRoot = ensureSafeAccountsRoot(accountsRoot);
  if (lexicalValidation.ok) {
    return { ok: true, value: { realRoot, target: join(realRoot, lexicalValidation.relativePath), relativePath: lexicalValidation.relativePath } };
  }
  const canonicalValidation = validateIsolatedHomePath(realRoot, lexicalTarget);
  if (!canonicalValidation.ok) {
    return lexicalValidation;
  }
  return { ok: true, value: { realRoot, target: join(realRoot, canonicalValidation.relativePath), relativePath: canonicalValidation.relativePath } };
}

function linkSharedCustomizations(homePath: string, hostHome: string): string[] {
  const linked: string[] = [];
  for (const entry of SHARED_LINK_MAP) {
    const source = resolve(hostHome, entry.source);
    const destination = join(homePath, entry.destination);
    if (!existsSync(source)) {
      continue;
    }
    const current = lstatIfPresent(destination);
    if (current !== null) {
      if (current.isSymbolicLink() && resolve(readlinkSync(destination)) === source) {
        linked.push(source);
      }
      continue;
    }
    symlinkSync(source, destination, "dir");
    linked.push(source);
  }
  return linked;
}

/**
 * Create an isolated account HOME (0700) and symlink ONLY shared read-only customization dirs.
 * Never copies or symlinks installation_id, authentication state, conversations, daemon, or settings.json.
 */
export function prepareIsolatedHome(homePath: string, options: IsolatedHomeOptions = {}): PrepareHomeResult {
  const accountsRoot = options.accountsRoot ?? defaultAccountsRoot();
  const hostHome = options.hostHome ?? homedir();
  try {
    const resolved = resolveIsolatedTarget(accountsRoot, homePath);
    if (!resolved.ok) {
      return { ok: false, error: resolved.error };
    }
    const { realRoot, target } = resolved.value;
    const existing = lstatIfPresent(target);
    if (existing !== null && (existing.isSymbolicLink() || !existing.isDirectory())) {
      return { ok: false, error: "Isolated home exists but is not a real directory." };
    }
    const parent = dirname(target);
    const realParent = existsSync(parent) ? realpathSync(parent) : realRoot;
    if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${sep}`)) {
      return { ok: false, error: "Isolated home parent escapes the accounts root." };
    }
    mkdirSync(target, { recursive: true, mode: DIRECTORY_MODE });
    const realTarget = realpathSync(target);
    if (!realTarget.startsWith(`${realRoot}${sep}`)) {
      return { ok: false, error: "Resolved isolated home escaped the accounts root." };
    }
    chmodSync(realTarget, DIRECTORY_MODE);
    for (const relativeDirectory of PRIVATE_DIRECTORIES) {
      const directory = join(target, relativeDirectory);
      mkdirSync(directory, { recursive: true, mode: DIRECTORY_MODE });
    }
    return { ok: true, homePath: target, linkedSources: linkSharedCustomizations(target, hostHome) };
  } catch (error) {
    return { ok: false, error: redactedErrorMessage(error, 300) };
  }
}

/** Delete an isolated home only after proving it is a real directory strictly inside accountsRoot. */
export async function removeIsolatedHome(
  homePath: string,
  options: IsolatedHomeOptions = {},
): Promise<RemoveHomeResult> {
  const accountsRoot = options.accountsRoot ?? defaultAccountsRoot();
  const hostHome = options.hostHome ?? homedir();
  try {
    const resolved = resolveIsolatedTarget(accountsRoot, homePath);
    if (!resolved.ok) {
      return { ok: false, error: resolved.error };
    }
    const { realRoot, target, relativePath } = resolved.value;
    if (relativePath.includes(sep)) {
      return { ok: false, error: "Refusing to remove a nested account directory; only direct account slugs are removable." };
    }
    const lexicalHost = resolve(hostHome);
    const realHost = existsSync(lexicalHost) ? realpathSync(lexicalHost) : lexicalHost;
    if (resolve(homePath) === lexicalHost || target === realHost) {
      return { ok: false, error: "Refusing to remove the host home directory." };
    }
    const existing = lstatIfPresent(target);
    if (existing === null) {
      return { ok: true, removed: false };
    }
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      return { ok: false, error: "Refusing to remove a non-directory or symlink account home." };
    }
    const realTarget = realpathSync(target);
    if (!realTarget.startsWith(`${realRoot}${sep}`)) {
      return { ok: false, error: "Resolved account home escaped the accounts root." };
    }
    if (realTarget === realHost) {
      return { ok: false, error: "Refusing to remove the host home directory." };
    }
    await rm(realTarget, { recursive: true, force: false, maxRetries: 2 });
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
