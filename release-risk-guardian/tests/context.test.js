import { describe, expect, jest, test } from '@jest/globals';
import {
  assessAndSaveIssue,
  buildIssueContext,
  buildSuggestedReviewers,
  checkRunbooksPerComponent,
  extractUnresolvedBlockingLinks,
  fetchComponentLeads,
  getHistoryStorageKey,
  getLatestStorageKey,
  saveIssueAssessment,
  searchIssuesByJql,
} from '../src/context.js';
import { MAX_HISTORY_ENTRIES, RISK_LEVELS, SIGNAL_KEYS, SOURCE_STATUS } from '../src/types.js';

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

describe('extractUnresolvedBlockingLinks', () => {
  test('extracts only unresolved inward "is blocked by" links and excludes seed issue', () => {
    const links = [
      {
        type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
        inwardIssue: {
          key: 'TEST-20',
          fields: {
            summary: 'Unresolved blocker',
            status: { statusCategory: { key: 'indeterminate' } },
          },
        },
      },
      {
        type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
        inwardIssue: {
          key: 'TEST-21',
          fields: {
            summary: 'Already done blocker',
            status: { statusCategory: { key: 'done' } },
          },
        },
      },
      {
        type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
        outwardIssue: {
          key: 'TEST-22',
          fields: {
            summary: 'Issue blocked by seed (not blocking seed)',
            status: { statusCategory: { key: 'new' } },
          },
        },
      },
      {
        type: { name: 'Relates', inward: 'relates to', outward: 'relates to' },
        inwardIssue: {
          key: 'TEST-23',
          fields: {
            summary: 'Non-blocking relation',
            status: { statusCategory: { key: 'new' } },
          },
        },
      },
      {
        type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
        inwardIssue: {
          key: 'TEST-1',
          fields: {
            summary: 'Self link',
            status: { statusCategory: { key: 'new' } },
          },
        },
      },
    ];

    expect(extractUnresolvedBlockingLinks(links, 'TEST-1')).toEqual([
      { key: 'TEST-20', summary: 'Unresolved blocker' },
    ]);
  });
});

describe('searchIssuesByJql', () => {
  test('paginates with nextPageToken and excludes the seed issue', async () => {
    const requestJira = jest
      .fn()
      .mockResolvedValueOnce(
        makeJsonResponse({
          issues: [
            { key: 'TEST-1', fields: { summary: 'Seed issue should be skipped' } },
            { key: 'TEST-2', fields: { summary: 'First match' } },
          ],
          nextPageToken: 'page-2-token',
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          issues: [
            { key: 'TEST-2', fields: { summary: 'Duplicate key' } },
            { key: 'TEST-3', fields: { summary: 'Second page match' } },
          ],
        }),
      );

    const items = await searchIssuesByJql({
      requestJira,
      jql: 'project = "TEST"',
      excludeIssueKey: 'TEST-1',
    });

    expect(requestJira).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(requestJira.mock.calls[0][1].body);
    const secondBody = JSON.parse(requestJira.mock.calls[1][1].body);
    expect(firstBody.nextPageToken).toBeUndefined();
    expect(secondBody.nextPageToken).toBe('page-2-token');
    expect(requestJira.mock.calls[0][0].value).toBe('/rest/api/3/search/jql');

    expect(items).toEqual([
      { key: 'TEST-2', summary: 'First match', isResolved: false },
      { key: 'TEST-3', summary: 'Second page match', isResolved: false },
    ]);
  });
});

describe('checkRunbooksPerComponent', () => {
  test('returns exists: true when every component has a matching Confluence runbook page', async () => {
    const requestConfluence = jest
      .fn()
      .mockResolvedValue(makeJsonResponse({ results: [{ title: 'Runbook' }] }));

    const result = await checkRunbooksPerComponent({
      requestConfluence,
      components: ['payments', 'auth'],
    });

    expect(requestConfluence).toHaveBeenCalledTimes(2);
    expect(decodeURIComponent(requestConfluence.mock.calls[0][0].value)).toContain(
      'label = "runbook" AND label = "payments"',
    );
    expect(decodeURIComponent(requestConfluence.mock.calls[1][0].value)).toContain(
      'label = "runbook" AND label = "auth"',
    );
    expect(result).toEqual({
      status: SOURCE_STATUS.AVAILABLE,
      exists: true,
      component: 'payments, auth',
    });
  });

  test('returns exists: false naming the component(s) without a runbook', async () => {
    const requestConfluence = jest
      .fn()
      .mockResolvedValueOnce(makeJsonResponse({ results: [{ title: 'Payments Runbook' }] }))
      .mockResolvedValueOnce(makeJsonResponse({ results: [] }));

    const result = await checkRunbooksPerComponent({
      requestConfluence,
      components: ['payments', 'billing'],
    });

    expect(result).toEqual({
      status: SOURCE_STATUS.AVAILABLE,
      exists: false,
      component: 'billing',
    });
  });

  test('marks runbook unavailable if a Confluence request fails', async () => {
    const requestConfluence = jest
      .fn()
      .mockResolvedValueOnce(makeJsonResponse({ results: [{ title: 'Payments Runbook' }] }))
      .mockResolvedValueOnce(makeJsonResponse('Forbidden', { ok: false, status: 403 }));

    const result = await checkRunbooksPerComponent({
      requestConfluence,
      components: ['payments', 'billing'],
    });

    expect(result.status).toBe(SOURCE_STATUS.UNAVAILABLE);
    expect(result.exists).toBeNull();
    expect(result.error).toContain('HTTP 403');
  });
});

describe('buildIssueContext', () => {
  test('returns "cannot assess: no component" when the issue has no components', async () => {
    const requestJira = jest.fn().mockResolvedValueOnce(
      makeJsonResponse({
        key: 'TEST-10',
        fields: {
          project: { key: 'TEST' },
          components: [],
          issuelinks: [],
        },
      }),
    );
    const requestConfluence = jest.fn();

    const result = await buildIssueContext('TEST-10', {
      deps: { requestJira, requestConfluence },
    });

    expect(result).toEqual({
      status: 'cannot_assess',
      message: 'cannot assess: no component',
      issueKey: 'TEST-10',
      components: [],
      meta: {
        projectKey: 'TEST',
        siteBaseUrl: null,
        existingLinks: [],
        suggestedReviewers: [],
      },
    });
    expect(requestJira).toHaveBeenCalledTimes(1);
    expect(requestConfluence).not.toHaveBeenCalled();
  });

  test('runs Jira JQL and Confluence lookups in parallel and isolates partial failures into unavailable sources', async () => {
    const requestJira = jest.fn(async (routeObj, opts) => {
      if (opts.method === 'GET') {
        return makeJsonResponse({
          key: 'TEST-50',
          fields: {
            project: { key: 'TEST' },
            components: [{ name: 'payments' }],
            issuelinks: [
              {
                type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
                inwardIssue: {
                  key: 'TEST-49',
                  fields: {
                    summary: 'Blocking DB migration',
                    status: { statusCategory: { key: 'new' } },
                  },
                },
              },
            ],
          },
        });
      }

      const body = JSON.parse(opts.body);
      expect(body.jql).toContain('key != "TEST-50"');

      if (body.jql.includes('labels = "incident"')) {
        return makeJsonResponse({
          issues: [{ key: 'TEST-11', fields: { summary: 'Recent outage' } }],
        });
      }
      if (body.jql.includes('priority in (High, Highest)')) {
        return makeJsonResponse('Rate limited', { ok: false, status: 429 });
      }
      return makeJsonResponse({
        issues: [{ key: 'TEST-52', fields: { summary: 'Concurrent feature work' } }],
      });
    });

    const requestConfluence = jest.fn().mockRejectedValueOnce(new Error('Confluence network down'));

    const result = await buildIssueContext('TEST-50', {
      deps: { requestJira, requestConfluence },
    });

    expect(result.status).toBe('assessed');
    expect(result.context.incidents).toEqual({
      status: SOURCE_STATUS.AVAILABLE,
      items: [{ key: 'TEST-11', summary: 'Recent outage', isResolved: false }],
    });
    expect(result.context.openHighBugs.status).toBe(SOURCE_STATUS.UNAVAILABLE);
    expect(result.context.openHighBugs.error).toContain('HTTP 429');
    expect(result.context.inProgressItems).toEqual({
      status: SOURCE_STATUS.AVAILABLE,
      items: [{ key: 'TEST-52', summary: 'Concurrent feature work', isResolved: false }],
    });
    expect(result.context.blockingLinks).toEqual({
      status: SOURCE_STATUS.AVAILABLE,
      items: [{ key: 'TEST-49', summary: 'Blocking DB migration' }],
    });
    expect(result.context.runbook.status).toBe(SOURCE_STATUS.UNAVAILABLE);
    expect(result.context.runbook.error).toContain('Confluence network down');
  });
});

describe('saveIssueAssessment and assessAndSaveIssue', () => {
  test('saves latest assessment and maintains a capped short history in @forge/kvs', async () => {
    const existingHistory = Array.from({ length: MAX_HISTORY_ENTRIES }, (_, index) => ({
      issueKey: 'TEST-77',
      status: 'assessed',
      assessedAt: `2026-12-01T00:00:0${index}.000Z`,
    }));

    const storage = createMemoryStorage({
      [getHistoryStorageKey('TEST-77')]: existingHistory,
    });

    const newRecord = {
      issueKey: 'TEST-77',
      components: ['checkout'],
      status: 'assessed',
      message: null,
      assessment: { score: 25, level: RISK_LEVELS.LOW, reasons: [], missingSources: [] },
      assessedAt: '2026-12-17T12:00:00.000Z',
    };

    await saveIssueAssessment(newRecord, storage);

    expect(storage.store.get(getLatestStorageKey('TEST-77'))).toEqual(newRecord);
    const savedHistory = storage.store.get(getHistoryStorageKey('TEST-77'));
    expect(savedHistory).toHaveLength(MAX_HISTORY_ENTRIES);
    expect(savedHistory[0]).toEqual(newRecord);
  });

  test('assessAndSaveIssue scores live mocked context and marks failed source unavailable', async () => {
    const storage = createMemoryStorage();
    const requestJira = jest.fn(async (_routeObj, opts) => {
      if (opts.method === 'GET') {
        return makeJsonResponse({
          key: 'TEST-88',
          fields: {
            project: { key: 'TEST' },
            components: [{ name: 'api' }],
            issuelinks: [],
          },
        });
      }
      const { jql } = JSON.parse(opts.body);
      if (jql.includes('labels = "incident"')) {
        return makeJsonResponse({ issues: [{ key: 'TEST-12', fields: { summary: 'API down' } }] });
      }
      if (jql.includes('priority in (High, Highest)')) {
        return makeJsonResponse({ issues: [{ key: 'TEST-15', fields: { summary: 'High bug' } }] });
      }
      return makeJsonResponse({ issues: [] });
    });
    const requestConfluence = jest
      .fn()
      .mockResolvedValueOnce(makeJsonResponse({ results: [] }));

    const record = await assessAndSaveIssue('TEST-88', {
      deps: { requestJira, requestConfluence, storage },
    });

    expect(record.status).toBe('assessed');
    expect(record.components).toEqual(['api']);
    // 1 incident (+15) + 1 high bug (+10) + missing runbook (+10) = 35 Medium
    expect(record.assessment.score).toBe(35);
    expect(record.assessment.level).toBe(RISK_LEVELS.MEDIUM);
    expect(record.assessment.missingSources).toEqual([]);
    expect(record.assessment.reasons.map((r) => r.rule)).toEqual([
      SIGNAL_KEYS.INCIDENTS,
      SIGNAL_KEYS.OPEN_HIGH_BUGS,
      SIGNAL_KEYS.RUNBOOK,
    ]);
    expect(storage.store.get(getLatestStorageKey('TEST-88'))).toEqual(record);
    expect(storage.store.get(getHistoryStorageKey('TEST-88'))).toEqual([record]);
  });
});

describe('fetchComponentLeads and buildSuggestedReviewers', () => {
  test('fetches component leads and suggests up to 3 deduplicated reviewers with reasons', async () => {
    const requestJira = jest.fn().mockResolvedValueOnce(
      makeJsonResponse({
        id: '10',
        name: 'payments',
        lead: { accountId: 'acc-lead', displayName: 'Pat Lead' },
      }),
    );

    const componentLeads = await fetchComponentLeads({
      requestJira,
      componentRefs: [{ id: '10', name: 'payments' }],
    });

    const suggestions = buildSuggestedReviewers({
      componentLeads,
      incidents: [
        {
          key: 'TEST-1',
          isResolved: true,
          assignee: { accountId: 'acc-lead', displayName: 'Pat Lead' },
        },
        {
          key: 'TEST-2',
          isResolved: false,
          assignee: { accountId: 'acc-open', displayName: 'Open Owner' },
        },
        {
          key: 'TEST-3',
          isResolved: true,
          assignee: { accountId: 'acc-r1', displayName: 'Sam Resolver' },
        },
        {
          key: 'TEST-4',
          isResolved: true,
          assignee: { accountId: 'acc-r2', displayName: 'Taylor Dev' },
        },
        {
          key: 'TEST-5',
          isResolved: true,
          assignee: { accountId: 'acc-r3', displayName: 'Morgan Extra' },
        },
      ],
    });

    expect(suggestions).toHaveLength(3);
    expect(suggestions[0]).toEqual({
      accountId: 'acc-lead',
      displayName: 'Pat Lead',
      reason: 'Component lead for "payments"; Resolved recent incident TEST-1',
    });
    expect(suggestions[1]).toEqual({
      accountId: 'acc-r1',
      displayName: 'Sam Resolver',
      reason: 'Resolved recent incident TEST-3',
    });
    expect(suggestions[2]).toEqual({
      accountId: 'acc-r2',
      displayName: 'Taylor Dev',
      reason: 'Resolved recent incident TEST-4',
    });
  });

  test('retries HTTP 429 with Retry-After and surfaces component lead lookup failures', async () => {
    let searchCalls = 0;
    const sleep = jest.fn(async () => {});
    const requestJira = jest.fn(async (routeObj, opts) => {
      const path = routeObj.value;
      if (opts.method === 'GET' && path.startsWith('/rest/api/3/issue/TEST-71?fields=')) {
        return makeJsonResponse({
          key: 'TEST-71',
          fields: {
            project: { key: 'TEST' },
            components: [{ id: '10', name: 'payments' }],
            issuelinks: [],
          },
        });
      }
      if (opts.method === 'GET' && path === '/rest/api/3/component/10') {
        return makeJsonResponse('Forbidden component', { ok: false, status: 403 });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/search/jql') {
        searchCalls += 1;
        if (searchCalls === 1) {
          return {
            ok: false,
            status: 429,
            headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? '1' : null) },
            json: async () => ({}),
            text: async () => 'Rate limited',
          };
        }
        return makeJsonResponse({ issues: [] });
      }
      return makeJsonResponse({ baseUrl: 'https://example.atlassian.net' });
    });
    const requestConfluence = jest
      .fn()
      .mockResolvedValueOnce(makeJsonResponse({ results: [{ title: 'Payments Runbook' }] }));

    const result = await buildIssueContext('TEST-71', {
      retryOptions: { sleep, baseDelayMs: 5, maxRetries: 1 },
      deps: { requestJira, requestConfluence },
    });

    expect(result.status).toBe('assessed');
    expect(result.context.incidents.status).toBe(SOURCE_STATUS.AVAILABLE);
    expect(sleep).toHaveBeenCalledWith(1000);
    expect(result.meta.componentLeadWarnings).toHaveLength(1);
    expect(result.meta.componentLeadWarnings[0]).toContain('payments');
  });
});
