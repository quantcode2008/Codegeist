import { describe, expect, jest, test } from '@jest/globals';
import {
  handleGetProjectSettings,
  handleSaveProjectSettings,
  handleTestWithIssueKey,
} from '../src/jira-project-settings.js';
import { DEFAULT_PROJECT_SETTINGS, getProjectSettings } from '../src/settings.js';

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

describe('project settings resolvers (admin only)', () => {
  test('denies non-project-admins on get, save, and testWithIssueKey', async () => {
    const requestJiraAsUser = jest.fn().mockResolvedValue(
      makeJsonResponse({
        permissions: { ADMINISTER_PROJECTS: { havePermission: false } },
      }),
    );
    const storage = createMemoryStorage();
    const context = { extension: { project: { key: 'TEST' } } };

    await expect(
      handleGetProjectSettings({ context }, { requestJiraAsUser, storage }),
    ).rejects.toThrow(/Forbidden/);

    await expect(
      handleSaveProjectSettings(
        {
          context,
          payload: {
            targetStatus: 'Ready',
            blockThreshold: 60,
            lookbackDays: 7,
            createChecklistTask: false,
          },
        },
        { requestJiraAsUser, storage },
      ),
    ).rejects.toThrow(/Forbidden/);

    await expect(
      handleTestWithIssueKey(
        { context, payload: { issueKey: 'TEST-1' } },
        { requestJiraAsUser, storage },
      ),
    ).rejects.toThrow(/Forbidden/);

    expect(storage.set).not.toHaveBeenCalled();
  });

  test('loads defaults, validates inputs, and persists project settings for project admins', async () => {
    const requestJiraAsUser = jest.fn().mockResolvedValue(
      makeJsonResponse({
        permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
      }),
    );
    const storage = createMemoryStorage();
    const context = { extension: { project: { key: 'TEST' } } };

    const initial = await handleGetProjectSettings({ context }, { requestJiraAsUser, storage });
    expect(initial.settings).toEqual(DEFAULT_PROJECT_SETTINGS);

    await expect(
      handleSaveProjectSettings(
        {
          context,
          payload: {
            targetStatus: 'Ready for Prod',
            blockThreshold: 120,
            lookbackDays: 14,
            createChecklistTask: true,
          },
        },
        { requestJiraAsUser, storage },
      ),
    ).rejects.toThrow(/between 0 and 100/);

    const saved = await handleSaveProjectSettings(
      {
        context,
        payload: {
          targetStatus: 'Ready for Prod',
          blockThreshold: 50,
          lookbackDays: 7,
          createChecklistTask: false,
        },
      },
      { requestJiraAsUser, storage },
    );

    expect(saved.settings).toEqual({
      targetStatus: 'Ready for Prod',
      blockThreshold: 50,
      lookbackDays: 7,
      createChecklistTask: false,
    });
    expect(await getProjectSettings('TEST', storage)).toEqual(saved.settings);
  });

  test('testWithIssueKey performs a read-only dry-run assessment and indicates wouldBlock', async () => {
    const storage = createMemoryStorage();
    const requestJiraAsUser = jest.fn(async (routeObj, opts) => {
      const path = routeObj.value;
      if (path.startsWith('/rest/api/3/mypermissions')) {
        return makeJsonResponse({
          permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
        });
      }
      if (opts.method === 'GET' && path.startsWith('/rest/api/3/issue/TEST-9?fields=')) {
        return makeJsonResponse({
          key: 'TEST-9',
          fields: {
            project: { key: 'TEST' },
            components: [{ id: '1', name: 'payments' }],
            issuelinks: [],
          },
        });
      }
      if (opts.method === 'GET' && path === '/rest/api/3/component/1') {
        return makeJsonResponse({ id: '1', name: 'payments', lead: null });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/search/jql') {
        const { jql } = JSON.parse(opts.body);
        expect(jql).toContain('"-7d"');
        if (jql.includes('labels = "incident"')) {
          return makeJsonResponse({
            issues: [{ key: 'I-1' }, { key: 'I-2' }, { key: 'I-3' }],
          });
        }
        return makeJsonResponse({ issues: [] });
      }
      return makeJsonResponse({ baseUrl: 'https://example.atlassian.net' });
    });
    const requestConfluenceAsUser = jest
      .fn()
      .mockResolvedValueOnce(makeJsonResponse({ results: [] }));

    const preview = await handleTestWithIssueKey(
      {
        context: { extension: { project: { key: 'TEST' } } },
        payload: {
          issueKey: 'test-9',
          settings: {
            targetStatus: 'Ready for Release',
            blockThreshold: 50,
            lookbackDays: 7,
            createChecklistTask: false,
          },
        },
      },
      { requestJiraAsUser, requestConfluenceAsUser, storage },
    );

    // 45 (3 incidents) + 10 (no runbook) = 55 >= threshold 50 -> wouldBlock true
    expect(preview.issueKey).toBe('TEST-9');
    expect(preview.status).toBe('assessed');
    expect(preview.assessment.score).toBe(55);
    expect(preview.wouldBlock).toBe(true);
    expect(storage.set).not.toHaveBeenCalled();
  });

  test('testWithIssueKey rejects invalid issue key format and cross-project issues', async () => {
    const storage = createMemoryStorage();
    const requestJiraAsUser = jest.fn(async (routeObj) => {
      if (routeObj.value.startsWith('/rest/api/3/mypermissions')) {
        return makeJsonResponse({ permissions: { ADMINISTER_PROJECTS: { havePermission: true } } });
      }
      return makeJsonResponse({
        key: 'OTHER-5',
        fields: { project: { key: 'OTHER' }, components: [{ id: '1', name: 'api' }], issuelinks: [] },
      });
    });

    await expect(
      handleTestWithIssueKey(
        {
          context: { extension: { project: { key: 'TEST' } } },
          payload: { issueKey: 'not-an-issue' },
        },
        { requestJiraAsUser, storage },
      ),
    ).rejects.toThrow(/valid Jira issue key/);

    await expect(
      handleTestWithIssueKey(
        {
          context: { extension: { project: { key: 'TEST' } } },
          payload: { issueKey: 'OTHER-5' },
        },
        { requestJiraAsUser, storage },
      ),
    ).rejects.toThrow(/belongs to project OTHER, not TEST/);
  });
});
