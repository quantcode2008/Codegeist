/**
 * @file Teamwork Graph client using curated GraphQL queries via api.asUser().requestTeamworkGraph.
 * Never calls Cypher, enforces <=25 rows per page, checks GraphQL errors on HTTP 200,
 * retries transient errors with backoff, and marks failed lookups as "unavailable".
 */

import api from '@forge/api';
import {
  computeRetryDelayMs,
  defaultSleep,
  parseRetryAfterMs,
  raceWithTimeout,
  RETRYABLE_HTTP_STATUSES,
} from './http.js';
import { SOURCE_STATUS } from './types.js';

export const MAX_TWG_PAGE_SIZE = 25;
export const MAX_TWG_PAGES = 4;
export const DEFAULT_TWG_TIMEOUT_MS = 4500;
export const DEFAULT_TWG_BASE_DELAY_MS = 200;
export const DEFAULT_TWG_MAX_RETRIES = 2;

export const QUERY_GET_ISSUE_SUMMARY = `
  query rrguard_getIssueSummary($workItemId: ID!) {
    jiraWorkItem(id: $workItemId) {
      id
      key
      summary
      status {
        name
      }
      assignee {
        id
        name
      }
    }
  }
`;

export const QUERY_GET_USER_TEAMS = `
  query rrguard_getUserTeams($userId: ID!, $first: Int!, $after: String) {
    atlassianUserInTeams(userId: $userId, first: $first, after: $after) {
      edges {
        node {
          id
          displayName
          description
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

export const QUERY_GET_ISSUE_COMMENTS = `
  query rrguard_getIssueComments($workItemId: ID!, $since: String!, $first: Int!, $after: String) {
    jiraWorkItemComments(id: $workItemId, since: $since, first: $first, after: $after) {
      edges {
        node {
          id
          createdDate
          author {
            id
            name
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

export const QUERY_GET_ISSUE_GOALS = `
  query rrguard_getIssueGoals($workItemId: ID!, $first: Int!, $after: String) {
    jiraWorkItemGoals(id: $workItemId, first: $first, after: $after) {
      edges {
        node {
          ... on AtlassianGoal {
            id
            name
            status {
              name
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

class NonRetryableTwgError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NonRetryableTwgError';
  }
}

export function buildJiraIssueAri(cloudId, issueId) {
  if (!cloudId || !issueId) {
    return null;
  }
  return `ari:cloud:jira:${cloudId}:issue/${issueId}`;
}

/**
 * Extracts the Atlassian site cloudId from a Forge resolver or function execution context.
 *
 * @param {Object|null|undefined} context
 * @returns {string|null}
 */
export function extractCloudId(context) {
  if (typeof context?.cloudId === 'string' && context.cloudId.trim()) {
    return context.cloudId.trim();
  }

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

export function buildAtlassianUserAri(accountIdOrAri) {
  if (!accountIdOrAri || typeof accountIdOrAri !== 'string') {
    return null;
  }
  if (accountIdOrAri.startsWith('ari:')) {
    return accountIdOrAri;
  }
  return `ari:cloud:identity::user/${accountIdOrAri}`;
}

/**
 * Executes a single Teamwork Graph GraphQL request with retry + exponential backoff.
 * Checks both HTTP status and GraphQL `errors` (HTTP 200 can still carry errors).
 *
 * @param {Object} params
 * @param {string} params.query
 * @param {Object} params.variables
 * @param {string} params.operationName
 * @param {Function} [params.requestTeamworkGraph]
 * @param {number} [params.maxRetries]
 * @param {number} [params.baseDelayMs]
 * @param {number} [params.requestTimeoutMs]
 * @param {Function} [params.sleep]
 * @returns {Promise<Object>}
 */
export async function executeTeamworkGraph({
  query,
  variables,
  operationName,
  requestTeamworkGraph = (...args) => api.asUser().requestTeamworkGraph(...args),
  maxRetries = DEFAULT_TWG_MAX_RETRIES,
  baseDelayMs = DEFAULT_TWG_BASE_DELAY_MS,
  requestTimeoutMs = DEFAULT_TWG_TIMEOUT_MS,
  sleep = defaultSleep,
}) {
  if (!operationName || !operationName.startsWith('rrguard_')) {
    throw new NonRetryableTwgError(
      `Invalid Teamwork Graph operation name "${operationName}"; expected rrguard_*`,
    );
  }

  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await raceWithTimeout(
        requestTeamworkGraph(query, variables, operationName),
        requestTimeoutMs,
        operationName,
      );

      if (!response.ok) {
        const message = `Teamwork Graph ${operationName} failed (HTTP ${response.status})`;
        if (!RETRYABLE_HTTP_STATUSES.has(response.status)) {
          throw new NonRetryableTwgError(message);
        }
        const retryError = new Error(message);
        retryError.retryAfterMs = parseRetryAfterMs(response);
        throw retryError;
      }

      const payload = await response.json();
      if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
        const messages = payload.errors
          .map((e) => e?.message || 'GraphQL error')
          .slice(0, 3)
          .join('; ');
        throw new NonRetryableTwgError(`Teamwork Graph ${operationName} error: ${messages}`);
      }

      return payload?.data ?? {};
    } catch (error) {
      lastError = error;
      if (error instanceof NonRetryableTwgError || attempt >= maxRetries) {
        break;
      }
      const delayMs = computeRetryDelayMs(attempt, {
        retryAfterMs: error?.retryAfterMs ?? null,
        baseDelayMs,
      });
      await sleep(delayMs);
    }
  }

  throw lastError;
}

/**
 * Paginates a Relay-style Teamwork Graph connection (max 25 rows per page, following hasNextPage).
 *
 * @param {Object} params
 * @param {string} params.query
 * @param {Object} params.variables
 * @param {string} params.operationName
 * @param {Function} params.extractConnection
 * @param {Function} [params.requestTeamworkGraph]
 * @param {number} [params.pageSize]
 * @param {number} [params.maxPages]
 * @param {Object} [params.retryOptions]
 * @returns {Promise<Array<Object>>}
 */
export async function paginateTeamworkGraph({
  query,
  variables,
  operationName,
  extractConnection,
  requestTeamworkGraph,
  pageSize = MAX_TWG_PAGE_SIZE,
  maxPages = MAX_TWG_PAGES,
  retryOptions = {},
}) {
  const safeFirst = Math.min(Math.max(1, pageSize), MAX_TWG_PAGE_SIZE);
  const nodes = [];
  const seenCursors = new Set();
  let after = null;

  for (let page = 0; page < maxPages; page += 1) {
    const data = await executeTeamworkGraph({
      query,
      variables: {
        ...variables,
        first: safeFirst,
        after,
      },
      operationName,
      requestTeamworkGraph,
      ...retryOptions,
    });

    const connection = extractConnection(data);
    const edges = Array.isArray(connection?.edges) ? connection.edges : [];
    for (const edge of edges) {
      if (edge?.node) {
        nodes.push(edge.node);
      }
    }

    const pageInfo = connection?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo?.endCursor || seenCursors.has(pageInfo.endCursor)) {
      break;
    }
    seenCursors.add(pageInfo.endCursor);
    after = pageInfo.endCursor;
  }

  return nodes;
}

/**
 * Summarizes recent comments into deduplicated commenter entries to keep payloads compact.
 *
 * @param {Array<Object>} commentNodes
 * @param {number} [limit]
 * @returns {Array<{name: string, id: string|null, commentCount: number, lastCommentedAt: string|null}>}
 */
export function summarizeRecentCommenters(commentNodes, limit = 10) {
  const byAuthor = new Map();

  for (const comment of commentNodes) {
    const authorId = comment?.author?.id ?? null;
    const authorName = comment?.author?.name || 'Unknown user';
    const key = authorId || `name:${authorName}`;
    const createdDate = comment?.createdDate ?? null;

    const existing = byAuthor.get(key);
    if (!existing) {
      byAuthor.set(key, {
        id: authorId,
        name: authorName,
        commentCount: 1,
        lastCommentedAt: createdDate,
      });
    } else {
      existing.commentCount += 1;
      if (
        createdDate &&
        (!existing.lastCommentedAt || createdDate > existing.lastCommentedAt)
      ) {
        existing.lastCommentedAt = createdDate;
      }
    }
  }

  return Array.from(byAuthor.values())
    .sort((a, b) => (b.lastCommentedAt || '').localeCompare(a.lastCommentedAt || ''))
    .slice(0, limit);
}

/**
 * Fetches Teamwork Graph people, teams, recent commenters, and linked goals for a Jira issue.
 * Failed lookups are explicitly marked "unavailable" in both the field and `missingSources`.
 *
 * @param {Object} params
 * @param {string|null} params.issueWorkItemAri
 * @param {{accountId?: string, displayName?: string}|null} [params.fallbackAssignee]
 * @param {string} [params.sinceDuration]
 * @param {Function} [params.requestTeamworkGraph]
 * @param {Object} [params.retryOptions]
 * @returns {Promise<Object>}
 */
export async function fetchPeopleContext({
  issueWorkItemAri,
  fallbackAssignee = null,
  jiraAssigneeError = null,
  sinceDuration = 'P14D',
  requestTeamworkGraph,
  retryOptions = {},
}) {
  const missingSources = [];

  if (jiraAssigneeError) {
    missingSources.push({
      source: 'jiraAssignee',
      status: SOURCE_STATUS.UNAVAILABLE,
      reason: jiraAssigneeError,
    });
  }

  if (!issueWorkItemAri) {
    const reason = 'Missing Jira issue ARI (cloudId or issueId unavailable)';
    missingSources.push(
      { source: 'twgIssue', status: SOURCE_STATUS.UNAVAILABLE, reason },
      { source: 'teams', status: SOURCE_STATUS.UNAVAILABLE, reason },
      { source: 'recentCommenters', status: SOURCE_STATUS.UNAVAILABLE, reason },
      { source: 'linkedGoals', status: SOURCE_STATUS.UNAVAILABLE, reason },
    );
    return {
      assignee: fallbackAssignee
        ? {
            id: buildAtlassianUserAri(fallbackAssignee.accountId),
            name: fallbackAssignee.displayName || 'Unknown user',
          }
        : null,
      issueStatus: null,
      teams: { status: SOURCE_STATUS.UNAVAILABLE, items: [], error: reason },
      recentCommenters: { status: SOURCE_STATUS.UNAVAILABLE, items: [], error: reason },
      linkedGoals: { status: SOURCE_STATUS.UNAVAILABLE, items: [], error: reason },
      missingSources,
    };
  }

  const [issueOutcome, commentsOutcome, goalsOutcome] = await Promise.allSettled([
    executeTeamworkGraph({
      query: QUERY_GET_ISSUE_SUMMARY,
      variables: { workItemId: issueWorkItemAri },
      operationName: 'rrguard_getIssueSummary',
      requestTeamworkGraph,
      ...retryOptions,
    }),
    paginateTeamworkGraph({
      query: QUERY_GET_ISSUE_COMMENTS,
      variables: { workItemId: issueWorkItemAri, since: sinceDuration },
      operationName: 'rrguard_getIssueComments',
      extractConnection: (data) => data?.jiraWorkItemComments,
      requestTeamworkGraph,
      retryOptions,
    }),
    paginateTeamworkGraph({
      query: QUERY_GET_ISSUE_GOALS,
      variables: { workItemId: issueWorkItemAri },
      operationName: 'rrguard_getIssueGoals',
      extractConnection: (data) => data?.jiraWorkItemGoals,
      requestTeamworkGraph,
      retryOptions,
    }),
  ]);

  let twgIssue = null;
  let twgIssueFound = false;
  if (issueOutcome.status === 'fulfilled') {
    twgIssue = issueOutcome.value?.jiraWorkItem ?? null;
    twgIssueFound = Boolean(twgIssue);
    if (!twgIssueFound) {
      missingSources.push({
        source: 'twgIssue',
        status: SOURCE_STATUS.UNAVAILABLE,
        reason: 'Jira work item not found in Teamwork Graph index',
      });
    }
  } else {
    missingSources.push({
      source: 'twgIssue',
      status: SOURCE_STATUS.UNAVAILABLE,
      reason: issueOutcome.reason?.message || String(issueOutcome.reason),
    });
  }

  const assignee = twgIssue?.assignee?.id
    ? { id: twgIssue.assignee.id, name: twgIssue.assignee.name || 'Unknown user' }
    : fallbackAssignee?.accountId
      ? {
          id: buildAtlassianUserAri(fallbackAssignee.accountId),
          name: fallbackAssignee.displayName || 'Unknown user',
        }
      : null;

  let teams;
  if (assignee?.id) {
    try {
      const teamNodes = await paginateTeamworkGraph({
        query: QUERY_GET_USER_TEAMS,
        variables: { userId: assignee.id },
        operationName: 'rrguard_getUserTeams',
        extractConnection: (data) => data?.atlassianUserInTeams,
        requestTeamworkGraph,
        retryOptions,
      });
      teams = {
        status: SOURCE_STATUS.AVAILABLE,
        items: teamNodes.slice(0, 10).map((t) => ({
          id: t.id,
          displayName: t.displayName || 'Unnamed team',
          ...(t.description ? { description: String(t.description).slice(0, 140) } : {}),
        })),
      };
    } catch (error) {
      const reason = error?.message || String(error);
      teams = { status: SOURCE_STATUS.UNAVAILABLE, items: [], error: reason };
      missingSources.push({ source: 'teams', status: SOURCE_STATUS.UNAVAILABLE, reason });
    }
  } else if (twgIssueFound && !jiraAssigneeError) {
    teams = { status: SOURCE_STATUS.AVAILABLE, items: [] };
  } else {
    const reason =
      jiraAssigneeError ||
      (issueOutcome.status === 'fulfilled'
        ? 'Could not verify assignee because issue was unavailable in Teamwork Graph'
        : 'Could not determine assignee because issue lookup failed');
    missingSources.push({ source: 'teams', status: SOURCE_STATUS.UNAVAILABLE, reason });
    teams = { status: SOURCE_STATUS.UNAVAILABLE, items: [], error: reason };
  }

  let recentCommenters;
  if (commentsOutcome.status === 'fulfilled') {
    recentCommenters = {
      status: SOURCE_STATUS.AVAILABLE,
      items: summarizeRecentCommenters(commentsOutcome.value),
    };
  } else {
    const reason = commentsOutcome.reason?.message || String(commentsOutcome.reason);
    recentCommenters = { status: SOURCE_STATUS.UNAVAILABLE, items: [], error: reason };
    missingSources.push({
      source: 'recentCommenters',
      status: SOURCE_STATUS.UNAVAILABLE,
      reason,
    });
  }

  let linkedGoals;
  if (goalsOutcome.status === 'fulfilled') {
    linkedGoals = {
      status: SOURCE_STATUS.AVAILABLE,
      items: goalsOutcome.value
        .filter((g) => g && g.id)
        .slice(0, 10)
        .map((g) => ({
          id: g.id,
          name: g.name || 'Unnamed goal',
          ...(g.status?.name ? { status: g.status.name } : {}),
        })),
    };
  } else {
    const reason = goalsOutcome.reason?.message || String(goalsOutcome.reason);
    linkedGoals = { status: SOURCE_STATUS.UNAVAILABLE, items: [], error: reason };
    missingSources.push({
      source: 'linkedGoals',
      status: SOURCE_STATUS.UNAVAILABLE,
      reason,
    });
  }

  return {
    assignee,
    issueStatus: twgIssue?.status?.name ?? null,
    teams,
    recentCommenters,
    linkedGoals,
    missingSources,
  };
}
