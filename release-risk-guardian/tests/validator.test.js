import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { getLatestStorageKey } from '../src/context.js';
import { getOverrideStorageKey } from '../src/overrides.js';
import { getProjectSettingsStorageKey } from '../src/settings.js';
import { RISK_LEVELS } from '../src/types.js';
import { handler } from '../src/validator.js';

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

describe('workflow validator', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('allows transition and logs warning when no assessment exists', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = createMemoryStorage();

    const result = await handler(
      { issue: { key: 'TEST-1', fields: { project: { key: 'TEST' } } } },
      { storage },
    );

    expect(result).toEqual({ result: true });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('workflow_validator_no_assessment');
  });

  test('allows transition and logs warning when stored status is cannot_assess', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-2')]: {
        issueKey: 'TEST-2',
        status: 'cannot_assess',
        message: 'cannot assess: no component',
        assessment: null,
      },
    });

    const result = await handler(
      { issue: { key: 'TEST-2', fields: { project: { key: 'TEST' } } } },
      { storage },
    );

    expect(result).toEqual({ result: true });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  test('allows transition when score is below configured threshold', async () => {
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-3')]: {
        issueKey: 'TEST-3',
        status: 'assessed',
        assessment: { score: 45, level: RISK_LEVELS.MEDIUM },
        assessedAt: '2026-12-19T00:00:00.000Z',
      },
      [getProjectSettingsStorageKey('TEST')]: {
        targetStatus: 'Ready for Release',
        blockThreshold: 50,
        lookbackDays: 14,
        createChecklistTask: true,
      },
    });

    const result = await handler(
      { issue: { key: 'TEST-3', fields: { project: { key: 'TEST' } } } },
      { storage },
    );

    expect(result).toEqual({ result: true });
  });

  test('blocks transition with clear error message when score >= threshold and no override exists', async () => {
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-4')]: {
        issueKey: 'TEST-4',
        status: 'assessed',
        assessment: { score: 70, level: RISK_LEVELS.CRITICAL },
        assessedAt: '2026-12-19T00:00:00.000Z',
      },
    });

    const result = await handler(
      { issue: { key: 'TEST-4', fields: { project: { key: 'TEST' } } } },
      { storage },
    );

    expect(result.result).toBe(false);
    expect(result.errorMessage).toContain('70/100');
    expect(result.errorMessage).toContain('Critical');
    expect(result.errorMessage).toContain('70');
  });

  test('allows transition when a valid admin override matches the current assessment', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const assessedAt = '2026-12-19T00:00:00.000Z';
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-5')]: {
        issueKey: 'TEST-5',
        status: 'assessed',
        assessment: { score: 85, level: RISK_LEVELS.CRITICAL },
        assessedAt,
      },
      [getOverrideStorageKey('TEST-5')]: {
        issueKey: 'TEST-5',
        accountId: 'acc-admin',
        displayName: 'Project Admin',
        overriddenAt: '2026-12-19T00:05:00.000Z',
        justification: 'Hotfix approved by incident commander after canary pass.',
        score: 85,
        level: RISK_LEVELS.CRITICAL,
        assessedAt,
      },
    });

    const result = await handler(
      { issue: { key: 'TEST-5', fields: { project: { key: 'TEST' } } } },
      { storage },
    );

    expect(result).toEqual({ result: true });
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls[0][0]).toContain('workflow_validator_override_allowed');
  });

  test('blocks transition if stored override is stale (different assessedAt)', async () => {
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-6')]: {
        issueKey: 'TEST-6',
        status: 'assessed',
        assessment: { score: 80, level: RISK_LEVELS.CRITICAL },
        assessedAt: '2026-12-19T01:00:00.000Z',
      },
      [getOverrideStorageKey('TEST-6')]: {
        issueKey: 'TEST-6',
        accountId: 'acc-admin',
        displayName: 'Project Admin',
        overriddenAt: '2026-12-19T00:05:00.000Z',
        justification: 'Previous override that should no longer apply.',
        score: 75,
        level: RISK_LEVELS.CRITICAL,
        assessedAt: '2026-12-19T00:00:00.000Z',
      },
    });

    const result = await handler(
      { issue: { key: 'TEST-6', fields: { project: { key: 'TEST' } } } },
      { storage },
    );

    expect(result.result).toBe(false);
    expect(result.errorMessage).toContain('80/100');
  });

  test('logs warning when allowing an assessment with unavailable sources', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = createMemoryStorage({
      [getLatestStorageKey('TEST-7')]: {
        issueKey: 'TEST-7',
        status: 'assessed',
        assessment: {
          score: 0,
          level: RISK_LEVELS.LOW,
          reasons: [],
          missingSources: [
            { source: 'incidents', status: 'unavailable' },
            { source: 'openHighBugs', status: 'unavailable' },
            { source: 'inProgressItems', status: 'unavailable' },
            { source: 'blockingLinks', status: 'unavailable' },
            { source: 'runbook', status: 'unavailable' },
          ],
        },
        assessedAt: '2026-12-19T00:00:00.000Z',
      },
    });

    const result = await handler(
      { issue: { key: 'TEST-7', fields: { project: { key: 'TEST' } } } },
      { storage },
    );

    expect(result).toEqual({ result: true });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('workflow_validator_incomplete_assessment');
  });
});
