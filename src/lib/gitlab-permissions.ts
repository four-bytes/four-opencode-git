// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * GitLab merge permission on protected branches (#154): map GitLab access
 * levels to human role names and compare the token's role with the target
 * branch's `merge_access_levels`. Pure helpers plus one API lookup through
 * `gitlabApi`, shared by `forge_pr_merge` and `forge_pr_status`.
 */

import { gitlabApi, type GitLabConfig } from './gitlab-utils';

/** GitLab access level → human role name. */
const ROLE_NAMES: Record<number, string> = {
  0: 'No one',
  10: 'Guest',
  20: 'Reporter',
  30: 'Developer',
  40: 'Maintainer',
  50: 'Owner',
};

/** Same roles in plural form for "allowed to merge: …". */
const ALLOWED_ROLE_NAMES: Record<number, string> = {
  0: 'No one',
  10: 'Guests',
  20: 'Reporters',
  30: 'Developers',
  40: 'Maintainers',
  50: 'Owners',
};

export interface GitlabMergeAccess {
  /** Target branch of the MR, null when the MR did not name one. */
  branch: string | null;
  /** Token role from `permissions.project_access` / `group_access`, highest. */
  roleLevel: number | null;
  /** null when the protected-branch lookup failed for a reason other than 404. */
  protectedBranch: boolean | null;
  /** `merge_access_levels` of the protected branch, sorted ascending. */
  allowedLevels: number[] | null;
}

/** Human role name for a GitLab access level. Pure. */
export function gitlabRoleName(level: number | null | undefined): string {
  if (typeof level !== 'number' || !Number.isFinite(level)) return 'unknown';
  return ROLE_NAMES[level] ?? `level ${level}`;
}

/** Human role names for allowed merge levels. Pure. */
export function formatGitlabAllowedRoleNames(levels: readonly number[]): string {
  const names = [...new Set(levels)]
    .sort((a, b) => a - b)
    .map((level) => ALLOWED_ROLE_NAMES[level] ?? gitlabRoleName(level));
  const unique = [...new Set(names)];
  return unique.length > 0 ? unique.join(', ') : 'unknown';
}

/** Highest access level of the token's project and group membership. Pure. */
export function gitlabTokenAccessLevel(project: any): number | null {
  const levels = [
    project?.permissions?.project_access?.access_level,
    project?.permissions?.group_access?.access_level,
  ].filter((level): level is number => typeof level === 'number' && Number.isFinite(level));
  return levels.length > 0 ? Math.max(...levels) : null;
}

/** Sorted unique numeric `merge_access_levels` of a protected branch. Pure. */
export function gitlabProtectedMergeLevels(protectedBranch: any): number[] | null {
  const raw = protectedBranch?.merge_access_levels;
  if (!Array.isArray(raw)) return null;
  const levels = raw
    .map((entry: any) => entry?.access_level)
    .filter((level: unknown): level is number => typeof level === 'number' && Number.isFinite(level));
  if (levels.length === 0) return null;
  return [...new Set<number>(levels)].sort((a, b) => a - b);
}

/**
 * Whether the token may merge into the target branch: true/false when the
 * protection and role are known, null when they are not. Pure.
 */
export function gitlabMayMerge(access: GitlabMergeAccess): boolean | null {
  if (access.protectedBranch === false) return true;
  if (access.protectedBranch !== true) return null;
  if (access.roleLevel === null || !access.allowedLevels || access.allowedLevels.length === 0) {
    return null;
  }
  const allowed = access.allowedLevels.filter((level) => level > 0);
  // An access level of 0 means "No one" may merge.
  if (allowed.length === 0) return false;
  return access.roleLevel >= Math.min(...allowed);
}

/** Pre-merge refusal when the token role is below the protected branch's merge access. Pure. */
export function gitlabMergeAccessRefusal(n: number, access: GitlabMergeAccess): string | null {
  if (gitlabMayMerge(access) !== false) return null;
  return formatGitlabProtectedMergeRefusal(n, access);
}

export function formatGitlabProtectedMergeRefusal(n: number, access: GitlabMergeAccess): string {
  const role = gitlabRoleName(access.roleLevel);
  const branch = access.branch ?? 'target branch';
  const allowed = formatGitlabAllowedRoleNames(access.allowedLevels ?? []);
  return `✗ MR !${n} not merged: the token (role ${role}) may not merge into protected branch "${branch}" (allowed to merge: ${allowed}). Change Settings → Repository → Protected branches or use a Maintainer token.`;
}

/** Status line: `can merge: yes|no (<role> vs. allowed to merge: <allowed|not protected>)`. Pure. */
export function formatGitlabMergeAccessLine(access: GitlabMergeAccess): string {
  const decision = gitlabMayMerge(access);
  const can = decision === true ? 'yes' : decision === false ? 'no' : 'unknown';
  const role = access.roleLevel !== null ? gitlabRoleName(access.roleLevel) : 'unknown';
  const allowed =
    access.protectedBranch === false
      ? 'not protected'
      : access.allowedLevels && access.allowedLevels.length > 0
        ? formatGitlabAllowedRoleNames(access.allowedLevels)
        : 'unknown';
  return `can merge: ${can} (${role} vs. allowed to merge: ${allowed})`;
}

/** Fallback explanation for a 401/403 from the merge endpoint itself. Pure. */
export function formatGitlabMergePermissionFailure(
  n: number,
  status: number,
  access?: GitlabMergeAccess | null
): string {
  if (access) {
    const refusal = gitlabMergeAccessRefusal(n, access);
    if (refusal) return refusal;
  }
  const role = access?.roleLevel != null ? ` (role ${gitlabRoleName(access.roleLevel)})` : '';
  const branchHint = access?.branch ? ` "${access.branch}"` : '';
  if (access?.protectedBranch === false) {
    return `✗ MR !${n} not merged: GitLab refused the merge (HTTP ${status}) — the token${role} may not merge into ${branchHint || 'the target branch'}. Change Settings → Repository → Protected branches or use a Maintainer token.`;
  }
  const allowed =
    access?.allowedLevels && access.allowedLevels.length > 0
      ? ` (allowed to merge: ${formatGitlabAllowedRoleNames(access.allowedLevels)})`
      : '';
  return `✗ MR !${n} not merged: GitLab refused the merge (HTTP ${status}) — the token${role} may not merge into the protected target branch${branchHint}${allowed}. Change Settings → Repository → Protected branches or use a Maintainer token.`;
}

/** Read the token role and the target branch's protection through the API. */
export async function fetchGitlabMergeAccess(
  encodedProject: string,
  branch: string | null | undefined,
  projectData: any,
  config: GitLabConfig
): Promise<GitlabMergeAccess> {
  const roleLevel = gitlabTokenAccessLevel(projectData);
  const branchName = typeof branch === 'string' && branch.trim() !== '' ? branch.trim() : null;
  if (!branchName) {
    return { branch: null, roleLevel, protectedBranch: null, allowedLevels: null };
  }

  const result = await gitlabApi(
    `projects/${encodedProject}/protected_branches/${encodeURIComponent(branchName)}`,
    config
  );
  if (result.ok) {
    return {
      branch: branchName,
      roleLevel,
      protectedBranch: true,
      allowedLevels: gitlabProtectedMergeLevels(result.data),
    };
  }
  if (result.status === 404) {
    return { branch: branchName, roleLevel, protectedBranch: false, allowedLevels: null };
  }
  return { branch: branchName, roleLevel, protectedBranch: null, allowedLevels: null };
}
