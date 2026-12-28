#!/usr/bin/env node
import { redactedErrorMessage } from "../core/redact.js";
import { APP_VERSION, DEFAULT_PORT, LOOPBACK_HOST } from "../core/types.js";
import { parseTerminalArgs, terminalText, USAGE } from "../cli/terminal-core.js";
import type { Gateway } from "./app.js";

const MAX_PORT = 65_535;
// Exceeds the worst-case cleanup budget: poller probe (10s + 20s) + login kill (1.5s) + server drain (3s).
const SHUTDOWN_FORCE_MS = 45_000;

function parsePort(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim().length === 0) {
    return DEFAULT_PORT;
  }
  if (!/^[0-9]+$/u.test(raw.trim())) {
    return null;
  }
  const port = Number.parseInt(raw.trim(), 10);
  return port >= 0 && port <= MAX_PORT ? port : null;
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

async function createFromEnvironment(): Promise<Gateway | null> {
  const port = parsePort(process.env.AGY_GATEWAY_PORT);
  if (port === null) {
    console.error(`[agy-gateway] AGY_GATEWAY_PORT must be an integer between 0 and ${MAX_PORT}.`);
    return null;
  }
  const host = process.env.AGY_GATEWAY_HOST?.trim() || LOOPBACK_HOST;
  const allowNonLoopback = process.env.AGY_GATEWAY_ALLOW_NON_LOOPBACK === "1";
  const authToken = process.env.AGY_GATEWAY_AUTH_TOKEN?.trim() || undefined;
  const gatewayHome = process.env.AGY_GATEWAY_HOME?.trim() || undefined;
  const dbPath = process.env.AGY_GATEWAY_DB_PATH?.trim() || undefined;
  try {
    const { createGateway } = await import("./app.js");
    return createGateway({ host, port, allowNonLoopback, authToken, gatewayHome, dbPath, startPoller: true });
  } catch (error) {
    console.error(`[agy-gateway] failed to initialize: ${redactedErrorMessage(error, 400)}`);
    return null;
  }
}

async function serve(): Promise<void> {
  const gateway = await createFromEnvironment();
  if (gateway === null) {
    process.exit(1);
  }
  const address = await gateway.listen().catch((error: unknown) => {
    console.error(`[agy-gateway] failed to listen: ${redactedErrorMessage(error, 400)}`);
    return null;
  });
  if (address === null) {
    await gateway.close();
    process.exit(1);
  }
  const baseUrl = `http://${formatHostForUrl(gateway.context.config.host)}:${address.port}`;
  console.log(`[agy-gateway] v${APP_VERSION} listening on ${baseUrl}`);
  console.log(`[agy-gateway] agy binary: ${gateway.context.runner.binary}`);
  console.log(`[agy-gateway] database: ${gateway.context.store.dbPath}`);
  console.log(`[agy-gateway] OpenAI-compatible endpoint: ${baseUrl}/v1`);

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[agy-gateway] ${signal} received, shutting down...`);
    const forced = setTimeout(() => {
      console.error("[agy-gateway] shutdown timed out.");
      process.exit(1);
    }, SHUTDOWN_FORCE_MS);
    forced.unref();
    void gateway
      .close()
      .then(() => {
        clearTimeout(forced);
        process.exit(0);
      })
      .catch((error: unknown) => {
        console.error(`[agy-gateway] shutdown error: ${redactedErrorMessage(error, 300)}`);
        process.exit(1);
      });
  };
  process.on("SIGINT", () => {
    shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    shutdown("SIGTERM");
  });
}

try {
  const options = parseTerminalArgs(process.argv.slice(2));
  if (options.version) {
    console.log(`agy-gateway ${APP_VERSION}`);
  } else if (options.help) {
    console.log(USAGE);
  } else if (options.command === "serve") {
    await serve();
  } else {
    const { runTerminal } = await import("../cli/terminal.js");
    process.exitCode = await runTerminal(options);
  }
} catch (error) {
  console.error(`[agy-gateway] ${terminalText(redactedErrorMessage(error, 400))}`);
  process.exitCode = 1;
}
