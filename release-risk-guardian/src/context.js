/**
 * @file Builds release-risk Context from Jira & Confluence REST APIs and persists assessments in @forge/kvs.
 */

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { fetchWithRetry } from './http.js';
import { clearIssueOverride } from './overrides.js';
import { scoreReleaseRisk } from './scorer.js';
import { deriveProjectKeyFromIssueKey, getProjectSettings } from './settings.js';
import {
  createUnavailableContext,
  DEFAULT_LOOKBACK_DAYS,
  MAX_HISTORY_ENTRIES,
  MAX_REVIEWER_SUGGESTIONS,
  SOURCE_STATUS,
} from './types.js';

const MAX_JQL_PAGES = 10;
const MAX_COMPONENT_CONCURRENCY = 3;

/**
 * Maps items through an async worker with bounded concurrency to avoid rate-limit bursts.
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<PromiseSettledResult<R>[]>}
 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runNext() {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      try {
        const value = await worker(items[current], current);
        results[current] = { status: 'fulfilled', value };
      } catch (reason) {
        results[current] = { status: 'rejected', reason };
      }
    }
  }

  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runNext()));
  return results;
}

/**
 * Escapes and wraps a string literal for JQL/CQL queries.
 *
 * @param {string} value
 * @returns {string}
 */
export function quoteQueryLiteral(value) {
  const escaped = String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/**
 * Extracts a Jira site origin from a REST `self` URL when it points to the site host.
 *
 * @param {string|null|undefined} selfUrl
 * @returns {string|null}
 */
export function extractSiteBaseUrl(selfUrl) {
  if (!selfUrl || typeof selfUrl !== 'string') {
    return null;
  }
  try {
    const parsed = new URL(selfUrl);
    if (parsed.hostname === 'api.atlassian.com') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Extracts unresolved blocking links (where this issue is blocked by another issue).
 *
 * @param {Array<Object>} issueLinks
 * @param {string} seedIssueKey
 * @returns {import('./types.js').IssueReference[]}
 */
export function extractUnresolvedBlockingLinks(issueLinks, seedIssueKey) {
  if (!Array.isArray(issueLinks)) {
    return [];
  }

  const seen = new Set();
  const blockers = [];

  for (const link of issueLinks) {
    const typeName = link?.type?.name?.toLowerCase();
    const inwardLabel = link?.type?.inward?.toLowerCase();
    const isBlockingType = typeName === 'blocks' || inwardLabel === 'is blocked by';

    if (!isBlockingType || !link?.inwardIssue?.key) {
      continue;
    }

    const blocker = link.inwardIssue;
    if (blocker.key === seedIssueKey || seen.has(blocker.key)) {
      continue;
    }

    const statusCategoryKey = blocker.fields?.status?.statusCategory?.key;
    const isResolved =
      typeof statusCategoryKey === 'string'
        ? statusCategoryKey === 'done'
        : Boolean(blocker.fields?.resolution);

    if (isResolved) {
      continue;
    }

    seen.add(blocker.key);
    blockers.push({
      key: blocker.key,
      ...(blocker.fields?.summary ? { summary: blocker.fields.summary } : {}),
    });
  }

  return blockers;
}

/**
 * Reads an HTTP error body safely for diagnostics without crashing.
 *
 * @param {Response} response
 * @returns {Promise<string>}
 */
async function readErrorMessage(response) {
  const statusInfo = `HTTP ${response.status}`;
  try {
    const text = await response.text();
    return text ? `${statusInfo}: ${text.slice(0, 200)}` : statusInfo;
  } catch {
    return statusInfo;
  }
}

/**
 * Paginates through Jira's enhanced JQL search endpoint (`POST /rest/api/3/search/jql`).
 *
 * @param {Object} params
 * @param {Function} params.requestJira
 * @param {string} params.jql
 * @param {string} params.excludeIssueKey
 * @param {number} [params.maxResults]
 * @returns {Promise<import('./types.js').IssueReference[]>}
 */
export async function searchIssuesByJql({
  requestJira,
  jql,
  excludeIssueKey,
  maxResults = 50,
  retryOptions = {},
}) {
  const items = [];
  const seenKeys = new Set();
  const seenTokens = new Set();
  let nextPageToken;

  for (let page = 0; page < MAX_JQL_PAGES; page += 1) {
    const payload = {
      jql,
      maxResults,
      fields: ['summary', 'status', 'priority', 'issuetype', 'assignee', 'resolution'],
      ...(nextPageToken ? { nextPageToken } : {}),
    };

    const response = await fetchWithRetry(
      () =>
        requestJira(route`/rest/api/3/search/jql`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        }),
      { label: 'Jira JQL search', ...retryOptions },
    );

    if (!response.ok) {
      throw new Error(`Jira JQL search failed (${await readErrorMessage(response)})`);
    }

    const data = await response.json();
    const issues = Array.isArray(data?.issues) ? data.issues : [];

    for (const issue of issues) {
      if (!issue?.key || issue.key === excludeIssueKey || seenKeys.has(issue.key)) {
        continue;
      }
      seenKeys.add(issue.key);
      const statusCategoryKey = issue.fields?.status?.statusCategory?.key;
      const isResolved =
        typeof statusCategoryKey === 'string'
          ? statusCategoryKey === 'done'
          : Boolean(issue.fields?.resolution);
      const rawAssignee = issue.fields?.assignee;
      const assignee = rawAssignee?.accountId
        ? {
            accountId: rawAssignee.accountId,
            displayName: rawAssignee.displayName || 'Unknown user',
          }
        : null;

      items.push({
        key: issue.key,
        ...(issue.fields?.summary ? { summary: issue.fields.summary } : {}),
        ...(assignee ? { assignee } : {}),
        isResolved,
      });
    }

    const token = data?.nextPageToken;
    if (!token || seenTokens.has(token)) {
      break;
    }
    seenTokens.add(token);
    nextPageToken = token;
  }

  return items;
}

/**
 * Fetches Jira component leads for each component with an `id`, returning both leads and any errors.
 *
 * @param {Object} params
 * @param {Function} params.requestJira
 * @param {Array<{id?: string, name?: string}>} params.componentRefs
 * @param {Object} [params.retryOptions]
 * @returns {Promise<{leads: import('./types.js').SuggestedReviewer[], warnings: string[]}>}
 */
export async function fetchComponentLeadsWithStatus({
  requestJira,
  componentRefs,
  retryOptions = {},
}) {
  const validRefs = componentRefs.filter((c) => c?.id && c?.name);
  if (validRefs.length === 0) {
    return { leads: [], warnings: [] };
  }

  const outcomes = await mapWithConcurrency(
    validRefs,
    MAX_COMPONENT_CONCURRENCY,
    async (comp) => {
      const response = await fetchWithRetry(
        () =>
          requestJira(route`/rest/api/3/component/${comp.id}`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
          }),
        { label: `Jira component ${comp.id}`, ...retryOptions },
      );
      if (!response.ok) {
        throw new Error(
          `Component lead lookup failed for "${comp.name}" (${await readErrorMessage(response)})`,
        );
      }
      const data = await response.json();
      if (!data?.lead?.accountId) {
        return null;
      }
      return {
        accountId: data.lead.accountId,
        displayName: data.lead.displayName || 'Component Lead',
        reason: `Component lead for "${comp.name}"`,
      };
    },
  );

  const leads = [];
  const warnings = [];
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled' && outcome.value) {
      leads.push(outcome.value);
    } else if (outcome.status === 'rejected') {
      warnings.push(outcome.reason?.message || String(outcome.reason));
    }
  }
  return { leads, warnings };
}

/**
 * Fetches Jira component leads for each component with an `id`.
 *
 * @param {Object} params
 * @param {Function} params.requestJira
 * @param {Array<{id?: string, name?: string}>} params.componentRefs
 * @param {Object} [params.retryOptions]
 * @returns {Promise<import('./types.js').SuggestedReviewer[]>}
 */
export async function fetchComponentLeads({ requestJira, componentRefs, retryOptions = {} }) {
  const { leads } = await fetchComponentLeadsWithStatus({
    requestJira,
    componentRefs,
    retryOptions,
  });
  return leads;
}

/**
 * Suggests up to 3 deduplicated reviewers from component leads and people who resolved recent incidents.
 * Suggestion only — callers must never auto-assign these users.
 *
 * @param {Object} params
 * @param {import('./types.js').SuggestedReviewer[]} [params.componentLeads]
 * @param {import('./types.js').IssueReference[]} [params.incidents]
 * @param {number} [params.limit]
 * @returns {import('./types.js').SuggestedReviewer[]}
 */
export function buildSuggestedReviewers({
  componentLeads = [],
  incidents = [],
  limit = MAX_REVIEWER_SUGGESTIONS,
}) {
  const byAccountId = new Map();

  for (const lead of componentLeads) {
    if (!lead?.accountId || byAccountId.has(lead.accountId)) {
      continue;
    }
    byAccountId.set(lead.accountId, {
      accountId: lead.accountId,
      displayName: lead.displayName,
      reason: lead.reason,
    });
  }

  for (const incident of incidents) {
    if (!incident?.isResolved || !incident?.assignee?.accountId) {
      continue;
    }
    const { accountId, displayName } = incident.assignee;
    const reasonText = `Resolved recent incident ${incident.key}`;
    if (!byAccountId.has(accountId)) {
      byAccountId.set(accountId, {
        accountId,
        displayName,
        reason: reasonText,
      });
    } else {
      const existing = byAccountId.get(accountId);
      if (!existing.reason.includes(incident.key)) {
        existing.reason = `${existing.reason}; ${reasonText}`;
      }
    }
  }

  return Array.from(byAccountId.values()).slice(0, limit);
}

/**
 * Fetches Jira site baseUrl when `self` did not expose the site origin directly.
 *
 * @param {Function} requestJira
 * @returns {Promise<string|null>}
 */
async function fetchSiteBaseUrl(requestJira, retryOptions = {}) {
  try {
    const response = await fetchWithRetry(
      () =>
        requestJira(route`/rest/api/3/serverInfo`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        }),
      { label: 'Jira serverInfo', ...retryOptions },
    );
    if (!response.ok) {
      return null;
    }
    const data = await response.json();
    return typeof data?.baseUrl === 'string' ? data.baseUrl.replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

/**
 * Checks Confluence via CQL for runbook pages matching each component.
 * A runbook matches when a Confluence page carries both the "runbook" label and the component name.
 *
 * @param {Object} params
 * @param {Function} params.requestConfluence
 * @param {string[]} params.components
 * @param {Object} [params.retryOptions]
 * @returns {Promise<import('./types.js').RunbookSignalSource>}
 */
export async function checkRunbooksPerComponent({
  requestConfluence,
  components,
  retryOptions = {},
}) {
  const results = await mapWithConcurrency(
    components,
    MAX_COMPONENT_CONCURRENCY,
    async (componentName) => {
      const cql = `type = page AND label = "runbook" AND label = ${quoteQueryLiteral(componentName)}`;
      const response = await fetchWithRetry(
        () =>
          requestConfluence(route`/wiki/rest/api/search?cql=${cql}&limit=1`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
          }),
        { label: `Confluence runbook search (${componentName})`, ...retryOptions },
      );

      if (!response.ok) {
        throw new Error(
          `Confluence search for "${componentName}" failed (${await readErrorMessage(response)})`,
        );
      }

      const data = await response.json();
      const matches = Array.isArray(data?.results) ? data.results : [];
      return {
        componentName,
        found: matches.length > 0,
      };
    },
  );

  const errors = [];
  const missingComponents = [];

  for (const outcome of results) {
    if (outcome.status === 'rejected') {
      errors.push(outcome.reason?.message || String(outcome.reason));
    } else if (!outcome.value.found) {
      missingComponents.push(outcome.value.componentName);
    }
  }

  if (errors.length > 0) {
    return {
      status: SOURCE_STATUS.UNAVAILABLE,
      exists: null,
      component: components.join(', '),
      error: errors.join('; '),
    };
  }

  if (missingComponents.length > 0) {
    return {
      status: SOURCE_STATUS.AVAILABLE,
      exists: false,
      component: missingComponents.join(', '),
    };
  }

  return {
    status: SOURCE_STATUS.AVAILABLE,
    exists: true,
    component: components.join(', '),
  };
}

/**
 * Builds the three JQL queries needed for a component-scoped release risk check.
 *
 * @param {Object} params
 * @param {string} params.issueKey
 * @param {string|null} [params.projectKey]
 * @param {string[]} params.components
 * @param {number} [params.lookbackDays]
 * @returns {{incidentsJql: string, openHighBugsJql: string, inProgressItemsJql: string}}
 */
export function buildSignalJqlQueries({
  issueKey,
  projectKey,
  components,
  lookbackDays = DEFAULT_LOOKBACK_DAYS,
}) {
  const componentList = components.map(quoteQueryLiteral).join(', ');
  const projectClause = projectKey ? `project = ${quoteQueryLiteral(projectKey)} AND ` : '';
  const componentClause = `component in (${componentList})`;
  const excludeSeedClause = `key != ${quoteQueryLiteral(issueKey)}`;

  return {
    incidentsJql: `${projectClause}issuetype = Bug AND labels = "incident" AND created >= "-${lookbackDays}d" AND ${componentClause} AND ${excludeSeedClause}`,
    openHighBugsJql: `${projectClause}issuetype = Bug AND statusCategory != Done AND priority in (High, Highest) AND (labels is EMPTY OR labels != "incident") AND ${componentClause} AND ${excludeSeedClause}`,
    inProgressItemsJql: `${projectClause}issuetype != Bug AND statusCategory = "In Progress" AND ${componentClause} AND ${excludeSeedClause}`,
  };
}

/**
 * Converts a settled issue-search promise into an IssueSignalSource.
 *
 * @param {PromiseSettledResult<import('./types.js').IssueReference[]>} settled
 * @returns {import('./types.js').IssueSignalSource}
 */
function toIssueSignalSource(settled) {
  if (settled.status === 'fulfilled') {
    return {
      status: SOURCE_STATUS.AVAILABLE,
      items: settled.value,
    };
  }

  return {
    status: SOURCE_STATUS.UNAVAILABLE,
    items: [],
    error: settled.reason?.message || String(settled.reason),
  };
}

/**
 * Fetches Jira components, blocking links, JQL signals, component leads, and Confluence runbooks in parallel.
 *
 * @param {string} issueKey
 * @param {Object} [options]
 * @param {number} [options.lookbackDays]
 * @param {{requestJira?: Function, requestConfluence?: Function}} [options.deps]
 * @returns {Promise<{status: 'assessed', context: import('./types.js').Context, meta: Object}|{status: 'cannot_assess', message: string, issueKey: string, components: string[], meta: Object}>}
 */
export async function buildIssueContext(issueKey, options = {}) {
  if (!issueKey || typeof issueKey !== 'string') {
    throw new Error('issueKey must be a non-empty string');
  }

  const lookbackDays = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
  const retryOptions = options.retryOptions ?? {};
  const requestJira = options.deps?.requestJira ?? ((...args) => api.asApp().requestJira(...args));
  const requestConfluence =
    options.deps?.requestConfluence ?? ((...args) => api.asApp().requestConfluence(...args));

  let issueData;
  try {
    const issueRes = await fetchWithRetry(
      () =>
        requestJira(route`/rest/api/3/issue/${issueKey}?fields=components,issuelinks,project`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        }),
      { label: `Jira issue ${issueKey}`, ...retryOptions },
    );

    if (!issueRes.ok) {
      throw new Error(`Failed to read issue ${issueKey} (${await readErrorMessage(issueRes)})`);
    }

    issueData = await issueRes.json();
  } catch (error) {
    return {
      status: 'assessed',
      context: createUnavailableContext({
        issueKey,
        reason: error?.message || String(error),
      }),
      meta: {
        projectKey: null,
        siteBaseUrl: null,
        existingLinks: [],
        suggestedReviewers: [],
        componentLeadWarnings: [],
      },
    };
  }

  const rawComponents = Array.isArray(issueData?.fields?.components)
    ? issueData.fields.components
    : [];
  const components = rawComponents.map((c) => c?.name).filter(Boolean);
  const directBaseUrl = extractSiteBaseUrl(issueData?.self);

  if (components.length === 0) {
    return {
      status: 'cannot_assess',
      message: 'cannot assess: no component',
      issueKey,
      components: [],
      meta: {
        projectKey: issueData?.fields?.project?.key ?? null,
        siteBaseUrl: directBaseUrl,
        existingLinks: Array.isArray(issueData?.fields?.issuelinks)
          ? issueData.fields.issuelinks
          : [],
        suggestedReviewers: [],
      },
    };
  }

  const projectKey = issueData?.fields?.project?.key ?? null;
  const existingLinks = Array.isArray(issueData?.fields?.issuelinks)
    ? issueData.fields.issuelinks
    : [];
  const blockingLinks = extractUnresolvedBlockingLinks(existingLinks, issueKey);
  const { incidentsJql, openHighBugsJql, inProgressItemsJql } = buildSignalJqlQueries({
    issueKey,
    projectKey,
    components,
    lookbackDays,
  });

  const [
    incidentsOutcome,
    highBugsOutcome,
    inProgressOutcome,
    runbookOutcome,
    componentLeadsOutcome,
    serverUrlOutcome,
  ] = await Promise.allSettled([
    searchIssuesByJql({
      requestJira,
      jql: incidentsJql,
      excludeIssueKey: issueKey,
      retryOptions,
    }),
    searchIssuesByJql({
      requestJira,
      jql: openHighBugsJql,
      excludeIssueKey: issueKey,
      retryOptions,
    }),
    searchIssuesByJql({
      requestJira,
      jql: inProgressItemsJql,
      excludeIssueKey: issueKey,
      retryOptions,
    }),
    checkRunbooksPerComponent({ requestConfluence, components, retryOptions }),
    fetchComponentLeadsWithStatus({
      requestJira,
      componentRefs: rawComponents,
      retryOptions,
    }),
    directBaseUrl ? Promise.resolve(directBaseUrl) : fetchSiteBaseUrl(requestJira, retryOptions),
  ]);

  const incidentsSource = toIssueSignalSource(incidentsOutcome);
  const componentLeadsResult =
    componentLeadsOutcome.status === 'fulfilled'
      ? componentLeadsOutcome.value
      : {
          leads: [],
          warnings: [componentLeadsOutcome.reason?.message || String(componentLeadsOutcome.reason)],
        };
  const suggestedReviewers = buildSuggestedReviewers({
    componentLeads: componentLeadsResult.leads,
    incidents: incidentsSource.status === SOURCE_STATUS.AVAILABLE ? incidentsSource.items : [],
  });

  const runbook =
    runbookOutcome.status === 'fulfilled'
      ? runbookOutcome.value
      : {
          status: SOURCE_STATUS.UNAVAILABLE,
          exists: null,
          component: components.join(', '),
          error: runbookOutcome.reason?.message || String(runbookOutcome.reason),
        };

  const siteBaseUrl =
    serverUrlOutcome.status === 'fulfilled' ? serverUrlOutcome.value : directBaseUrl;

  return {
    status: 'assessed',
    context: {
      issueKey,
      component: components[0],
      components,
      incidents: incidentsSource,
      openHighBugs: toIssueSignalSource(highBugsOutcome),
      inProgressItems: toIssueSignalSource(inProgressOutcome),
      blockingLinks: {
        status: SOURCE_STATUS.AVAILABLE,
        items: blockingLinks,
      },
      runbook,
    },
    meta: {
      projectKey,
      siteBaseUrl,
      existingLinks,
      suggestedReviewers,
      componentLeadWarnings: componentLeadsResult.warnings,
    },
  };
}

/**
 * Returns the KVS key for an issue's latest assessment.
 *
 * @param {string} issueKey
 * @returns {string}
 */
export function getLatestStorageKey(issueKey) {
  return `assessment:latest:${issueKey}`;
}

/**
 * Returns the KVS key for an issue's assessment history list.
 *
 * @param {string} issueKey
 * @returns {string}
 */
export function getHistoryStorageKey(issueKey) {
  return `assessment:history:${issueKey}`;
}

/**
 * Saves the latest assessment and prepends it to a capped per-issue history list in @forge/kvs.
 *
 * @param {import('./types.js').StoredAssessmentRecord} record
 * @param {{get: Function, set: Function}} [storage]
 * @returns {Promise<import('./types.js').StoredAssessmentRecord>}
 */
export async function saveIssueAssessment(record, storage = kvs) {
  const latestKey = getLatestStorageKey(record.issueKey);
  const historyKey = getHistoryStorageKey(record.issueKey);

  const existingHistory = await storage.get(historyKey);
  const history = Array.isArray(existingHistory) ? existingHistory : [];
  const nextHistory = [record, ...history].slice(0, MAX_HISTORY_ENTRIES);

  await Promise.all([storage.set(latestKey, record), storage.set(historyKey, nextHistory)]);

  return record;
}

/**
 * Runs context fetch, deterministic scoring, and KVS persistence (without comment/task actions).
 *
 * @param {string} issueKey
 * @param {Object} [options]
 * @param {number} [options.lookbackDays]
 * @param {{requestJira?: Function, requestConfluence?: Function, storage?: {get: Function, set: Function}}} [options.deps]
 * @returns {Promise<import('./types.js').StoredAssessmentRecord>}
 */
export async function assessAndSaveIssue(issueKey, options = {}) {
  const storage = options.deps?.storage ?? kvs;
  const derivedProjectKey = deriveProjectKeyFromIssueKey(issueKey);
  const settings = options.settings ?? (await getProjectSettings(derivedProjectKey, storage));
  const lookbackDays = options.lookbackDays ?? settings.lookbackDays;
  const assessedAt = new Date().toISOString();
  let contextResult = await buildIssueContext(issueKey, { ...options, lookbackDays });

  const resolvedProjectKey = contextResult.meta?.projectKey ?? derivedProjectKey;
  if (
    resolvedProjectKey &&
    resolvedProjectKey !== derivedProjectKey &&
    !options.settings &&
    options.lookbackDays === undefined
  ) {
    const movedSettings = await getProjectSettings(resolvedProjectKey, storage);
    if (movedSettings.lookbackDays !== lookbackDays) {
      contextResult = await buildIssueContext(issueKey, {
        ...options,
        lookbackDays: movedSettings.lookbackDays,
      });
    }
  }

  /** @type {import('./types.js').StoredAssessmentRecord} */
  const record =
    contextResult.status === 'cannot_assess'
      ? {
          issueKey,
          ...(resolvedProjectKey ? { projectKey: resolvedProjectKey } : {}),
          components: [],
          status: 'cannot_assess',
          message: contextResult.message,
          assessment: null,
          suggestedReviewers: [],
          siteBaseUrl: contextResult.meta?.siteBaseUrl ?? null,
          assessedAt,
        }
      : {
          issueKey,
          ...(resolvedProjectKey ? { projectKey: resolvedProjectKey } : {}),
          components: contextResult.context.components ?? [],
          status: 'assessed',
          message: null,
          assessment: scoreReleaseRisk(contextResult.context),
          suggestedReviewers: contextResult.meta?.suggestedReviewers ?? [],
          siteBaseUrl: contextResult.meta?.siteBaseUrl ?? null,
          assessedAt,
        };

  await saveIssueAssessment(record, storage);
  await clearIssueOverride(issueKey, storage);
  return record;
}
