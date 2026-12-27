import type { AgyRunner } from "../cli/agy-runner.js";
import type { WarmServerManager } from "../cli/warm-server.js";
import type { GatewayStore } from "../store/db.js";
import type { ConcurrencyTracker } from "./concurrency.js";
import type { LoginManager } from "./login-manager.js";
import type { UsagePoller } from "./poller.js";
import type { AccountRefresher } from "./refresher.js";
import type { SessionBridge } from "./session-bridge.js";

export interface GatewayConfig {
  readonly host: string;
  readonly port: number;
  readonly allowNonLoopback: boolean;
  readonly authToken: string | null;
  readonly gatewayHome: string;
  readonly accountsRoot: string;
  readonly hostHome: string;
  readonly webDir: string;
  readonly dbPath: string;
  readonly startedAtMs: number;
}

export interface GatewayContext {
  readonly config: GatewayConfig;
  readonly store: GatewayStore;
  readonly runner: AgyRunner;
  readonly tracker: ConcurrencyTracker;
  readonly logins: LoginManager;
  readonly refresher: AccountRefresher;
  readonly poller: UsagePoller;
  readonly sessions: SessionBridge;
  readonly warm: WarmServerManager;
  readonly cooldownStreaks: Map<string, number>;
  readonly clock: () => number;
}
