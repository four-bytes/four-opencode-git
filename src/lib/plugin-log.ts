// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * User-visible warnings through the host's logging channel. Console output
 * would break the V1 TUI, so nothing here falls back to `console.*` unless the
 * V2 adapter explicitly installs a server-side logger. Without any logger the
 * warning is dropped.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Abstraction over the two runtimes:
 * - V1: `client.app.log({ body: { service, level, message } })`
 * - V2: the server part has no `app.log`; its setup installs a logger.
 */
export type PluginLogger = (level: LogLevel, message: string) => void;

interface LogClient {
  app?: {
    log?: (opts: {
      body: { service: string; level: LogLevel; message: string };
    }) => unknown;
  };
}

let client: LogClient | undefined;
let logger: PluginLogger | undefined;
const warned = new Set<string>();

export function setPluginClient(c: unknown): void {
  client = c as LogClient | undefined;
}

export function setPluginLogger(l: PluginLogger | undefined): void {
  logger = l;
}

/** Emit `message` once per `key` for the lifetime of the process. Never throws. */
export function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  try {
    if (logger) {
      logger('warn', message);
      return;
    }
    const result = client?.app?.log?.({
      body: { service: 'four-opencode-git', level: 'warn', message },
    });
    if (result instanceof Promise) result.catch(() => {});
  } catch {
    // Logging must never take a tool down.
  }
}
