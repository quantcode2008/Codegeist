import { describe, expect, jest, test } from '@jest/globals';
import {
  assessAndApplyActions,
  buildAssessmentCommentAdf,
  buildChecklistDescriptionAdf,
  buildChecklistItems,
  buildCommentMarker,
  ensureChecklistTask,
  getChecklistStorageKey,
  getCommentStorageKey,
  upsertAssessmentComment,
} from '../src/actions.js';
import { RISK_LEVELS, SIGNAL_KEYS } from '../src/types.js';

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

function makeRecord(overrides = {}) {
  return {
    issueKey: 'TEST-10',
    components: ['payments'],
    status: 'assessed',
    message: null,
    assessment: {
      score: 60,
      level: RISK_LEVELS.HIGH,
      reasons: [
        {
          rule: SIGNAL_KEYS.INCIDENTS,
          points: 30,
          summary: 'Recent incident(s): 2 found (+30 pts)',
          issueKeys: ['TEST-1', 'TEST-2'],
        },
        {
          rule: SIGNAL_KEYS.OPEN_HIGH_BUGS,
          points: 20,
          summary: 'Open High/Highest non-incident bug(s): 2 found (+20 pts)',
          issueKeys: ['TEST-3', 'TEST-4'],
        },
        {
          rule: SIGNAL_KEYS.RUNBOOK,
          points: 10,
          summary: 'Missing Confluence runbook page (+10 pts)',
          issueKeys: [],
        },
      ],
      missingSources: [],
    },
    suggestedReviewers: [
      {
        accountId: 'acc-lead',
        displayName: 'Alex Lead',
        reason: 'Component lead for "payments"',
      },
    ],
    siteBaseUrl: 'https://example.atlassian.net',
    commentId: null,
    checklistIssueKey: null,
    actionWarnings: [],
    assessedAt: '2026-12-18T00:00:00.000Z',
    ...overrides,
  };
}

describe('upsertAssessmentComment', () => {
  test('posts a new comment on first run and updates the same comment on subsequent runs', async () => {
    const storage = createMemoryStorage();
    const requestJira = jest
      .fn()
      // 1st run: GET existing comments -> empty
      .mockResolvedValueOnce(makeJsonResponse({ comments: [], total: 0 }))
      // 1st run: POST comment -> id 5001
      .mockResolvedValueOnce(makeJsonResponse({ id: '5001' }))
      // 2nd run: PUT comment/5001
      .mockResolvedValueOnce(makeJsonResponse({ id: '5001' }));

    const record = makeRecord();

    const first = await upsertAssessmentComment({
      issueKey: 'TEST-10',
      record,
      requestJira,
      storage,
    });
    expect(first).toEqual({ commentId: '5001', action: 'created' });
    expect(storage.store.get(getCommentStorageKey('TEST-10'))).toBe('5001');

    const second = await upsertAssessmentComment({
      issueKey: 'TEST-10',
      record,
      requestJira,
      storage,
    });
    expect(second).toEqual({ commentId: '5001', action: 'updated' });
    expect(requestJira).toHaveBeenCalledTimes(3);
    expect(requestJira.mock.calls[2][0].value).toBe('/rest/api/3/issue/TEST-10/comment/5001');
    expect(requestJira.mock.calls[2][1].method).toBe('PUT');
  });

  test('adopts an existing marker comment when KVS has no stored commentId', async () => {
    const storage = createMemoryStorage();
    const existingBody = buildAssessmentCommentAdf(makeRecord());
    const requestJira = jest
      .fn()
      .mockResolvedValueOnce(
        makeJsonResponse({
          comments: [{ id: '888', body: existingBody }],
          total: 1,
        }),
      )
      .mockResolvedValueOnce(makeJsonResponse({ id: '888' }));

    const outcome = await upsertAssessmentComment({
      issueKey: 'TEST-10',
      record: makeRecord(),
      requestJira,
      storage,
    });

    expect(outcome).toEqual({ commentId: '888', action: 'updated' });
    expect(requestJira.mock.calls[1][0].value).toBe('/rest/api/3/issue/TEST-10/comment/888');
    expect(requestJira.mock.calls[1][1].method).toBe('PUT');
    expect(JSON.stringify(existingBody)).toContain(buildCommentMarker('TEST-10'));
  });

  test('re-posts a comment if the previously stored commentId was deleted (404)', async () => {
    const storage = createMemoryStorage({
      [getCommentStorageKey('TEST-10')]: '4040',
    });
    const requestJira = jest
      .fn()
      .mockResolvedValueOnce(makeJsonResponse('Not found', { ok: false, status: 404 }))
      .mockResolvedValueOnce(makeJsonResponse({ id: '9001' }));

    const outcome = await upsertAssessmentComment({
      issueKey: 'TEST-10',
      record: makeRecord(),
      requestJira,
      storage,
    });

    expect(outcome).toEqual({ commentId: '9001', action: 'created' });
    expect(storage.store.get(getCommentStorageKey('TEST-10'))).toBe('9001');
  });
});

describe('ensureChecklistTask', () => {
  test('does not create a checklist Task when level is Low or Medium', async () => {
    const storage = createMemoryStorage();
    const requestJira = jest.fn();

    const lowRecord = makeRecord({
      assessment: { score: 20, level: RISK_LEVELS.LOW, reasons: [], missingSources: [] },
    });
    const medRecord = makeRecord({
      assessment: { score: 40, level: RISK_LEVELS.MEDIUM, reasons: [], missingSources: [] },
    });

    expect(
      await ensureChecklistTask({
        issueKey: 'TEST-10',
        projectKey: 'TEST',
        record: lowRecord,
        requestJira,
        storage,
      }),
    ).toEqual({ checklistIssueKey: null, action: 'not_needed' });

    expect(
      await ensureChecklistTask({
        issueKey: 'TEST-10',
        projectKey: 'TEST',
        record: medRecord,
        requestJira,
        storage,
      }),
    ).toEqual({ checklistIssueKey: null, action: 'not_needed' });

    expect(requestJira).not.toHaveBeenCalled();
  });

  test('creates and links one Task for High/Critical with items from reasons and runbooks, and never creates a second one', async () => {
    const storage = createMemoryStorage();
    const requestJira = jest
      .fn()
      // 1st run: POST /rest/api/3/issue
      .mockResolvedValueOnce(makeJsonResponse({ id: '10050', key: 'TEST-50' }))
      // 1st run: POST /rest/api/3/issueLink
      .mockResolvedValueOnce(makeJsonResponse({}, { status: 201 }))
      // 2nd run: GET /rest/api/3/issue/TEST-50?fields=key
      .mockResolvedValueOnce(makeJsonResponse({ id: '10050', key: 'TEST-50' }));

    const record = makeRecord();

    const first = await ensureChecklistTask({
      issueKey: 'TEST-10',
      projectKey: 'TEST',
      record,
      requestJira,
      storage,
    });
    expect(first).toEqual({ checklistIssueKey: 'TEST-50', action: 'created' });
    expect(storage.store.get(getChecklistStorageKey('TEST-10'))).toBe('TEST-50');

    const createPayload = JSON.parse(requestJira.mock.calls[0][1].body);
    expect(createPayload.fields.issuetype).toEqual({ name: 'Task' });
    expect(createPayload.fields.project).toEqual({ key: 'TEST' });
    const descText = JSON.stringify(createPayload.fields.description);
    expect(descText).toContain('taskList');
    expect(descText).toContain('TEST-1, TEST-2');
    expect(descText).toContain('TEST-3, TEST-4');
    expect(descText).toContain('runbook');

    const linkPayload = JSON.parse(requestJira.mock.calls[1][1].body);
    expect(linkPayload).toEqual({
      type: { name: 'Relates' },
      inwardIssue: { key: 'TEST-50' },
      outwardIssue: { key: 'TEST-10' },
    });

    const second = await ensureChecklistTask({
      issueKey: 'TEST-10',
      projectKey: 'TEST',
      record,
      requestJira,
      storage,
    });
    expect(second).toEqual({ checklistIssueKey: 'TEST-50', action: 'existing' });
    expect(requestJira).toHaveBeenCalledTimes(3);
  });

  test('reuses an existing linked checklist Task even if KVS did not store it yet', async () => {
    const storage = createMemoryStorage();
    const requestJira = jest.fn();

    const outcome = await ensureChecklistTask({
      issueKey: 'TEST-10',
      projectKey: 'TEST',
      record: makeRecord({
        assessment: { score: 75, level: RISK_LEVELS.CRITICAL, reasons: [], missingSources: [] },
      }),
      existingLinks: [
        {
          type: { name: 'Relates' },
          inwardIssue: {
            key: 'TEST-60',
            fields: { summary: 'Release Risk Checklist: TEST-10 (High)' },
          },
        },
      ],
      requestJira,
      storage,
    });

    expect(outcome).toEqual({ checklistIssueKey: 'TEST-60', action: 'existing' });
    expect(storage.store.get(getChecklistStorageKey('TEST-10'))).toBe('TEST-60');
    expect(requestJira).not.toHaveBeenCalled();
  });
});

describe('buildChecklistItems & buildChecklistDescriptionAdf', () => {
  test('includes runbook verification step when runbook exists and reasons are present', () => {
    const record = makeRecord({
      assessment: {
        score: 50,
        level: RISK_LEVELS.HIGH,
        reasons: [
          {
            rule: SIGNAL_KEYS.INCIDENTS,
            points: 45,
            summary: 'Recent incident(s): 3 found (+45 pts)',
            issueKeys: ['TEST-1', 'TEST-2', 'TEST-3'],
          },
          {
            rule: SIGNAL_KEYS.BLOCKING_LINKS,
            points: 5,
            summary: 'Unresolved blocking link(s): 1 found (+5 pts)',
            issueKeys: ['TEST-9'],
          },
        ],
        missingSources: [],
      },
    });

    const items = buildChecklistItems(record);
    expect(items.some((i) => i.includes('TEST-1, TEST-2, TEST-3'))).toBe(true);
    expect(items.some((i) => i.includes('TEST-9'))).toBe(true);
    expect(items.some((i) => i.includes('Confluence runbook'))).toBe(true);

    const adf = buildChecklistDescriptionAdf(record);
    expect(adf.type).toBe('doc');
    expect(adf.content[1].type).toBe('taskList');
    expect(adf.content[1].content).toHaveLength(items.length);
  });
});

describe('assessAndApplyActions', () => {
  test('runs end-to-end assessment, creates checklist for Critical, posts comment, and updates on re-run without duplicates', async () => {
    const storage = createMemoryStorage();
    let createdTaskCount = 0;
    let commentCount = 0;

    const requestJira = jest.fn(async (routeObj, opts) => {
      const path = routeObj.value;
      if (opts.method === 'GET' && path.startsWith('/rest/api/3/issue/TEST-77?fields=')) {
        return makeJsonResponse({
          key: 'TEST-77',
          self: 'https://example.atlassian.net/rest/api/3/issue/10077',
          fields: {
            project: { key: 'TEST' },
            components: [{ id: '1', name: 'core' }],
            issuelinks: [
              {
                type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
                inwardIssue: {
                  key: 'TEST-70',
                  fields: { summary: 'Blocker', status: { statusCategory: { key: 'new' } } },
                },
              },
            ],
          },
        });
      }
      if (opts.method === 'GET' && path === '/rest/api/3/component/1') {
        return makeJsonResponse({
          id: '1',
          name: 'core',
          lead: { accountId: 'acc-lead', displayName: 'Core Lead' },
        });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/search/jql') {
        const { jql } = JSON.parse(opts.body);
        if (jql.includes('labels = "incident"')) {
          return makeJsonResponse({
            issues: [
              { key: 'I-1', fields: { status: { statusCategory: { key: 'done' } }, assignee: { accountId: 'acc-1', displayName: 'Dev One' } } },
              { key: 'I-2', fields: { status: { statusCategory: { key: 'done' } }, assignee: { accountId: 'acc-2', displayName: 'Dev Two' } } },
              { key: 'I-3', fields: { status: { statusCategory: { key: 'done' } }, assignee: { accountId: 'acc-3', displayName: 'Dev Three' } } },
            ],
          });
        }
        if (jql.includes('priority in (High, Highest)')) {
          return makeJsonResponse({
            issues: [{ key: 'B-1' }, { key: 'B-2' }],
          });
        }
        return makeJsonResponse({ issues: [] });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/issue') {
        createdTaskCount += 1;
        return makeJsonResponse({ key: 'TEST-900' });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/issueLink') {
        return makeJsonResponse({}, { status: 201 });
      }
      if (opts.method === 'GET' && path.startsWith('/rest/api/3/issue/TEST-900')) {
        return makeJsonResponse({ key: 'TEST-900' });
      }
      if (opts.method === 'GET' && path.startsWith('/rest/api/3/issue/TEST-77/comment')) {
        return makeJsonResponse({ comments: [], total: 0 });
      }
      if (opts.method === 'POST' && path === '/rest/api/3/issue/TEST-77/comment') {
        commentCount += 1;
        return makeJsonResponse({ id: '7001' });
      }
      if (opts.method === 'PUT' && path === '/rest/api/3/issue/TEST-77/comment/7001') {
        return makeJsonResponse({ id: '7001' });
      }
      throw new Error(`Unexpected Jira call: ${opts.method} ${path}`);
    });

    const requestConfluence = jest.fn().mockResolvedValue(makeJsonResponse({ results: [] }));

    // 45 (3 incidents) + 20 (2 high bugs) + 5 (1 blocker) + 10 (no runbook) = 80 Critical
    const first = await assessAndApplyActions('TEST-77', {
      deps: { requestJira, requestConfluence, storage },
    });
    expect(first.assessment.score).toBe(80);
    expect(first.assessment.level).toBe(RISK_LEVELS.CRITICAL);
    expect(first.checklistIssueKey).toBe('TEST-900');
    expect(first.commentId).toBe('7001');
    expect(first.suggestedReviewers).toHaveLength(3);

    const second = await assessAndApplyActions('TEST-77', {
      deps: { requestJira, requestConfluence, storage },
    });
    expect(second.checklistIssueKey).toBe('TEST-900');
    expect(second.commentId).toBe('7001');
    expect(createdTaskCount).toBe(1);
    expect(commentCount).toBe(1);
  });

  test('saves created checklist key before linking so failed link never orphans or duplicates a second Task', async () => {
    const storage = createMemoryStorage();
    let createCalls = 0;
    const requestJira = jest
      .fn()
      .mockImplementationOnce(async () => {
        createCalls += 1;
        return makeJsonResponse({ id: '10080', key: 'TEST-80' });
      })
      .mockResolvedValueOnce(makeJsonResponse('Link failed', { ok: false, status: 500 }))
      .mockResolvedValueOnce(makeJsonResponse({ id: '10080', key: 'TEST-80' }));

    const first = await ensureChecklistTask({
      issueKey: 'TEST-10',
      projectKey: 'TEST',
      record: makeRecord(),
      requestJira,
      storage,
      retryOptions: { maxRetries: 0 },
    });

    expect(first.checklistIssueKey).toBe('TEST-80');
    expect(first.action).toBe('created');
    expect(first.linkWarning).toContain('failed to link');
    expect(storage.store.get(getChecklistStorageKey('TEST-10'))).toBe('TEST-80');

    const second = await ensureChecklistTask({
      issueKey: 'TEST-10',
      projectKey: 'TEST',
      record: makeRecord(),
      requestJira,
      storage,
      retryOptions: { maxRetries: 0 },
    });
    expect(second).toEqual({ checklistIssueKey: 'TEST-80', action: 'existing' });
    expect(createCalls).toBe(1);
  });

  test('buildAssessmentCommentAdf labels all-unavailable results as Unavailable instead of 0/100 (Low)', () => {
    const unavailableRecord = makeRecord({
      components: [],
      assessment: {
        score: 0,
        level: RISK_LEVELS.LOW,
        reasons: [],
        missingSources: [
          { source: SIGNAL_KEYS.INCIDENTS, status: 'unavailable' },
          { source: SIGNAL_KEYS.OPEN_HIGH_BUGS, status: 'unavailable' },
          { source: SIGNAL_KEYS.IN_PROGRESS_ITEMS, status: 'unavailable' },
          { source: SIGNAL_KEYS.BLOCKING_LINKS, status: 'unavailable' },
          { source: SIGNAL_KEYS.RUNBOOK, status: 'unavailable' },
        ],
      },
    });

    const text = JSON.stringify(buildAssessmentCommentAdf(unavailableRecord));
    expect(text).toContain('Risk Score: Unavailable');
    expect(text).not.toContain('0/100 (Low)');
    expect(text).toContain('Recent Incidents');
  });
});
