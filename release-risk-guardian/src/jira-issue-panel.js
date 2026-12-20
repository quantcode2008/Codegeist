/**
 * @file Authorized Forge resolvers for the Release Risk Guardian Jira issue panel.
 */

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import Resolver from '@forge/resolver';
import { assessAndApplyActions } from './actions.js';
import { getLatestStorageKey } from './context.js';
import { fetchWithRetry } from './http.js';
import {
  checkUserIsProjectAdmin,
  getActiveOverride,
  saveIssueOverride,
} from './overrides.js';
import { deriveProjectKeyFromIssueKey, getProjectSettings } from './settings.js';
import { buildJiraIssueAri, extractCloudId, fetchPeopleContext } from './twg.js';
import { DEFAULT_LOOKBACK_DAYS, MIN_OVERRIDE_JUSTIFICATION_LENGTH } from './types.js';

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

  const response = await fetchWithRetry(
    () =>
      requestJiraAsUser(
        route`/rest/api/3/mypermissions?permissions=BROWSE_PROJECTS&issueKey=${issueKey}`,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
        },
      ),
    { label: `Jira view permission check (${issueKey})` },
  );

  if (!response.ok) {
    if (response.status === 404) {
      throw new Error(
        `Issue ${issueKey} was not found or you do not have permission to view it (HTTP 404).`,
      );
    }
    throw new Error(`Unable to verify issue permissions for ${issueKey} (HTTP ${response.status}).`);
  }

  const data = await response.json();
  const canBrowse = data?.permissions?.BROWSE_PROJECTS?.havePermission === true;
  if (!canBrowse) {
    throw new Error(`Forbidden: you do not have permission to view ${issueKey}.`);
  }
}

/**
 * Verifies that the current Jira user can write/modify on `issueKey` (`EDIT_ISSUES` or `ADD_COMMENTS`)
 * before triggering a mutating Recalculate run.
 *
 * @param {string} issueKey
 * @param {Function} [requestJiraAsUser]
 * @returns {Promise<void>}
 */
export async function assertUserCanRecalculateIssue(
  issueKey,
  requestJiraAsUser = (...args) => api.asUser().requestJira(...args),
) {
  const response = await fetchWithRetry(
    () =>
      requestJiraAsUser(
        route`/rest/api/3/mypermissions?permissions=ADD_COMMENTS,EDIT_ISSUES&issueKey=${issueKey}`,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
        },
      ),
    { label: `Jira recalculate permission check (${issueKey})` },
  );

  if (!response.ok) {
    throw new Error(
      `Unable to verify recalculate permissions for ${issueKey} (HTTP ${response.status}).`,
    );
  }

  const data = await response.json();
  const canComment = data?.permissions?.ADD_COMMENTS?.havePermission === true;
  const canEdit = data?.permissions?.EDIT_ISSUES?.havePermission === true;
  if (!canComment && !canEdit) {
    throw new Error(
      `Forbidden: you need Add Comments or Edit Issues permission on ${issueKey} to recalculate risk.`,
    );
  }
}

/**
 * Loads project settings, active override, and admin status for the panel response.
 *
 * @param {Object} params
 * @returns {Promise<Object>}
 */
async function buildPanelMetadata({
  issueKey,
  projectKey,
  record,
  storage,
  requestJiraAsUser,
}) {
  const effectiveProjectKey = record?.projectKey ?? projectKey;
  const [settings, override, isProjectAdmin] = await Promise.all([
    getProjectSettings(effectiveProjectKey, storage),
    getActiveOverride(issueKey, record, storage),
    checkUserIsProjectAdmin({ issueKey }, requestJiraAsUser).catch(() => false),
  ]);

  return {
    settings,
    override,
    isProjectAdmin,
    minJustificationLength: MIN_OVERRIDE_JUSTIFICATION_LENGTH,
  };
}

/**
 * Resolver implementation for fetching the latest stored assessment for the current issue.
 *
 * @param {Object} req
 * @param {Object} [deps]
 * @returns {Promise<Object>}
 */
export async function handleGetAssessment(req, deps = {}) {
  const issueKey = req?.context?.extension?.issue?.key;
  const projectKey =
    req?.context?.extension?.project?.key ?? deriveProjectKeyFromIssueKey(issueKey);
  const storage = deps.storage ?? kvs;

  await assertUserCanViewIssue(issueKey, deps.requestJiraAsUser);

  const record = (await storage.get(getLatestStorageKey(issueKey))) ?? null;
  const meta = await buildPanelMetadata({
    issueKey,
    projectKey,
    record,
    storage,
    requestJiraAsUser: deps.requestJiraAsUser,
  });

  return {
    issueKey,
    record,
    ...meta,
  };
}

/**
 * Resolver implementation for recalculating the release risk assessment on demand.
 * Note: a new assessment automatically cancels any previous override.
 *
 * @param {Object} req
 * @param {Object} [deps]
 * @returns {Promise<Object>}
 */
export async function handleRecalculateAssessment(req, deps = {}) {
  const issueKey = req?.context?.extension?.issue?.key;
  const projectKey =
    req?.context?.extension?.project?.key ?? deriveProjectKeyFromIssueKey(issueKey);
  const storage = deps.storage ?? kvs;

  await assertUserCanViewIssue(issueKey, deps.requestJiraAsUser);
  await assertUserCanRecalculateIssue(issueKey, deps.requestJiraAsUser);

  const runAssessment = deps.assessAndApplyActions ?? assessAndApplyActions;
  const readRequestJira =
    deps.requestJiraAsUser ?? ((...args) => api.asUser().requestJira(...args));
  const requestConfluence =
    deps.requestConfluenceAsUser ?? ((...args) => api.asUser().requestConfluence(...args));

  const assessmentOptions = deps.assessAndApplyActions
    ? deps.assessmentOptions
    : {
        ...deps.assessmentOptions,
        deps: {
          storage,
          readRequestJira,
          requestConfluence,
          ...deps.assessmentOptions?.deps,
        },
      };

  const record = await runAssessment(issueKey, assessmentOptions);
  const meta = await buildPanelMetadata({
    issueKey,
    projectKey,
    record,
    storage,
    requestJiraAsUser: deps.requestJiraAsUser,
  });

  return {
    issueKey,
    record,
    ...meta,
  };
}

/**
 * Resolver implementation for recording a project-admin gate override.
 * Enforces project admin permission and >= 15-character justification on the server.
 *
 * @param {Object} req
 * @param {Object} [deps]
 * @returns {Promise<{issueKey: string, override: import('./types.js').AssessmentOverride}>}
 */
export async function handleSubmitOverride(req, deps = {}) {
  const issueKey = req?.context?.extension?.issue?.key;
  const storage = deps.storage ?? kvs;

  await assertUserCanViewIssue(issueKey, deps.requestJiraAsUser);

  const override = await (deps.saveIssueOverride ?? saveIssueOverride)({
    issueKey,
    justification: req?.payload?.justification,
    accountId: req?.context?.accountId ?? null,
    requestJiraAsUser: deps.requestJiraAsUser,
    storage,
  });

  return {
    issueKey,
    override,
  };
}

/**
 * Resolver implementation for fetching Teamwork Graph people, team, commenter, and goal context
 * strictly as the current Jira user (`api.asUser().requestTeamworkGraph`).
 * Never runs from triggers and treats missing/failed lookups as "unavailable".
 *
 * @param {Object} req
 * @param {Object} [deps]
 * @returns {Promise<Object>}
 */
export async function handleGetPeopleContext(req, deps = {}) {
  const issueKey = req?.context?.extension?.issue?.key;
  const storage = deps.storage ?? kvs;
  const requestJiraAsUser =
    deps.requestJiraAsUser ?? ((...args) => api.asUser().requestJira(...args));
  const requestTeamworkGraph =
    deps.requestTeamworkGraph ?? ((...args) => api.asUser().requestTeamworkGraph(...args));

  await assertUserCanViewIssue(issueKey, requestJiraAsUser);

  let issueId = req?.context?.extension?.issue?.id ?? null;
  let fallbackAssignee = null;
  let issueStatus = null;
  let fetchedProjectKey = null;
  let jiraAssigneeError = null;

  try {
    const issueRes = await fetchWithRetry(
      () =>
        requestJiraAsUser(route`/rest/api/3/issue/${issueKey}?fields=assignee,project,status`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        }),
      { label: `Jira issue assignee (${issueKey})`, ...deps.retryOptions },
    );

    if (issueRes.ok) {
      const issueData = await issueRes.json();
      issueId = issueData?.id ?? issueId;
      fetchedProjectKey = issueData?.fields?.project?.key ?? null;
      issueStatus = issueData?.fields?.status?.name ?? null;
      const rawAssignee = issueData?.fields?.assignee;
      if (rawAssignee?.accountId) {
        fallbackAssignee = {
          accountId: rawAssignee.accountId,
          displayName: rawAssignee.displayName || 'Unknown user',
        };
      }
    } else {
      jiraAssigneeError = `Jira issue lookup failed (HTTP ${issueRes.status})`;
    }
  } catch (error) {
    jiraAssigneeError = error?.message || String(error);
  }

  const projectKey =
    fetchedProjectKey ??
    req?.context?.extension?.project?.key ??
    deriveProjectKeyFromIssueKey(issueKey);

  let lookbackDays = DEFAULT_LOOKBACK_DAYS;
  try {
    const settings = await getProjectSettings(projectKey, storage);
    lookbackDays = settings.lookbackDays;
  } catch {
    lookbackDays = DEFAULT_LOOKBACK_DAYS;
  }

  const cloudId = extractCloudId(req?.context);
  const issueWorkItemAri = buildJiraIssueAri(cloudId, issueId);

  const peopleContext = await (deps.fetchPeopleContext ?? fetchPeopleContext)({
    issueWorkItemAri,
    fallbackAssignee,
    issueStatus,
    jiraAssigneeError,
    sinceDuration: `P${lookbackDays}D`,
    requestTeamworkGraph,
    retryOptions: deps.retryOptions,
  });

  return {
    issueKey,
    issueStatus: peopleContext.issueStatus,
    assignee: peopleContext.assignee,
    teams: peopleContext.teams,
    recentCommenters: peopleContext.recentCommenters,
    linkedGoals: peopleContext.linkedGoals,
    missingSources: peopleContext.missingSources,
  };
}

const ResolverClass = typeof Resolver === 'function' ? Resolver : Resolver?.default;
const resolver = new ResolverClass();

resolver.define('getAssessment', (req) => handleGetAssessment(req));
resolver.define('recalculateAssessment', (req) => handleRecalculateAssessment(req));
resolver.define('submitOverride', (req) => handleSubmitOverride(req));
resolver.define('getPeopleContext', (req) => handleGetPeopleContext(req));

export const handler = resolver.getDefinitions();
