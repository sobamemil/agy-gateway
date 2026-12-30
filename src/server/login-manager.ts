import { redactAndTrim } from "../core/redact.js";
import { validateAlias, validateProxyUrl } from "../core/settings.js";
import {
  startInteractiveNoBrowserLogin,
  type InteractiveLoginHandle,
  type LoginFlowDependencies,
  type LoginSubmitResult,
} from "../cli/login-flow.js";

export type LoginStartResponse =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly alias: string;
      readonly loginUrl: string;
      readonly expiresAt: string;
    }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly error: string };

export type LoginManagerDependencies = Omit<LoginFlowDependencies, "onClose">;

/** Tracks live interactive login sessions and guarantees cleanup on shutdown. */
export class LoginManager {
  private readonly sessions = new Map<string, InteractiveLoginHandle>();
  private readonly deps: LoginManagerDependencies;
  private closed = false;

  constructor(deps: LoginManagerDependencies) {
    this.deps = deps;
  }

  async start(rawAlias: unknown, rawProxyUrl: unknown): Promise<LoginStartResponse> {
    if (this.closed) {
      throw new Error("Login manager is closed.");
    }
    const alias = validateAlias(rawAlias);
    if (!alias.ok) {
      return { ok: false, status: 400, code: "invalid_alias", error: alias.error };
    }
    const proxy = validateProxyUrl(rawProxyUrl);
    if (!proxy.ok) {
      return { ok: false, status: 400, code: "invalid_proxy", error: proxy.error };
    }
    if (this.deps.store.findAccountByAlias(alias.value) !== null) {
      return {
        ok: false,
        status: 409,
        code: "alias_taken",
        error: `Account alias "${alias.value}" already exists.`,
      };
    }
    const started = await startInteractiveNoBrowserLogin(alias.value, proxy.value, {
      ...this.deps,
      onClose: (sessionId: string) => {
        this.sessions.delete(sessionId);
      },
    });
    if (!started.ok) {
      return { ok: false, status: 502, code: "login_start_failed", error: redactAndTrim(started.error, 400) };
    }
    if (this.closed) {
      await started.handle.cancel();
      throw new Error("Login manager is closed; login session cancelled.");
    }
    this.sessions.set(started.handle.sessionId, started.handle);
    return {
      ok: true,
      sessionId: started.handle.sessionId,
      alias: started.handle.alias,
      loginUrl: started.handle.loginUrl,
      expiresAt: started.handle.expiresAt,
    };
  }

  async submitCode(sessionId: string, rawCode: unknown): Promise<LoginSubmitResult> {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return { ok: false, code: "expired", error: "Login session not found or already finished." };
    }
    const result = await session.submitCode(typeof rawCode === "string" ? rawCode : "");
    if (!result.ok && result.code === "invalid_code") {
      return result;
    }
    if (result.ok && "status" in result && result.status === "plan_selection_required") {
      return result;
    }
    this.sessions.delete(sessionId);
    return result;
  }

  async submitPlan(sessionId: string, rawPlanIndex: unknown): Promise<LoginSubmitResult> {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return { ok: false, code: "expired", error: "Login session not found or already finished." };
    }
    const result = await session.selectPlan(rawPlanIndex);
    if (!result.ok && result.code === "invalid_plan") {
      return result;
    }
    this.sessions.delete(sessionId);
    return result;
  }

  async cancel(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return false;
    }
    await session.cancel();
    this.sessions.delete(sessionId);
    return true;
  }

  async cancelAll(): Promise<void> {
    this.closed = true;
    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(active.map((session) => session.cancel()));
  }

  count(): number {
    return this.sessions.size;
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }
}
