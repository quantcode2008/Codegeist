import { describe, expect, jest, test } from '@jest/globals';
import { assessAndApplyActions } from '../src/actions.js';
import { getLatestStorageKey } from '../src/context.js';
import {
  assertUserIsProjectAdmin,
  getActiveOverride,
  getOverrideStorageKey,
  saveIssueOverride,
} from '../src/overrides.js';
import { RISK_LEVELS } from '../src/types.js';
import { handler as validatorHandler } from '../src/validator.js';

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
    delete: jest.fn(async (key) => {
      store.delete(key);
    }),
  };
}

describe('admin override enforcement', () => {
  test('denies non-project-admins on the server', async () => {
    const requestJiraAsUser = jest.fn().mockResolvedValue(
      makeJsonResponse({
        permissions: { ADMINISTER_PROJECTS: { havePermission: false } },
      }),
    );
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-10')]: {
        issueKey: 'TEST-10',
        status: 'assessed',
        assessment: { score: 75, level: RISK_LEVELS.CRITICAL },
        assessedAt: '2026-12-19T00:00:00.000Z',
      },
    });

    await expect(
      assertUserIsProjectAdmin({ issueKey: 'TEST-10' }, requestJiraAsUser),
    ).rejects.toThrow(/Forbidden: only project administrators/);

    await expect(
      saveIssueOverride({
        issueKey: 'TEST-10',
        justification: 'Valid length justification from unauthorized user',
        requestJiraAsUser,
        storage,
      }),
    ).rejects.toThrow(/Forbidden/);
  });

  test('rejects justifications shorter than 15 non-whitespace characters', async () => {
    const requestJiraAsUser = jest.fn().mockResolvedValue(
      makeJsonResponse({
        permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
      }),
    );
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-11')]: {
        issueKey: 'TEST-11',
        status: 'assessed',
        assessment: { score: 75, level: RISK_LEVELS.CRITICAL },
        assessedAt: '2026-12-19T00:00:00.000Z',
      },
    });

    await expect(
      saveIssueOverride({
        issueKey: 'TEST-11',
        justification: '   too short   ',
        requestJiraAsUser,
        storage,
      }),
    ).rejects.toThrow(/at least 15 characters/);
  });

  test('stores who, when, why, and score when a project admin submits a valid override', async () => {
    const requestJiraAsUser = jest.fn(async (routeObj) => {
      if (routeObj.value.includes('mypermissions')) {
        return makeJsonResponse({
          permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
        });
      }
      if (routeObj.value === '/rest/api/3/myself') {
        return makeJsonResponse({
          accountId: 'acc-admin-1',
          displayName: 'Morgan Admin',
        });
      }
      throw new Error(`Unexpected route ${routeObj.value}`);
    });

    const assessedAt = '2026-12-19T00:00:00.000Z';
    const latestRecord = {
      issueKey: 'TEST-12',
      status: 'assessed',
      assessment: { score: 75, level: RISK_LEVELS.CRITICAL },
      assessedAt,
    };
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-12')]: latestRecord,
    });

    const saved = await saveIssueOverride({
      issueKey: 'TEST-12',
      justification: 'Verified rollback plan with SRE on call.',
      requestJiraAsUser,
      storage,
    });

    expect(saved).toMatchObject({
      issueKey: 'TEST-12',
      accountId: 'acc-admin-1',
      displayName: 'Morgan Admin',
      justification: 'Verified rollback plan with SRE on call.',
      score: 75,
      level: RISK_LEVELS.CRITICAL,
      assessedAt,
    });
    expect(typeof saved.overriddenAt).toBe('string');
    expect(storage.store.get(getOverrideStorageKey('TEST-12'))).toEqual(saved);
    expect(await getActiveOverride('TEST-12', latestRecord, storage)).toEqual(saved);
  });

  test('running a new assessment cancels the existing override and re-blocks if still >= threshold', async () => {
    const storage = createMemoryStorage({
      [getOverrideStorageKey('TEST-13')]: {
        issueKey: 'TEST-13',
        accountId: 'acc-admin-1',
        displayName: 'Morgan Admin',
        overriddenAt: '2026-12-19T00:00:00.000Z',
        justification: 'Earlier override before new risk appeared.',
        score: 70,
        level: RISK_LEVELS.CRITICAL,
        assessedAt: '2026-12-19T00:00:00.000Z',
      },
    });

    const requestJira = jest.fn(async (routeObj, opts) => {
      const path = routeObj.value;
      if (opts.method === 'GET' && path.startsWith('/rest/api/3/issue/TEST-13?fields=')) {
        return makeJsonResponse({
          key: 'TEST-13',
          self: 'https://example.atlassian.net/rest/api/3/issue/10013',
          fields: {
            project: { key: 'TEST' },
            components: [{ id: '1', name: 'core' }],
            issuelinks: [],
          },
        });
      }
      if (opts.method === 'GET' && path === '/rest/api/3/component/1') {
        return makeJsonResponse({ id: '1', name: 'core', lead: null });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/search/jql') {
        const { jql } = JSON.parse(opts.body);
        if (jql.includes('labels = "incident"')) {
          return makeJsonResponse({
            issues: [{ key: 'I-1' }, { key: 'I-2' }, { key: 'I-3' }],
          });
        }
        if (jql.includes('priority in (High, Highest)')) {
          return makeJsonResponse({
            issues: [{ key: 'B-1' }, { key: 'B-2' }, { key: 'B-3' }],
          });
        }
        return makeJsonResponse({ issues: [] });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/issue') {
        return makeJsonResponse({ key: 'TEST-900' });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/issueLink') {
        return makeJsonResponse({}, { status: 201 });
      }
      if (opts.method === 'GET' && path.startsWith('/rest/api/3/issue/TEST-13/comment')) {
        return makeJsonResponse({ comments: [], total: 0 });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/issue/TEST-13/comment') {
        return makeJsonResponse({ id: '555' });
      }
      throw new Error(`Unexpected Jira call: ${opts.method} ${path}`);
    });
    const requestConfluence = jest.fn().mockResolvedValue(makeJsonResponse({ results: [] }));

    const record = await assessAndApplyActions('TEST-13', {
      deps: { requestJira, requestConfluence, storage },
    });

    expect(record.assessment.score).toBe(85);
    expect(storage.store.get(getOverrideStorageKey('TEST-13'))).toBeUndefined();

    const gateCheck = await validatorHandler(
      { issue: { key: 'TEST-13', fields: { project: { key: 'TEST' } } } },
      { storage },
    );
    expect(gateCheck.result).toBe(false);
    expect(gateCheck.errorMessage).toContain('85/100');
  });
});
