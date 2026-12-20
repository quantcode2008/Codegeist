import { describe, expect, jest, test } from '@jest/globals';
import { getLatestStorageKey } from '../src/context.js';
import { extractCloudId, getPeopleContext, getRiskAssessment } from '../src/rovo-actions.js';
import { RISK_LEVELS, SIGNAL_KEYS, SOURCE_STATUS } from '../src/types.js';

function makeJsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function createMemoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: jest.fn(async (key) => store.get(key)),
    set: jest.fn(async (key, value) => {
      store.set(key, value);
    }),
  };
}

describe('extractCloudId', () => {
  test('reads cloudId from installation.contexts or installContext ARI', () => {
    expect(
      extractCloudId({
        installation: { contexts: [{ cloudId: 'cloud-abc' }] },
      }),
    ).toBe('cloud-abc');

    expect(
      extractCloudId({
        installContext: 'ari:cloud:jira::site/cloud-xyz',
      }),
    ).toBe('cloud-xyz');
  });
});

describe('getRiskAssessment Rovo action', () => {
  test('rejects users without BROWSE_PROJECTS permission', async () => {
    const requestJiraAsUser = jest.fn().mockResolvedValueOnce(
      makeJsonResponse({
        permissions: { BROWSE_PROJECTS: { havePermission: false } },
      }),
    );

    await expect(
      getRiskAssessment({ issueKey: 'TEST-1' }, {}, { requestJiraAsUser }),
    ).rejects.toThrow(/Forbidden/);
  });

  test('returns compact stored assessment from @forge/kvs when available', async () => {
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-10')]: {
        issueKey: 'TEST-10',
        components: ['payments'],
        status: 'assessed',
        message: null,
        assessment: {
          score: 55,
          level: RISK_LEVELS.HIGH,
          reasons: [
            {
              rule: SIGNAL_KEYS.INCIDENTS,
              points: 45,
              summary: 'Recent incident(s): 3 found (+45 pts)',
              issueKeys: ['TEST-1', 'TEST-2', 'TEST-3'],
            },
            {
              rule: SIGNAL_KEYS.RUNBOOK,
              points: 10,
              summary: 'Missing Confluence runbook (+10 pts)',
              issueKeys: [],
            },
          ],
          missingSources: [],
        },
        suggestedReviewers: [
          { accountId: 'u1', displayName: 'Pat Lead', reason: 'Component lead' },
        ],
        checklistIssueKey: 'TEST-99',
        assessedAt: '2026-12-18T00:00:00.000Z',
      },
    });
    const requestJiraAsUser = jest.fn().mockResolvedValueOnce(
      makeJsonResponse({
        permissions: { BROWSE_PROJECTS: { havePermission: true } },
      }),
    );

    const res = await getRiskAssessment(
      { issueKey: 'test-10' },
      {},
      { requestJiraAsUser, storage },
    );

    expect(res).toEqual({
      issueKey: 'TEST-10',
      status: 'assessed',
      message: null,
      components: ['payments'],
      score: 55,
      level: RISK_LEVELS.HIGH,
      reasons: [
        {
          rule: SIGNAL_KEYS.INCIDENTS,
          points: 45,
          summary: 'Recent incident(s): 3 found (+45 pts)',
          issueKeys: ['TEST-1', 'TEST-2', 'TEST-3'],
        },
        {
          rule: SIGNAL_KEYS.RUNBOOK,
          points: 10,
          summary: 'Missing Confluence runbook (+10 pts)',
          issueKeys: [],
        },
      ],
      missingSources: [],
      suggestedReviewers: [{ accountId: 'u1', displayName: 'Pat Lead', reason: 'Component lead' }],
      checklistIssueKey: 'TEST-99',
      assessedAt: '2026-12-18T00:00:00.000Z',
      source: 'stored_assessment',
      blockThreshold: 70,
      overrideActive: false,
    });
  });

  test('computes a read-only live assessment when KVS has no stored record yet', async () => {
    const storage = createMemoryStorage();
    const requestJiraAsUser = jest.fn(async (routeObj, opts) => {
      const path = routeObj.value;
      if (path.startsWith('/rest/api/3/mypermissions')) {
        return makeJsonResponse({ permissions: { BROWSE_PROJECTS: { havePermission: true } } });
      }
      if (opts.method === 'GET' && path.startsWith('/rest/api/3/issue/TEST-20?fields=')) {
        return makeJsonResponse({
          key: 'TEST-20',
          fields: { project: { key: 'TEST' }, components: [{ id: '1', name: 'auth' }], issuelinks: [] },
        });
      }
      if (opts.method === 'GET' && path === '/rest/api/3/component/1') {
        return makeJsonResponse({ id: '1', name: 'auth', lead: null });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/search/jql') {
        return makeJsonResponse({ issues: [] });
      }
      return makeJsonResponse({ baseUrl: 'https://example.atlassian.net' });
    });
    const requestConfluenceAsUser = jest
      .fn()
      .mockResolvedValueOnce(makeJsonResponse({ results: [] }));

    const res = await getRiskAssessment(
      { issueKey: 'TEST-20' },
      {},
      { requestJiraAsUser, requestConfluenceAsUser, storage },
    );

    expect(res.source).toBe('live_readonly_assessment');
    expect(res.score).toBe(10);
    expect(res.level).toBe(RISK_LEVELS.LOW);
    expect(storage.set).not.toHaveBeenCalled();
  });
});

describe('getPeopleContext Rovo action', () => {
  test('rejects users without BROWSE_PROJECTS permission before calling Teamwork Graph', async () => {
    const requestJiraAsUser = jest.fn().mockResolvedValueOnce(
      makeJsonResponse({
        permissions: { BROWSE_PROJECTS: { havePermission: false } },
      }),
    );
    const requestTeamworkGraph = jest.fn();

    await expect(
      getPeopleContext(
        { issueKey: 'TEST-1' },
        { installContext: 'ari:cloud:jira::site/cloud-1' },
        { requestJiraAsUser, requestTeamworkGraph },
      ),
    ).rejects.toThrow(/Forbidden/);

    expect(requestTeamworkGraph).not.toHaveBeenCalled();
  });

  test('resolves issue ARI and returns compact Teamwork Graph people, teams, comments, and goals', async () => {
    const requestJiraAsUser = jest
      .fn()
      .mockResolvedValueOnce(
        makeJsonResponse({ permissions: { BROWSE_PROJECTS: { havePermission: true } } }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          id: '10042',
          fields: {
            assignee: { accountId: 'acc-99', displayName: 'Jordan Owner' },
          },
        }),
      );

    const requestTeamworkGraph = jest.fn(async (_query, vars, operationName) => {
      if (operationName === 'rrguard_getIssueSummary') {
        expect(vars.workItemId).toBe('ari:cloud:jira:cloud-1:issue/10042');
        return makeJsonResponse({
          data: {
            jiraWorkItem: {
              id: vars.workItemId,
              status: { name: 'Ready for Release' },
              assignee: { id: 'ari:cloud:identity::user/acc-99', name: 'Jordan Owner' },
            },
          },
        });
      }
      if (operationName === 'rrguard_getUserTeams') {
        return makeGraphJson({
          atlassianUserInTeams: {
            edges: [{ node: { id: 't-1', displayName: 'Release Eng' } }],
            pageInfo: { hasNextPage: false },
          },
        });
      }
      if (operationName === 'rrguard_getIssueComments') {
        return makeGraphJson({
          jiraWorkItemComments: {
            edges: [
              {
                node: {
                  id: 'cm-1',
                  createdDate: '2026-12-17T08:00:00Z',
                  author: { id: 'u-2', name: 'Alex QA' },
                },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
        });
      }
      if (operationName === 'rrguard_getIssueGoals') {
        return makeGraphJson({
          jiraWorkItemGoals: {
            edges: [
              {
                node: {
                  id: 'goal-1',
                  name: '99.95% Checkout Availability',
                  status: { name: 'On Track' },
                },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
        });
      }
      throw new Error(`Unexpected TWG op ${operationName}`);
    });

    const res = await getPeopleContext(
      { issueKey: 'TEST-42' },
      { installation: { contexts: [{ cloudId: 'cloud-1' }] } },
      { requestJiraAsUser, requestTeamworkGraph },
    );

    expect(res).toEqual({
      issueKey: 'TEST-42',
      issueStatus: 'Ready for Release',
      assignee: { id: 'ari:cloud:identity::user/acc-99', name: 'Jordan Owner' },
      teams: {
        status: SOURCE_STATUS.AVAILABLE,
        items: [{ id: 't-1', displayName: 'Release Eng' }],
      },
      recentCommenters: {
        status: SOURCE_STATUS.AVAILABLE,
        items: [
          {
            id: 'u-2',
            name: 'Alex QA',
            commentCount: 1,
            lastCommentedAt: '2026-12-17T08:00:00Z',
          },
        ],
      },
      linkedGoals: {
        status: SOURCE_STATUS.AVAILABLE,
        items: [
          {
            id: 'goal-1',
            name: '99.95% Checkout Availability',
            status: 'On Track',
          },
        ],
      },
      missingSources: [],
    });
  });

  test('extracts validated issueKey and uses configured project lookbackDays in getPeopleContext', async () => {
    const storage = createMemoryStorage({
      'settings:project:TEST': {
        targetStatus: 'Ready for Release',
        blockThreshold: 70,
        lookbackDays: 30,
        createChecklistTask: true,
      },
    });
    const requestJiraAsUser = jest
      .fn()
      .mockResolvedValueOnce(
        makeJsonResponse({ permissions: { BROWSE_PROJECTS: { havePermission: true } } }),
      )
      .mockResolvedValueOnce(makeJsonResponse('Internal Error', { ok: false, status: 500 }));
    const requestTeamworkGraph = jest.fn(async (_query, vars, operationName) => {
      if (operationName === 'rrguard_getIssueComments') {
        expect(vars.since).toBe('P30D');
        return makeGraphJson({
          jiraWorkItemComments: { edges: [], pageInfo: { hasNextPage: false } },
        });
      }
      if (operationName === 'rrguard_getIssueGoals') {
        return makeGraphJson({
          jiraWorkItemGoals: { edges: [], pageInfo: { hasNextPage: false } },
        });
      }
      return makeGraphJson({ jiraWorkItem: null });
    });

    await expect(
      getPeopleContext({ issueKey: 'INVALID KEY' }, {}, { requestJiraAsUser }),
    ).rejects.toThrow(/Invalid issueKey format/);

    const res = await getPeopleContext(
      { issueKey: 'TEST-43', context: { jira: { issueId: '10043' } } },
      { installContext: 'ari:cloud:jira::site/cloud-1' },
      { requestJiraAsUser, requestTeamworkGraph, storage, retryOptions: { maxRetries: 0 } },
    );

    expect(res.missingSources.map((m) => m.source)).toEqual(
      expect.arrayContaining(['jiraAssignee', 'twgIssue', 'teams']),
    );
  });
});

function makeGraphJson(data) {
  return makeJsonResponse({ data });
}
