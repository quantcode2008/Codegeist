import { describe, expect, jest, test } from '@jest/globals';
import { getLatestStorageKey } from '../src/context.js';
import {
  assertUserCanViewIssue,
  handleGetAssessment,
  handleRecalculateAssessment,
  handleSubmitOverride,
} from '../src/jira-issue-panel.js';
import { DEFAULT_PROJECT_SETTINGS } from '../src/settings.js';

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
});
