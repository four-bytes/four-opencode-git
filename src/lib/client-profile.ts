// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Client profile for per-repo GitLab token lookup (#148).
 *
 * A repo keeps one token directory per client (`.local/claude`,
 * `.local/opencode`) so GitLab can tell which client acted and tokens revoke
 * independently. Precedence: explicit CLI flag (`--client`) > env
 * `FOUR_GIT_CLIENT` > default `opencode`. Only the two fixed names are valid;
 * the value never becomes a path.
 */

import { join } from 'node:path';

export const CLIENT_PROFILES = ['claude', 'opencode'] as const;
export type ClientProfile = (typeof CLIENT_PROFILES)[number];
export const DEFAULT_CLIENT_PROFILE: ClientProfile = 'opencode';

let explicitClientProfile: ClientProfile | undefined;

export function isClientProfile(value: string): value is ClientProfile {
  return (CLIENT_PROFILES as readonly string[]).includes(value);
}

/** Explicit profile set by the MCP CLI flag, or undefined when unset. */
export function getClientProfileOverride(): ClientProfile | undefined {
  return explicitClientProfile;
}

/**
 * Sets (or clears) the explicit CLI profile and returns the previous one so a
 * caller can restore it. This is how the MCP entry applies `--client` without
 * mutating `process.env`.
 */
export function setClientProfile(profile: ClientProfile | undefined): ClientProfile | undefined {
  const previous = explicitClientProfile;
  explicitClientProfile = profile;
  return previous;
}

export type ClientProfileResolution =
  | { ok: true; profile: ClientProfile }
  | { ok: false; message: string };

/** Resolve only from `env` (no explicit CLI override). */
export function resolveClientProfileFromEnv(
  env: Record<string, string | undefined> = process.env
): ClientProfileResolution {
  const raw = env.FOUR_GIT_CLIENT;
  if (raw === undefined || raw.trim() === '') {
    return { ok: true, profile: DEFAULT_CLIENT_PROFILE };
  }
  const value = raw.trim();
  if (isClientProfile(value)) return { ok: true, profile: value };
  return {
    ok: false,
    message: `GitLab client profile "${raw}" is invalid (FOUR_GIT_CLIENT must be claude or opencode)`,
  };
}

/** Resolve the active profile: explicit CLI flag > `FOUR_GIT_CLIENT` > default. */
export function resolveClientProfile(
  env: Record<string, string | undefined> = process.env
): ClientProfileResolution {
  if (explicitClientProfile !== undefined) {
    return { ok: true, profile: explicitClientProfile };
  }
  return resolveClientProfileFromEnv(env);
}

/** Fixed per-client token directory relative to the repo root. */
export function clientTokenDir(profile: ClientProfile): string {
  return join('.local', profile);
}
