/**
 * @file Authorized Forge resolvers for the Release Risk Guardian Jira issue panel.
 */

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import Resolver from '@forge/resolver';
import { assessAndApplyActions } from './actions.js';
import { getLatestStorageKey } from './context.js';

/**
 * Verifies that the current Jira user has `BROWSE_PROJECTS` permission on `issueKey`.
 * Must be called before returning or mutating issue assessment data in any resolver.
 *
 * @param {string} issueKey
 * @param {Function} [requestJiraAsUser]
 * @returns {Promise<void>}
 */
export async function assertUserCanViewIssue(
  issueKey,
  requestJiraAsUser = (...args) => api.asUser().requestJira(...args),
) {
  if (!issueKey || typeof issueKey !== 'string') {
    throw new Error('Missing issue key in panel context.');
  }

  const response = await requestJiraAsUser(
    route`/rest/api/3/mypermissions?permissions=BROWSE_PROJECTS&issueKey=${issueKey}`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    },
  );

  if (!response.ok) {
    throw new Error(`Unable to verify issue permissions (HTTP ${response.status}).`);
  }

  const data = await response.json();
  const canBrowse = data?.permissions?.BROWSE_PROJECTS?.havePermission === true;
  if (!canBrowse) {
    throw new Error(`Forbidden: you do not have permission to view ${issueKey}.`);
  }
}

/**
 * Resolver implementation for fetching the latest stored assessment for the current issue.
 *
 * @param {Object} req
 * @param {Object} [deps]
 * @returns {Promise<{issueKey: string, record: import('./types.js').StoredAssessmentRecord|null}>}
 */
export async function handleGetAssessment(req, deps = {}) {
  const issueKey = req?.context?.extension?.issue?.key;
  const storage = deps.storage ?? kvs;

  await assertUserCanViewIssue(issueKey, deps.requestJiraAsUser);

  const record = await storage.get(getLatestStorageKey(issueKey));
  return {
    issueKey,
    record: record ?? null,
  };
}

/**
 * Resolver implementation for recalculating the release risk assessment on demand.
 *
 * @param {Object} req
 * @param {Object} [deps]
 * @returns {Promise<{issueKey: string, record: import('./types.js').StoredAssessmentRecord}>}
 */
export async function handleRecalculateAssessment(req, deps = {}) {
  const issueKey = req?.context?.extension?.issue?.key;

  await assertUserCanViewIssue(issueKey, deps.requestJiraAsUser);

  const runAssessment = deps.assessAndApplyActions ?? assessAndApplyActions;
  const record = await runAssessment(issueKey, deps.assessmentOptions);
  return {
    issueKey,
    record,
  };
}

const ResolverClass = typeof Resolver === 'function' ? Resolver : Resolver?.default;
const resolver = new ResolverClass();

resolver.define('getAssessment', (req) => handleGetAssessment(req));
resolver.define('recalculateAssessment', (req) => handleRecalculateAssessment(req));

export const handler = resolver.getDefinitions();
