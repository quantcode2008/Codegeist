import { describe, expect, jest, test } from '@jest/globals';
import { getLatestStorageKey } from '../src/context.js';
import {
  assertUserCanViewIssue,
  handleGetAssessment,
  handleGetPeopleContext,
  handleRecalculateAssessment,
  handleSubmitOverride,
} from '../src/jira-issue-panel.js';
import { getProjectSettingsStorageKey, DEFAULT_PROJECT_SETTINGS } from '../src/settings.js';
import { SOURCE_STATUS } from '../src/types.js';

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

describe('assertUserCanViewIssue', () => {
  test('succeeds when user has BROWSE_PROJECTS permission on the issue', async () => {
    const requestJiraAsUser = jest.fn().mockResolvedValueOnce(
      makeJsonResponse({
        permissions: {
          BROWSE_PROJECTS: { havePermission: true },
        },
      }),
    );

    await expect(assertUserCanViewIssue('TEST-1', requestJiraAsUser)).resolves.toBeUndefined();
    expect(requestJiraAsUser.mock.calls[0][0].value).toBe(
      '/rest/api/3/mypermissions?permissions=BROWSE_PROJECTS&issueKey=TEST-1',
    );
  });

  test('throws Forbidden when user lacks BROWSE_PROJECTS permission', async () => {
    const requestJiraAsUser = jest.fn().mockResolvedValueOnce(
      makeJsonResponse({
        permissions: {
          BROWSE_PROJECTS: { havePermission: false },
        },
      }),
    );

    await expect(assertUserCanViewIssue('TEST-1', requestJiraAsUser)).rejects.toThrow(
      /Forbidden: you do not have permission to view TEST-1/,
    );
  });

  test('throws when permission check HTTP request fails', async () => {
    const requestJiraAsUser = jest
      .fn()
      .mockResolvedValueOnce(makeJsonResponse('Unauthorized', { ok: false, status: 401 }));

    await expect(assertUserCanViewIssue('TEST-1', requestJiraAsUser)).rejects.toThrow(/HTTP 401/);
  });

  test('throws a clear not-found message with issueKey when Jira returns HTTP 404', async () => {
    const requestJiraAsUser = jest
      .fn()
      .mockResolvedValueOnce(makeJsonResponse('Not found', { ok: false, status: 404 }));

    await expect(assertUserCanViewIssue('TEST-404', requestJiraAsUser)).rejects.toThrow(
      /Issue TEST-404 was not found/,
    );
  });
});

describe('issue panel resolvers', () => {
  test('handleGetAssessment rejects unauthorized users before reading storage', async () => {
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-1')]: { issueKey: 'TEST-1', status: 'assessed' },
    });
    const requestJiraAsUser = jest.fn().mockResolvedValueOnce(
      makeJsonResponse({
        permissions: { BROWSE_PROJECTS: { havePermission: false } },
      }),
    );

    await expect(
      handleGetAssessment(
        { context: { extension: { issue: { key: 'TEST-1' } } } },
        { requestJiraAsUser, storage },
      ),
    ).rejects.toThrow(/Forbidden/);
    expect(storage.get).not.toHaveBeenCalled();
  });

  test('handleGetAssessment returns stored record and metadata for authorized users', async () => {
    const storedRecord = { issueKey: 'TEST-2', status: 'assessed', assessment: { score: 15 } };
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-2')]: storedRecord,
    });
    const requestJiraAsUser = jest
      .fn()
      .mockResolvedValueOnce(
        makeJsonResponse({
          permissions: { BROWSE_PROJECTS: { havePermission: true } },
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          permissions: { ADMINISTER_PROJECTS: { havePermission: false } },
        }),
      );

    const res = await handleGetAssessment(
      { context: { extension: { issue: { key: 'TEST-2' } } } },
      { requestJiraAsUser, storage },
    );

    expect(res).toEqual({
      issueKey: 'TEST-2',
      record: storedRecord,
      settings: DEFAULT_PROJECT_SETTINGS,
      override: null,
      isProjectAdmin: false,
      minJustificationLength: 15,
    });
  });

  test('handleRecalculateAssessment rejects unauthorized users before running assessment', async () => {
    const assessAndApplyActions = jest.fn();
    const requestJiraAsUser = jest.fn().mockResolvedValueOnce(
      makeJsonResponse({
        permissions: { BROWSE_PROJECTS: { havePermission: false } },
      }),
    );

    await expect(
      handleRecalculateAssessment(
        { context: { extension: { issue: { key: 'TEST-3' } } } },
        { requestJiraAsUser, assessAndApplyActions },
      ),
    ).rejects.toThrow(/Forbidden/);
    expect(assessAndApplyActions).not.toHaveBeenCalled();
  });

  test('handleRecalculateAssessment blocks read-only users without ADD_COMMENTS or EDIT_ISSUES', async () => {
    const assessAndApplyActions = jest.fn();
    const requestJiraAsUser = jest
      .fn()
      .mockResolvedValueOnce(
        makeJsonResponse({
          permissions: { BROWSE_PROJECTS: { havePermission: true } },
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          permissions: {
            ADD_COMMENTS: { havePermission: false },
            EDIT_ISSUES: { havePermission: false },
          },
        }),
      );

    await expect(
      handleRecalculateAssessment(
        { context: { extension: { issue: { key: 'TEST-3' } } } },
        { requestJiraAsUser, assessAndApplyActions },
      ),
    ).rejects.toThrow(/Add Comments or Edit Issues/);
    expect(assessAndApplyActions).not.toHaveBeenCalled();
  });

  test('handleRecalculateAssessment executes assessment pipeline for authorized users', async () => {
    const freshRecord = {
      issueKey: 'TEST-4',
      status: 'assessed',
      assessment: { score: 30, level: 'Medium', reasons: [], missingSources: [] },
    };
    const storage = createMemoryStorage();
    const assessAndApplyActions = jest.fn().mockResolvedValueOnce(freshRecord);
    const requestJiraAsUser = jest
      .fn()
      .mockResolvedValueOnce(
        makeJsonResponse({
          permissions: { BROWSE_PROJECTS: { havePermission: true } },
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          permissions: {
            ADD_COMMENTS: { havePermission: true },
            EDIT_ISSUES: { havePermission: false },
          },
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
        }),
      );

    const res = await handleRecalculateAssessment(
      { context: { extension: { issue: { key: 'TEST-4' } } } },
      { requestJiraAsUser, assessAndApplyActions, storage },
    );

    expect(assessAndApplyActions).toHaveBeenCalledWith('TEST-4', undefined);
    expect(res).toEqual({
      issueKey: 'TEST-4',
      record: freshRecord,
      settings: DEFAULT_PROJECT_SETTINGS,
      override: null,
      isProjectAdmin: true,
      minJustificationLength: 15,
    });
  });

  test('handleSubmitOverride enforces view permission and project admin override rules', async () => {
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-5')]: {
        issueKey: 'TEST-5',
        status: 'assessed',
        assessment: { score: 80, level: 'Critical' },
        assessedAt: '2026-12-19T00:00:00.000Z',
      },
    });
    const requestJiraAsUser = jest.fn(async (routeObj) => {
      if (routeObj.value.includes('BROWSE_PROJECTS')) {
        return makeJsonResponse({ permissions: { BROWSE_PROJECTS: { havePermission: true } } });
      }
      if (routeObj.value.includes('ADMINISTER_PROJECTS')) {
        return makeJsonResponse({ permissions: { ADMINISTER_PROJECTS: { havePermission: true } } });
      }
      return makeJsonResponse({ accountId: 'acc-1', displayName: 'Admin User' });
    });

    const res = await handleSubmitOverride(
      {
        context: { accountId: 'acc-1', extension: { issue: { key: 'TEST-5' } } },
        payload: { justification: 'Hotfix reviewed and approved by engineering lead.' },
      },
      { requestJiraAsUser, storage },
    );

    expect(res.issueKey).toBe('TEST-5');
    expect(res.override.displayName).toBe('Admin User');
    expect(res.override.score).toBe(80);
  });

  test('handleGetPeopleContext rejects users without BROWSE_PROJECTS permission', async () => {
    const requestJiraAsUser = jest.fn().mockResolvedValueOnce(
      makeJsonResponse({
        permissions: { BROWSE_PROJECTS: { havePermission: false } },
      }),
    );
    const requestTeamworkGraph = jest.fn();

    await expect(
      handleGetPeopleContext(
        {
          context: {
            cloudId: 'cloud-1',
            extension: { issue: { key: 'TEST-6' } },
          },
        },
        { requestJiraAsUser, requestTeamworkGraph },
      ),
    ).rejects.toThrow(/Forbidden/);
    expect(requestTeamworkGraph).not.toHaveBeenCalled();
  });

  test('handleGetPeopleContext queries Teamwork Graph as current user with configured lookbackDays', async () => {
    const storage = createMemoryStorage({
      [getProjectSettingsStorageKey('TEST')]: {
        targetStatus: 'Ready for Release',
        blockThreshold: 70,
        lookbackDays: 21,
        createChecklistTask: true,
      },
    });

    const requestJiraAsUser = jest
      .fn()
      .mockResolvedValueOnce(
        makeJsonResponse({ permissions: { BROWSE_PROJECTS: { havePermission: true } } }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          id: '10077',
          fields: {
            project: { key: 'TEST' },
            assignee: { accountId: 'acc-9', displayName: 'Jordan Owner' },
          },
        }),
      );

    const requestTeamworkGraph = jest.fn(async (_query, vars, operationName) => {
      if (operationName === 'rrguard_getIssueSummary') {
        expect(vars.workItemId).toBe('ari:cloud:jira:cloud-1:issue/10077');
        return makeJsonResponse({
          data: {
            jiraWorkItem: {
              id: vars.workItemId,
              status: { name: 'Ready for Release' },
              assignee: { id: 'ari:cloud:identity::user/acc-9', name: 'Jordan Owner' },
            },
          },
        });
      }
      if (operationName === 'rrguard_getUserTeams') {
        return makeJsonResponse({
          data: {
            atlassianUserInTeams: {
              edges: [{ node: { id: 'team-1', displayName: 'Platform Core' } }],
              pageInfo: { hasNextPage: false },
            },
          },
        });
      }
      if (operationName === 'rrguard_getIssueComments') {
        expect(vars.since).toBe('P21D');
        return makeJsonResponse({
          data: {
            jiraWorkItemComments: {
              edges: [
                {
                  node: {
                    id: 'c-1',
                    createdDate: '2026-12-18T10:00:00Z',
                    author: { id: 'u-2', name: 'Alex QA' },
                  },
                },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        });
      }
      if (operationName === 'rrguard_getIssueGoals') {
        return makeJsonResponse({
          data: {
            jiraWorkItemGoals: {
              edges: [
                {
                  node: {
                    id: 'g-1',
                    name: 'Zero Downtime Releases',
                    status: { name: 'On Track' },
                  },
                },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        });
      }
      throw new Error(`Unexpected TWG op: ${operationName}`);
    });

    const res = await handleGetPeopleContext(
      {
        context: {
          cloudId: 'cloud-1',
          extension: { issue: { key: 'TEST-77' }, project: { key: 'TEST' } },
        },
      },
      { requestJiraAsUser, requestTeamworkGraph, storage },
    );

    expect(res).toEqual({
      issueKey: 'TEST-77',
      issueStatus: 'Ready for Release',
      assignee: { id: 'ari:cloud:identity::user/acc-9', name: 'Jordan Owner' },
      teams: {
        status: SOURCE_STATUS.AVAILABLE,
        items: [{ id: 'team-1', displayName: 'Platform Core' }],
      },
      recentCommenters: {
        status: SOURCE_STATUS.AVAILABLE,
        items: [
          {
            id: 'u-2',
            name: 'Alex QA',
            commentCount: 1,
            lastCommentedAt: '2026-12-18T10:00:00Z',
          },
        ],
      },
      linkedGoals: {
        status: SOURCE_STATUS.AVAILABLE,
        items: [{ id: 'g-1', name: 'Zero Downtime Releases', status: 'On Track' }],
      },
      missingSources: [],
    });
  });

  test('handleGetPeopleContext marks unavailable sources honestly when Jira assignee and TWG fail', async () => {
    const storage = createMemoryStorage();
    const requestJiraAsUser = jest
      .fn()
      .mockResolvedValueOnce(
        makeJsonResponse({ permissions: { BROWSE_PROJECTS: { havePermission: true } } }),
      )
      .mockResolvedValueOnce(makeJsonResponse('Internal Server Error', { ok: false, status: 500 }));
    const requestTeamworkGraph = jest.fn();

    const res = await handleGetPeopleContext(
      {
        context: {
          cloudId: 'cloud-1',
          extension: { issue: { key: 'TEST-78' }, project: { key: 'TEST' } },
        },
      },
      {
        requestJiraAsUser,
        requestTeamworkGraph,
        storage,
        retryOptions: { maxRetries: 0 },
      },
    );

    expect(res.teams.status).toBe(SOURCE_STATUS.UNAVAILABLE);
    expect(res.recentCommenters.status).toBe(SOURCE_STATUS.UNAVAILABLE);
    expect(res.linkedGoals.status).toBe(SOURCE_STATUS.UNAVAILABLE);
    expect(res.missingSources.map((m) => m.source)).toEqual(
      expect.arrayContaining(['twgIssue', 'teams', 'recentCommenters', 'linkedGoals']),
    );
  });
});
