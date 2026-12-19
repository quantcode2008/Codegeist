/**
 * @file Server-verified project-admin overrides stored in @forge/kvs.
 */

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { getLatestStorageKey } from './context.js';
import { MIN_OVERRIDE_JUSTIFICATION_LENGTH } from './types.js';

export function getOverrideStorageKey(issueKey) {
  return `assessment:override:${issueKey}`;
}

/**
 * Checks whether the current Jira user has `ADMINISTER_PROJECTS` permission for the project or issue.
 * Always evaluates as the calling user (`api.asUser()`).
 *
 * @param {{projectKey?: string|null, issueKey?: string|null}} scope
 * @param {Function} [requestJiraAsUser]
 * @returns {Promise<boolean>}
 */
export async function checkUserIsProjectAdmin(
  { projectKey = null, issueKey = null },
  requestJiraAsUser = (...args) => api.asUser().requestJira(...args),
) {
  if (!projectKey && !issueKey) {
    return false;
  }

  const permissionRoute = projectKey
    ? route`/rest/api/3/mypermissions?permissions=ADMINISTER_PROJECTS&projectKey=${projectKey}`
    : route`/rest/api/3/mypermissions?permissions=ADMINISTER_PROJECTS&issueKey=${issueKey}`;

  const response = await requestJiraAsUser(permissionRoute, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    throw new Error(`Unable to verify project admin permissions (HTTP ${response.status}).`);
  }

  const data = await response.json();
  return data?.permissions?.ADMINISTER_PROJECTS?.havePermission === true;
}

/**
 * Enforces that the current user is a Jira Project Administrator on the server.
 *
 * @param {{projectKey?: string|null, issueKey?: string|null}} scope
 * @param {Function} [requestJiraAsUser]
 * @returns {Promise<void>}
 */
export async function assertUserIsProjectAdmin(scope, requestJiraAsUser) {
  const isAdmin = await checkUserIsProjectAdmin(scope, requestJiraAsUser);
  if (!isAdmin) {
    throw new Error('Forbidden: only project administrators can perform this action.');
  }
}

/**
 * Resolves the current Jira user's accountId and displayName via `/rest/api/3/myself`.
 *
 * @param {Function} [requestJiraAsUser]
 * @returns {Promise<{accountId: string|null, displayName: string|null}>}
 */
async function fetchCurrentUserProfile(
  requestJiraAsUser = (...args) => api.asUser().requestJira(...args),
) {
  try {
    const response = await requestJiraAsUser(route`/rest/api/3/myself`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      return { accountId: null, displayName: null };
    }
    const data = await response.json();
    return {
      accountId: typeof data?.accountId === 'string' ? data.accountId : null,
      displayName: typeof data?.displayName === 'string' ? data.displayName : null,
    };
  } catch {
    return { accountId: null, displayName: null };
  }
}

/**
 * Checks whether an override record is still valid for the given latest assessment record.
 *
 * @param {import('./types.js').AssessmentOverride|null|undefined} override
 * @param {import('./types.js').StoredAssessmentRecord|null|undefined} record
 * @returns {boolean}
 */
export function isOverrideValidForAssessment(override, record) {
  if (!override || typeof override !== 'object') {
    return false;
  }
  if (!record || record.status !== 'assessed' || !record.assessment) {
    return false;
  }
  if (override.assessedAt !== record.assessedAt) {
    return false;
  }
  return (
    typeof override.justification === 'string' &&
    override.justification.trim().length >= MIN_OVERRIDE_JUSTIFICATION_LENGTH
  );
}

/**
 * Reads an issue's active override if it still matches the latest assessment.
 *
 * @param {string} issueKey
 * @param {import('./types.js').StoredAssessmentRecord|null} [latestRecord]
 * @param {{get: Function}} [storage]
 * @returns {Promise<import('./types.js').AssessmentOverride|null>}
 */
export async function getActiveOverride(issueKey, latestRecord = null, storage = kvs) {
  if (!issueKey || typeof issueKey !== 'string') {
    return null;
  }
  const override = await storage.get(getOverrideStorageKey(issueKey));
  if (!override) {
    return null;
  }
  if (latestRecord && !isOverrideValidForAssessment(override, latestRecord)) {
    return null;
  }
  return override;
}

/**
 * Cancels/removes any stored override for `issueKey`. Called whenever a new assessment runs.
 *
 * @param {string} issueKey
 * @param {{delete?: Function, set: Function}} [storage]
 * @returns {Promise<void>}
 */
export async function clearIssueOverride(issueKey, storage = kvs) {
  if (!issueKey || typeof issueKey !== 'string') {
    return;
  }
  const key = getOverrideStorageKey(issueKey);
  if (typeof storage.delete === 'function') {
    await storage.delete(key);
  } else {
    await storage.set(key, null);
  }
}

/**
 * Records a server-verified project-admin override for an issue's latest assessment.
 *
 * @param {Object} params
 * @param {string} params.issueKey
 * @param {string} params.justification
 * @param {string|null} [params.accountId]
 * @param {string|null} [params.displayName]
 * @param {Function} [params.requestJiraAsUser]
 * @param {{get: Function, set: Function}} [params.storage]
 * @returns {Promise<import('./types.js').AssessmentOverride>}
 */
export async function saveIssueOverride({
  issueKey,
  justification,
  accountId = null,
  displayName = null,
  requestJiraAsUser,
  storage = kvs,
}) {
  if (!issueKey || typeof issueKey !== 'string') {
    throw new Error('Missing issueKey.');
  }

  await assertUserIsProjectAdmin({ issueKey }, requestJiraAsUser);

  const trimmedJustification = typeof justification === 'string' ? justification.trim() : '';
  if (trimmedJustification.length < MIN_OVERRIDE_JUSTIFICATION_LENGTH) {
    throw new Error(
      `Override justification must be at least ${MIN_OVERRIDE_JUSTIFICATION_LENGTH} characters.`,
    );
  }

  const latestRecord = await storage.get(getLatestStorageKey(issueKey));
  if (!latestRecord || latestRecord.status !== 'assessed' || !latestRecord.assessment) {
    throw new Error(`Cannot override ${issueKey}: no completed risk assessment exists.`);
  }

  const profile =
    displayName && accountId
      ? { accountId, displayName }
      : await fetchCurrentUserProfile(requestJiraAsUser);

  const resolvedAccountId = accountId || profile.accountId || 'unknown';
  const resolvedDisplayName = displayName || profile.displayName || resolvedAccountId;

  /** @type {import('./types.js').AssessmentOverride} */
  const overrideRecord = {
    issueKey,
    accountId: resolvedAccountId,
    displayName: resolvedDisplayName,
    overriddenAt: new Date().toISOString(),
    justification: trimmedJustification,
    score: latestRecord.assessment.score,
    level: latestRecord.assessment.level,
    assessedAt: latestRecord.assessedAt,
  };

  await storage.set(getOverrideStorageKey(issueKey), overrideRecord);
  return overrideRecord;
}
