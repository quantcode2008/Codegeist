/**
 * @file Read-only (GET) Forge actions exposed to the Release Risk Guardian Rovo agent.
 */

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { buildIssueContext, getLatestStorageKey } from './context.js';
import { fetchWithRetry } from './http.js';
import { assertUserCanViewIssue } from './jira-issue-panel.js';
import { getActiveOverride } from './overrides.js';
import { scoreReleaseRisk } from './scorer.js';
import { deriveProjectKeyFromIssueKey, getProjectSettings } from './settings.js';
import { buildJiraIssueAri, fetchPeopleContext } from './twg.js';
import { DEFAULT_LOOKBACK_DAYS, isValidIssueKey } from './types.js';

const MAX_REASON_ISSUE_KEYS = 10;

/**
 * Extracts and validates the Jira issue key from a Rovo action payload.
 *
 * @param {Object} payload
 * @returns {string}
 */
export function extractIssueKey(payload) {
  const raw = payload?.issueKey ?? payload?.context?.jira?.issueKey ?? '';
  const trimmed = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!trimmed) {
    throw new Error('Missing required issueKey input.');
  }
  if (!isValidIssueKey(trimmed)) {
    throw new Error('Invalid issueKey format. Expected a Jira issue key (for example, PROJ-123).');
  }
  return trimmed;
}

/**
 * Extracts the site cloudId from Forge's function execution context.
 *
 * @param {Object} context
 * @returns {string|null}
 */
export function extractCloudId(context) {
  const fromContexts = context?.installation?.contexts?.[0]?.cloudId;
  if (typeof fromContexts === 'string' && fromContexts.trim()) {
    return fromContexts.trim();
  }

  const installContext = context?.installContext;
  if (typeof installContext === 'string' && installContext.includes('/')) {
    const candidate = installContext.split('/').pop()?.trim();
    if (candidate) {
      return candidate;
    }
  }

  return null;
}

/**
 * Formats a stored or live assessment record into a compact Rovo-friendly payload.
 *
 * @param {import('./types.js').StoredAssessmentRecord} record
 * @param {'stored_assessment'|'live_readonly_assessment'} source
 * @returns {Object}
 */
function formatCompactRiskResponse(record, source, extra = {}) {
  return {
    issueKey: record.issueKey,
    status: record.status,
    message: record.message ?? null,
    components: record.components ?? [],
    score: record.assessment?.score ?? null,
    level: record.assessment?.level ?? null,
    reasons: (record.assessment?.reasons ?? []).map((r) => ({
      rule: r.rule,
      points: r.points,
      summary: r.summary,
      issueKeys: (r.issueKeys ?? []).slice(0, MAX_REASON_ISSUE_KEYS),
    })),
    missingSources: record.assessment?.missingSources ?? [],
    suggestedReviewers: (record.suggestedReviewers ?? []).slice(0, 3),
    checklistIssueKey: record.checklistIssueKey ?? null,
    assessedAt: record.assessedAt ?? null,
    source,
    ...extra,
  };
}

/**
 * Rovo GET action: `get-risk-assessment(issueKey)`.
 * Reads the latest stored assessment from @forge/kvs, or runs a read-only assessment if none exists.
 * Never mutates Jira (no comments or checklist creation).
 *
 * @param {Object} payload
 * @param {Object} context
 * @param {Object} [deps]
 * @returns {Promise<Object>}
 */
export async function getRiskAssessment(payload, _context, deps = {}) {
  const issueKey = extractIssueKey(payload);
  const storage = deps.storage ?? kvs;
  const requestJiraAsUser =
    deps.requestJiraAsUser ?? ((...args) => api.asUser().requestJira(...args));
  const requestConfluenceAsUser =
    deps.requestConfluenceAsUser ?? ((...args) => api.asUser().requestConfluence(...args));

  try {
    await assertUserCanViewIssue(issueKey, requestJiraAsUser);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'rovo_action_permission_error',
        action: 'get-risk-assessment',
        issueKey,
        error: error?.message || String(error),
      }),
    );
    throw error;
  }

  const stored = await storage.get(getLatestStorageKey(issueKey));
  if (stored) {
    const projectKey = stored.projectKey ?? deriveProjectKeyFromIssueKey(issueKey);
    const settings = await getProjectSettings(projectKey, storage);
    const activeOverride = await getActiveOverride(issueKey, stored, storage);
    return formatCompactRiskResponse(stored, 'stored_assessment', {
      blockThreshold: settings.blockThreshold,
      overrideActive: Boolean(activeOverride),
    });
  }

  const derivedProjectKey = deriveProjectKeyFromIssueKey(issueKey);
  const initialSettings = await getProjectSettings(derivedProjectKey, storage);
  const contextResult = await (deps.buildIssueContext ?? buildIssueContext)(issueKey, {
    lookbackDays: initialSettings.lookbackDays,
    deps: {
      requestJira: requestJiraAsUser,
      requestConfluence: requestConfluenceAsUser,
    },
  });

  const resolvedProjectKey = contextResult.meta?.projectKey ?? derivedProjectKey;
  const settings =
    resolvedProjectKey && resolvedProjectKey !== derivedProjectKey
      ? await getProjectSettings(resolvedProjectKey, storage)
      : initialSettings;

  const liveRecord =
    contextResult.status === 'cannot_assess'
      ? {
          issueKey,
          components: [],
          status: 'cannot_assess',
          message: contextResult.message,
          assessment: null,
          suggestedReviewers: [],
          checklistIssueKey: null,
          assessedAt: new Date().toISOString(),
        }
      : {
          issueKey,
          components: contextResult.context.components ?? [],
          status: 'assessed',
          message: null,
          assessment: scoreReleaseRisk(contextResult.context),
          suggestedReviewers: contextResult.meta?.suggestedReviewers ?? [],
          checklistIssueKey: null,
          assessedAt: new Date().toISOString(),
        };

  return formatCompactRiskResponse(liveRecord, 'live_readonly_assessment', {
    blockThreshold: settings.blockThreshold,
    overrideActive: false,
  });
}

/**
 * Rovo GET action: `get-people-context(issueKey)`.
 * Fetches assignee's teams, recent commenters, and linked goals from Teamwork Graph as the user.
 *
 * @param {Object} payload
 * @param {Object} context
 * @param {Object} [deps]
 * @returns {Promise<Object>}
 */
export async function getPeopleContext(payload, context, deps = {}) {
  const issueKey = extractIssueKey(payload);
  const requestJiraAsUser =
    deps.requestJiraAsUser ?? ((...args) => api.asUser().requestJira(...args));
  const requestTeamworkGraph =
    deps.requestTeamworkGraph ?? ((...args) => api.asUser().requestTeamworkGraph(...args));

  try {
    await assertUserCanViewIssue(issueKey, requestJiraAsUser);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'rovo_action_permission_error',
        action: 'get-people-context',
        issueKey,
        error: error?.message || String(error),
      }),
    );
    throw error;
  }

  let issueId = payload?.context?.jira?.issueId ?? null;
  let fallbackAssignee = null;
  let fetchedProjectKey = null;
  let jiraAssigneeError = null;

  try {
    const issueRes = await fetchWithRetry(
      () =>
        requestJiraAsUser(route`/rest/api/3/issue/${issueKey}?fields=assignee,project`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        }),
      { label: `Jira issue assignee (${issueKey})`, ...deps.retryOptions },
    );
    if (issueRes.ok) {
      const issueData = await issueRes.json();
      issueId = issueData?.id ?? issueId;
      fetchedProjectKey = issueData?.fields?.project?.key ?? null;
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

  const projectKey = fetchedProjectKey ?? deriveProjectKeyFromIssueKey(issueKey);
  let lookbackDays = DEFAULT_LOOKBACK_DAYS;
  try {
    const storage = deps.storage ?? kvs;
    const settings = await getProjectSettings(projectKey, storage);
    lookbackDays = settings.lookbackDays;
  } catch {
    lookbackDays = DEFAULT_LOOKBACK_DAYS;
  }

  const cloudId = extractCloudId(context);
  const issueWorkItemAri = buildJiraIssueAri(cloudId, issueId);

  const peopleContext = await (deps.fetchPeopleContext ?? fetchPeopleContext)({
    issueWorkItemAri,
    fallbackAssignee,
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
