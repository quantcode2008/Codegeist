import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { getHistoryStorageKey, getLatestStorageKey } from '../src/context.js';
import { handler, hasStatusChangedTo } from '../src/trigger.js';
import { RISK_LEVELS, SOURCE_STATUS } from '../src/types.js';

function makeJsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function createMemoryStorage() {
  const store = new Map();
  return {
    store,
    get: jest.fn(async (key) => store.get(key)),
    set: jest.fn(async (key, value) => {
      store.set(key, value);
    }),
  };
}

describe('hasStatusChangedTo', () => {
  test('returns true when changelog shows status changed to Ready for Release', () => {
    const event = {
      changelog: {
        items: [
          {
            field: 'status',
            fieldId: 'status',
            fromString: 'In Progress',
            toString: 'Ready for Release',
          },
        ],
      },
    };

    expect(hasStatusChangedTo(event)).toBe(true);
  });

  test('supports changelog items that only provide field: "status"', () => {
    const event = {
      changelog: {
        items: [
          {
            field: 'status',
            fromString: 'To Do',
            toString: 'Ready for Release',
          },
        ],
      },
    };

    expect(hasStatusChangedTo(event)).toBe(true);
  });

  test('returns false for non-matching status changes', () => {
    const event = {
      changelog: {
        items: [
          {
            fieldId: 'status',
            fromString: 'To Do',
            toString: 'In Progress',
          },
        ],
      },
    };

    expect(hasStatusChangedTo(event)).toBe(false);
  });

  test('returns false when fromString and toString are both Ready for Release', () => {
    const event = {
      changelog: {
        items: [
          {
            fieldId: 'status',
            fromString: 'Ready for Release',
            toString: 'Ready for Release',
          },
        ],
      },
    };

    expect(hasStatusChangedTo(event)).toBe(false);
  });

  test('returns false when other fields change without a status change', () => {
    const event = {
      changelog: {
        items: [
          {
            fieldId: 'summary',
            fromString: 'Old title',
            toString: 'New title',
          },
        ],
      },
    };

    expect(hasStatusChangedTo(event)).toBe(false);
  });

  test('returns false when changelog or items are missing', () => {
    expect(hasStatusChangedTo(undefined)).toBe(false);
    expect(hasStatusChangedTo({})).toBe(false);
    expect(hasStatusChangedTo({ changelog: {} })).toBe(false);
  });
});

describe('trigger handler', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('skips non-matching status updates without logging an assessment', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const storage = createMemoryStorage();

    const result = await handler(
      {
        issue: { key: 'TEST-50' },
        changelog: {
          items: [
            {
              fieldId: 'status',
              fromString: 'To Do',
              toString: 'In Review',
            },
          ],
        },
      },
      { deps: { storage } },
    );

    expect(result).toEqual({ skipped: true });
    expect(logSpy).not.toHaveBeenCalled();
  });

  test('logs and persists "cannot assess: no component" when issue has no components', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const storage = createMemoryStorage();
    const requestJira = jest.fn(async (routeObj, opts) => {
      const path = routeObj.value;
      if (opts.method === 'GET' && path.startsWith('/rest/api/3/issue/TEST-98?fields=')) {
        return makeJsonResponse({
          key: 'TEST-98',
          fields: { project: { key: 'TEST' }, components: [], issuelinks: [] },
        });
      }
      if (opts.method === 'GET' && path.startsWith('/rest/api/3/issue/TEST-98/comment')) {
        return makeJsonResponse({ comments: [], total: 0 });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/issue/TEST-98/comment') {
        return makeJsonResponse({ id: '301' });
      }
      throw new Error(`Unexpected Jira call: ${opts.method} ${path}`);
    });
    const requestConfluence = jest.fn();

    const result = await handler(
      {
        issue: { key: 'TEST-98' },
        changelog: {
          items: [
            {
              fieldId: 'status',
              fromString: 'In Review',
              toString: 'Ready for Release',
            },
          ],
        },
      },
      { deps: { requestJira, requestConfluence, storage } },
    );

    expect(result.skipped).toBe(false);
    expect(result.status).toBe('cannot_assess');
    expect(result.message).toBe('cannot assess: no component');
    expect(result.assessment).toBeNull();
    expect(result.commentId).toBe('301');
    expect(storage.store.get(getLatestStorageKey('TEST-98')).message).toBe(
      'cannot assess: no component',
    );
    expect(logSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(logSpy.mock.calls[0][0]);
    expect(logged.message).toBe('cannot assess: no component');
  });

  test('fetches context, scores, posts one comment, persists to @forge/kvs, and logs when status changes to Ready for Release', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const storage = createMemoryStorage();
    const requestJira = jest.fn(async (routeObj, opts) => {
      const path = routeObj.value;
      if (opts.method === 'GET' && path.startsWith('/rest/api/3/issue/TEST-99?fields=')) {
        return makeJsonResponse({
          key: 'TEST-99',
          self: 'https://example.atlassian.net/rest/api/3/issue/10099',
          fields: {
            project: { key: 'TEST' },
            components: [{ id: '1', name: 'billing' }],
            issuelinks: [],
          },
        });
      }
      if (opts.method === 'GET' && path === '/rest/api/3/component/1') {
        return makeJsonResponse({ id: '1', name: 'billing', lead: null });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/search/jql') {
        return makeJsonResponse({ issues: [] });
      }
      if (opts.method === 'GET' && path.startsWith('/rest/api/3/issue/TEST-99/comment')) {
        return makeJsonResponse({ comments: [], total: 0 });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/issue/TEST-99/comment') {
        return makeJsonResponse({ id: '401' });
      }
      throw new Error(`Unexpected Jira call: ${opts.method} ${path}`);
    });
    const requestConfluence = jest
      .fn()
      .mockResolvedValueOnce(makeJsonResponse({ results: [{ title: 'Billing Runbook' }] }));

    const result = await handler(
      {
        issue: { key: 'TEST-99' },
        changelog: {
          items: [
            {
              fieldId: 'status',
              fromString: 'In Review',
              toString: 'Ready for Release',
            },
          ],
        },
      },
      { deps: { requestJira, requestConfluence, storage } },
    );

    expect(result.skipped).toBe(false);
    expect(result.issueKey).toBe('TEST-99');
    expect(result.status).toBe('assessed');
    expect(result.commentId).toBe('401');
    expect(result.checklistIssueKey).toBeNull();
    expect(result.assessment).toEqual({
      score: 0,
      level: RISK_LEVELS.LOW,
      reasons: [],
      missingSources: [],
    });

    expect(storage.store.get(getLatestStorageKey('TEST-99')).assessment).toEqual(result.assessment);
    expect(storage.store.get(getHistoryStorageKey('TEST-99'))).toHaveLength(1);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(logSpy.mock.calls[0][0]);
    expect(logged.issueKey).toBe('TEST-99');
    expect(logged.assessment).toEqual(result.assessment);
  });

  test('marks all sources unavailable when reading the seed issue fails', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const storage = createMemoryStorage();
    const requestJira = jest.fn(async (routeObj, opts) => {
      if (opts.method === 'GET' && routeObj.value.startsWith('/rest/api/3/issue/TEST-101?fields=')) {
        throw new Error('Jira API unreachable');
      }
      if (opts.method === 'GET' && routeObj.value.startsWith('/rest/api/3/issue/TEST-101/comment')) {
        return makeJsonResponse({ comments: [], total: 0 });
      }
      if (opts.method === 'POST' && routeObj.value === '/rest/api/3/issue/TEST-101/comment') {
        return makeJsonResponse({ id: '501' });
      }
      throw new Error(`Unexpected Jira call: ${opts.method} ${routeObj.value}`);
    });
    const requestConfluence = jest.fn();

    const result = await handler(
      {
        issue: { key: 'TEST-101' },
        changelog: {
          items: [
            {
              fieldId: 'status',
              fromString: 'In Progress',
              toString: 'Ready for Release',
            },
          ],
        },
      },
      { deps: { requestJira, requestConfluence, storage } },
    );

    expect(result.assessment.missingSources).toHaveLength(5);
    expect(
      result.assessment.missingSources.every((item) => item.status === SOURCE_STATUS.UNAVAILABLE),
    ).toBe(true);
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  test('trims whitespace in status comparisons and deduplicates identical changelog events', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const storage = createMemoryStorage();
    const requestJira = jest.fn(async (routeObj, opts) => {
      if (opts.method === 'GET' && routeObj.value.startsWith('/rest/api/3/issue/TEST-102?fields=')) {
        return makeJsonResponse({
          key: 'TEST-102',
          fields: { project: { key: 'TEST' }, components: [], issuelinks: [] },
        });
      }
      if (opts.method === 'GET' && routeObj.value.startsWith('/rest/api/3/issue/TEST-102/comment')) {
        return makeJsonResponse({ comments: [], total: 0 });
      }
      if (opts.method === 'POST' && routeObj.value === '/rest/api/3/issue/TEST-102/comment') {
        return makeJsonResponse({ id: '601' });
      }
      throw new Error(`Unexpected Jira call: ${opts.method} ${routeObj.value}`);
    });

    const eventPayload = {
      issue: { key: 'TEST-102' },
      changelog: {
        id: 'cl-777',
        items: [
          {
            fieldId: 'status',
            fromString: 'In Progress',
            toString: ' Ready for Release ',
          },
        ],
      },
    };

    const first = await handler(eventPayload, { deps: { requestJira, storage } });
    expect(first.skipped).toBe(false);

    const duplicate = await handler(eventPayload, { deps: { requestJira, storage } });
    expect(duplicate).toEqual({ skipped: true, duplicate: true, changelogId: 'cl-777' });
    expect(logSpy).toHaveBeenCalledTimes(1);
  });
});
