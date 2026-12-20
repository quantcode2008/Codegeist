import { describe, expect, jest, test } from '@jest/globals';
import {
  buildAtlassianUserAri,
  buildJiraIssueAri,
  executeTeamworkGraph,
  extractCloudId,
  fetchPeopleContext,
  MAX_TWG_PAGE_SIZE,
  paginateTeamworkGraph,
  QUERY_GET_ISSUE_COMMENTS,
  QUERY_GET_ISSUE_GOALS,
  QUERY_GET_USER_TEAMS,
  summarizeRecentCommenters,
} from '../src/twg.js';
import { SOURCE_STATUS } from '../src/types.js';

function makeGraphResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => body,
  };
}

describe('Teamwork Graph curated queries and ARI helpers', () => {
  test('all queries are curated GraphQL named rrguard_* with no raw Cypher', () => {
    const queries = [
      QUERY_GET_USER_TEAMS,
      QUERY_GET_ISSUE_COMMENTS,
      QUERY_GET_ISSUE_GOALS,
    ];

    for (const q of queries) {
      expect(q).toMatch(/query\s+rrguard_[A-Za-z0-9_]+/);
      expect(q).not.toMatch(/cypherQuery|customQuery|MATCH\s*\(/i);
    }
    expect(QUERY_GET_ISSUE_COMMENTS).toContain('... on JiraWorkItemComment');
    expect(QUERY_GET_ISSUE_COMMENTS).toContain('createdAt');
    expect(QUERY_GET_USER_TEAMS).toContain('... on AtlassianTeam');
    expect(QUERY_GET_ISSUE_GOALS).toContain('... on AtlassianGoal');
    expect(QUERY_GET_ISSUE_GOALS).not.toContain('status {');
  });

  test('buildJiraIssueAri and buildAtlassianUserAri format ARIs properly', () => {
    expect(buildJiraIssueAri('cloud-1', '10001')).toBe('ari:cloud:jira:cloud-1:issue/10001');
    expect(buildJiraIssueAri(null, '10001')).toBeNull();
    expect(buildAtlassianUserAri('acc-123')).toBe('ari:cloud:identity::user/acc-123');
    expect(buildAtlassianUserAri('ari:cloud:identity::user/acc-123')).toBe(
      'ari:cloud:identity::user/acc-123',
    );
  });
});

describe('executeTeamworkGraph', () => {
  test('rejects operation names that do not start with rrguard_', async () => {
    const requestTeamworkGraph = jest.fn();

    await expect(
      executeTeamworkGraph({
        query: QUERY_GET_USER_TEAMS,
        variables: { userId: 'ari:1' },
        operationName: 'badName',
        requestTeamworkGraph,
      }),
    ).rejects.toThrow(/rrguard_\*/);

    expect(requestTeamworkGraph).not.toHaveBeenCalled();
  });

  test('treats HTTP 200 responses containing GraphQL errors as failures without retrying', async () => {
    const sleep = jest.fn();
    const requestTeamworkGraph = jest.fn().mockResolvedValueOnce(
      makeGraphResponse(
        {
          data: null,
          errors: [{ message: 'Field jiraWorkItemGoals is unauthorized' }],
        },
        { ok: true, status: 200 },
      ),
    );

    await expect(
      executeTeamworkGraph({
        query: QUERY_GET_ISSUE_GOALS,
        variables: { workItemId: 'ari:1', first: 25, after: null },
        operationName: 'rrguard_getIssueGoals',
        requestTeamworkGraph,
        sleep,
      }),
    ).rejects.toThrow(/Field jiraWorkItemGoals is unauthorized/);

    expect(requestTeamworkGraph).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  test('retries transient HTTP 429/503 errors with exponential backoff', async () => {
    const sleep = jest.fn(async () => {});
    const requestTeamworkGraph = jest
      .fn()
      .mockResolvedValueOnce(makeGraphResponse({}, { ok: false, status: 429 }))
      .mockResolvedValueOnce(makeGraphResponse({}, { ok: false, status: 503 }))
      .mockResolvedValueOnce(makeGraphResponse({ data: { ok: true } }));

    const data = await executeTeamworkGraph({
      query: QUERY_GET_ISSUE_GOALS,
      variables: { workItemId: 'ari:1', first: 25, after: null },
      operationName: 'rrguard_getIssueGoals',
      requestTeamworkGraph,
      baseDelayMs: 50,
      maxRetries: 2,
      sleep,
    });

    expect(data).toEqual({ ok: true });
    expect(requestTeamworkGraph).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenNthCalledWith(1, 50);
    expect(sleep).toHaveBeenNthCalledWith(2, 100);
  });

  test('does not retry HTTP 403 forbidden errors', async () => {
    const sleep = jest.fn();
    const requestTeamworkGraph = jest
      .fn()
      .mockResolvedValueOnce(makeGraphResponse({}, { ok: false, status: 403 }));

    await expect(
      executeTeamworkGraph({
        query: QUERY_GET_ISSUE_GOALS,
        variables: { workItemId: 'ari:1', first: 25, after: null },
        operationName: 'rrguard_getIssueGoals',
        requestTeamworkGraph,
        sleep,
      }),
    ).rejects.toThrow(/HTTP 403/);

    expect(requestTeamworkGraph).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('paginateTeamworkGraph', () => {
  test('caps page size at 25 and follows hasNextPage with endCursor', async () => {
    const requestTeamworkGraph = jest
      .fn()
      .mockResolvedValueOnce(
        makeGraphResponse({
          data: {
            atlassianUserInTeams: {
              edges: [{ node: { id: 't1', displayName: 'Team Alpha' } }],
              pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        makeGraphResponse({
          data: {
            atlassianUserInTeams: {
              edges: [{ node: { id: 't2', displayName: 'Team Beta' } }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        }),
      );

    const nodes = await paginateTeamworkGraph({
      query: QUERY_GET_USER_TEAMS,
      variables: { userId: 'ari:cloud:identity::user/u1' },
      operationName: 'rrguard_getUserTeams',
      extractConnection: (d) => d.atlassianUserInTeams,
      requestTeamworkGraph,
      pageSize: 100, // should be clamped to MAX_TWG_PAGE_SIZE (25)
    });

    expect(requestTeamworkGraph).toHaveBeenCalledTimes(2);
    expect(requestTeamworkGraph.mock.calls[0][1].first).toBe(MAX_TWG_PAGE_SIZE);
    expect(requestTeamworkGraph.mock.calls[0][1].after).toBeNull();
    expect(requestTeamworkGraph.mock.calls[1][1].after).toBe('cursor-1');
    expect(nodes).toEqual([
      { id: 't1', displayName: 'Team Alpha' },
      { id: 't2', displayName: 'Team Beta' },
    ]);
  });
});

describe('fetchPeopleContext', () => {
  test('fetches assignee teams, deduplicated recent commenters, and linked goals', async () => {
    const requestTeamworkGraph = jest.fn(async (_query, _vars, operationName) => {
      if (operationName === 'rrguard_getIssueComments') {
        return makeGraphResponse({
          data: {
            jiraWorkItemComments: {
              edges: [
                {
                  node: {
                    id: 'c1',
                    createdAt: '2026-12-16T10:00:00Z',
                    author: { accountId: 'u2', name: 'Riley Reviewer' },
                  },
                },
                {
                  node: {
                    id: 'c2',
                    createdAt: '2026-12-17T12:00:00Z',
                    author: { accountId: 'u2', name: 'Riley Reviewer' },
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        });
      }
      if (operationName === 'rrguard_getIssueGoals') {
        return makeGraphResponse({
          data: {
            jiraWorkItemGoals: {
              edges: [
                {
                  node: {
                    id: 'g1',
                    name: 'Q4 Zero-Downtime Releases',
                    archived: false,
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        });
      }
      if (operationName === 'rrguard_getUserTeams') {
        return makeGraphResponse({
          data: {
            atlassianUserInTeams: {
              edges: [
                {
                  node: {
                    id: 'team-1',
                    displayName: 'Core Payments',
                    description: 'Owns checkout',
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        });
      }
      throw new Error(`Unexpected operation ${operationName}`);
    });

    const result = await fetchPeopleContext({
      issueWorkItemAri: 'ari:cloud:jira:c1:issue/10',
      fallbackAssignee: { accountId: 'u1', displayName: 'Sam Dev' },
      issueStatus: 'Ready for Release',
      requestTeamworkGraph,
    });

    expect(result.assignee).toEqual({
      id: 'ari:cloud:identity::user/u1',
      name: 'Sam Dev',
    });
    expect(result.issueStatus).toBe('Ready for Release');
    expect(result.teams).toEqual({
      status: SOURCE_STATUS.AVAILABLE,
      items: [{ id: 'team-1', displayName: 'Core Payments', description: 'Owns checkout' }],
    });
    expect(result.recentCommenters).toEqual({
      status: SOURCE_STATUS.AVAILABLE,
      items: [
        {
          id: 'u2',
          name: 'Riley Reviewer',
          commentCount: 2,
          lastCommentedAt: '2026-12-17T12:00:00Z',
        },
      ],
    });
    expect(result.linkedGoals).toEqual({
      status: SOURCE_STATUS.AVAILABLE,
      items: [{ id: 'g1', name: 'Q4 Zero-Downtime Releases', archived: false }],
    });
    expect(result.missingSources).toEqual([]);
  });

  test('marks failed TWG queries as unavailable without losing working sources', async () => {
    const requestTeamworkGraph = jest.fn(async (_query, _vars, operationName) => {
      if (operationName === 'rrguard_getIssueComments') {
        return makeGraphResponse({ errors: [{ message: 'Comment graph disabled' }] });
      }
      if (operationName === 'rrguard_getIssueGoals') {
        return makeGraphResponse({
          data: { jiraWorkItemGoals: { edges: [], pageInfo: { hasNextPage: false } } },
        });
      }
      if (operationName === 'rrguard_getUserTeams') {
        return makeGraphResponse({}, { ok: false, status: 503 });
      }
      throw new Error(`Unexpected operation ${operationName}`);
    });

    const result = await fetchPeopleContext({
      issueWorkItemAri: 'ari:cloud:jira:c1:issue/10',
      fallbackAssignee: { accountId: 'u1', displayName: 'Sam Dev' },
      requestTeamworkGraph,
      retryOptions: { maxRetries: 0 },
    });

    expect(result.teams.status).toBe(SOURCE_STATUS.UNAVAILABLE);
    expect(result.recentCommenters.status).toBe(SOURCE_STATUS.UNAVAILABLE);
    expect(result.linkedGoals).toEqual({ status: SOURCE_STATUS.AVAILABLE, items: [] });
    expect(result.missingSources.map((m) => m.source)).toEqual(['teams', 'recentCommenters']);
  });

  test('summarizeRecentCommenters orders by latest comment and deduplicates', () => {
    const summary = summarizeRecentCommenters([
      { author: { accountId: 'a1', name: 'Alice' }, createdAt: '2026-12-10T00:00:00Z' },
      { author: { accountId: 'a2', name: 'Bob' }, createdAt: '2026-12-12T00:00:00Z' },
      { author: { accountId: 'a1', name: 'Alice' }, createdAt: '2026-12-15T00:00:00Z' },
    ]);

    expect(summary).toEqual([
      { id: 'a1', name: 'Alice', commentCount: 2, lastCommentedAt: '2026-12-15T00:00:00Z' },
      { id: 'a2', name: 'Bob', commentCount: 1, lastCommentedAt: '2026-12-12T00:00:00Z' },
    ]);
  });

  test('marks jiraAssignee and teams unavailable when Jira REST assignee fails and handles unassigned cleanly', async () => {
    const requestTeamworkGraph = jest.fn(async (_query, _vars, operationName) => {
      if (operationName === 'rrguard_getIssueComments') {
        return makeGraphResponse({
          data: { jiraWorkItemComments: { edges: [], pageInfo: { hasNextPage: false } } },
        });
      }
      if (operationName === 'rrguard_getIssueGoals') {
        return makeGraphResponse({
          data: { jiraWorkItemGoals: { edges: [], pageInfo: { hasNextPage: false } } },
        });
      }
      throw new Error(`Unexpected operation ${operationName}`);
    });

    const failed = await fetchPeopleContext({
      issueWorkItemAri: 'ari:cloud:jira:c1:issue/99',
      jiraAssigneeError: 'Jira issue lookup failed (HTTP 500)',
      requestTeamworkGraph,
      retryOptions: { maxRetries: 0 },
    });

    expect(failed.teams.status).toBe(SOURCE_STATUS.UNAVAILABLE);
    expect(failed.missingSources.map((m) => m.source)).toEqual(['jiraAssignee', 'teams']);

    const unassigned = await fetchPeopleContext({
      issueWorkItemAri: 'ari:cloud:jira:c1:issue/100',
      fallbackAssignee: null,
      jiraAssigneeError: null,
      requestTeamworkGraph,
      retryOptions: { maxRetries: 0 },
    });
    expect(unassigned.teams).toEqual({ status: SOURCE_STATUS.AVAILABLE, items: [] });
    expect(unassigned.missingSources).toEqual([]);
  });

  test('extractCloudId resolves cloudId from direct field, installation contexts, or installContext ARI', () => {
    expect(extractCloudId({ cloudId: 'direct-cloud' })).toBe('direct-cloud');
    expect(extractCloudId({ installation: { contexts: [{ cloudId: 'ctx-cloud' }] } })).toBe(
      'ctx-cloud',
    );
    expect(extractCloudId({ installContext: 'ari:cloud:jira::site/ari-cloud' })).toBe('ari-cloud');
    expect(extractCloudId({})).toBeNull();
  });
});
