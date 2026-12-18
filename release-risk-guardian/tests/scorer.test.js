import { describe, expect, test } from '@jest/globals';
import { getRiskLevel, scoreReleaseRisk } from '../src/scorer.js';
import { createUnavailableContext, RISK_LEVELS, SIGNAL_KEYS, SOURCE_STATUS } from '../src/types.js';

function makeAvailableContext(overrides = {}) {
  return {
    issueKey: 'TEST-100',
    component: 'checkout',
    incidents: { status: SOURCE_STATUS.AVAILABLE, items: [] },
    openHighBugs: { status: SOURCE_STATUS.AVAILABLE, items: [] },
    inProgressItems: { status: SOURCE_STATUS.AVAILABLE, items: [] },
    blockingLinks: { status: SOURCE_STATUS.AVAILABLE, items: [] },
    runbook: { status: SOURCE_STATUS.AVAILABLE, exists: true, component: 'checkout' },
    ...overrides,
  };
}

describe('scoreReleaseRisk', () => {
  test('returns 0 Low with no reasons or missingSources when all signals are clean', () => {
    const result = scoreReleaseRisk(makeAvailableContext());

    expect(result).toEqual({
      score: 0,
      level: RISK_LEVELS.LOW,
      reasons: [],
      missingSources: [],
    });
  });

  describe('individual scoring rules and issueKeys', () => {
    test('adds +15 per incident and includes issue keys', () => {
      const result = scoreReleaseRisk(
        makeAvailableContext({
          incidents: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'TEST-1' }, { key: 'TEST-2' }],
          },
        }),
      );

      expect(result.score).toBe(30);
      expect(result.level).toBe(RISK_LEVELS.MEDIUM);
      expect(result.reasons).toHaveLength(1);
      expect(result.reasons[0]).toMatchObject({
        rule: SIGNAL_KEYS.INCIDENTS,
        points: 30,
        issueKeys: ['TEST-1', 'TEST-2'],
      });
    });

    test('adds +10 per open High/Highest non-incident bug and includes issue keys', () => {
      const result = scoreReleaseRisk(
        makeAvailableContext({
          openHighBugs: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'TEST-10' }],
          },
        }),
      );

      expect(result.score).toBe(10);
      expect(result.level).toBe(RISK_LEVELS.LOW);
      expect(result.reasons[0]).toMatchObject({
        rule: SIGNAL_KEYS.OPEN_HIGH_BUGS,
        points: 10,
        issueKeys: ['TEST-10'],
      });
    });

    test('adds +8 per other In Progress non-bug item on same component', () => {
      const result = scoreReleaseRisk(
        makeAvailableContext({
          inProgressItems: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'TEST-21' }, { key: 'TEST-22' }],
          },
        }),
      );

      expect(result.score).toBe(16);
      expect(result.level).toBe(RISK_LEVELS.LOW);
      expect(result.reasons[0]).toMatchObject({
        rule: SIGNAL_KEYS.IN_PROGRESS_ITEMS,
        points: 16,
        issueKeys: ['TEST-21', 'TEST-22'],
      });
    });

    test('adds +5 per unresolved blocking link', () => {
      const result = scoreReleaseRisk(
        makeAvailableContext({
          blockingLinks: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'TEST-31' }],
          },
        }),
      );

      expect(result.score).toBe(5);
      expect(result.level).toBe(RISK_LEVELS.LOW);
      expect(result.reasons[0]).toMatchObject({
        rule: SIGNAL_KEYS.BLOCKING_LINKS,
        points: 5,
        issueKeys: ['TEST-31'],
      });
    });

    test('adds +10 when no Confluence runbook page exists for the component', () => {
      const result = scoreReleaseRisk(
        makeAvailableContext({
          runbook: {
            status: SOURCE_STATUS.AVAILABLE,
            exists: false,
            component: 'checkout',
          },
        }),
      );

      expect(result.score).toBe(10);
      expect(result.level).toBe(RISK_LEVELS.LOW);
      expect(result.reasons[0]).toMatchObject({
        rule: SIGNAL_KEYS.RUNBOOK,
        points: 10,
        issueKeys: [],
      });
    });
  });

  describe('per-rule caps and total cap', () => {
    test('caps incidents at 45', () => {
      const result = scoreReleaseRisk(
        makeAvailableContext({
          incidents: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'I-1' }, { key: 'I-2' }, { key: 'I-3' }, { key: 'I-4' }],
          },
        }),
      );

      expect(result.score).toBe(45);
      expect(result.reasons[0].points).toBe(45);
      expect(result.reasons[0].issueKeys).toEqual(['I-1', 'I-2', 'I-3', 'I-4']);
    });

    test('caps open High/Highest bugs at 30', () => {
      const result = scoreReleaseRisk(
        makeAvailableContext({
          openHighBugs: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'B-1' }, { key: 'B-2' }, { key: 'B-3' }, { key: 'B-4' }],
          },
        }),
      );

      expect(result.score).toBe(30);
      expect(result.reasons[0].points).toBe(30);
    });

    test('caps In Progress non-bug items at 24', () => {
      const result = scoreReleaseRisk(
        makeAvailableContext({
          inProgressItems: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'W-1' }, { key: 'W-2' }, { key: 'W-3' }, { key: 'W-4' }],
          },
        }),
      );

      expect(result.score).toBe(24);
      expect(result.reasons[0].points).toBe(24);
    });

    test('caps unresolved blocking links at 10', () => {
      const result = scoreReleaseRisk(
        makeAvailableContext({
          blockingLinks: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'L-1' }, { key: 'L-2' }, { key: 'L-3' }],
          },
        }),
      );

      expect(result.score).toBe(10);
      expect(result.reasons[0].points).toBe(10);
    });

    test('caps total score at 100 even when rule sum exceeds 100', () => {
      const result = scoreReleaseRisk(
        makeAvailableContext({
          incidents: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'I-1' }, { key: 'I-2' }, { key: 'I-3' }],
          },
          openHighBugs: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'B-1' }, { key: 'B-2' }, { key: 'B-3' }],
          },
          inProgressItems: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'W-1' }, { key: 'W-2' }, { key: 'W-3' }],
          },
          blockingLinks: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'L-1' }, { key: 'L-2' }],
          },
          runbook: { status: SOURCE_STATUS.AVAILABLE, exists: false, component: 'checkout' },
        }),
      );

      expect(result.score).toBe(100);
      expect(result.level).toBe(RISK_LEVELS.CRITICAL);
      expect(result.reasons).toHaveLength(5);
    });
  });

  describe('risk level boundaries', () => {
    test.each([
      [0, RISK_LEVELS.LOW],
      [29, RISK_LEVELS.LOW],
      [30, RISK_LEVELS.MEDIUM],
      [49, RISK_LEVELS.MEDIUM],
      [50, RISK_LEVELS.HIGH],
      [69, RISK_LEVELS.HIGH],
      [70, RISK_LEVELS.CRITICAL],
      [100, RISK_LEVELS.CRITICAL],
    ])('getRiskLevel(%i) returns %s', (score, expectedLevel) => {
      expect(getRiskLevel(score)).toBe(expectedLevel);
    });

    test('end-to-end boundary scores: 29 Low, 30 Medium, 49 Medium, 50 High, 69 High, 70 Critical', () => {
      // 29 = 3*8 (24) + 1*5 (5)
      const score29 = scoreReleaseRisk(
        makeAvailableContext({
          inProgressItems: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'W-1' }, { key: 'W-2' }, { key: 'W-3' }],
          },
          blockingLinks: { status: SOURCE_STATUS.AVAILABLE, items: [{ key: 'L-1' }] },
        }),
      );
      expect(score29.score).toBe(29);
      expect(score29.level).toBe(RISK_LEVELS.LOW);

      // 30 = 2*15
      const score30 = scoreReleaseRisk(
        makeAvailableContext({
          incidents: { status: SOURCE_STATUS.AVAILABLE, items: [{ key: 'I-1' }, { key: 'I-2' }] },
        }),
      );
      expect(score30.score).toBe(30);
      expect(score30.level).toBe(RISK_LEVELS.MEDIUM);

      // 49 = 1*15 + 1*10 + 3*8
      const score49 = scoreReleaseRisk(
        makeAvailableContext({
          incidents: { status: SOURCE_STATUS.AVAILABLE, items: [{ key: 'I-1' }] },
          openHighBugs: { status: SOURCE_STATUS.AVAILABLE, items: [{ key: 'B-1' }] },
          inProgressItems: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'W-1' }, { key: 'W-2' }, { key: 'W-3' }],
          },
        }),
      );
      expect(score49.score).toBe(49);
      expect(score49.level).toBe(RISK_LEVELS.MEDIUM);

      // 50 = 2*15 + 2*10
      const score50 = scoreReleaseRisk(
        makeAvailableContext({
          incidents: { status: SOURCE_STATUS.AVAILABLE, items: [{ key: 'I-1' }, { key: 'I-2' }] },
          openHighBugs: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'B-1' }, { key: 'B-2' }],
          },
        }),
      );
      expect(score50.score).toBe(50);
      expect(score50.level).toBe(RISK_LEVELS.HIGH);

      // 69 = 3*15 + 3*8
      const score69 = scoreReleaseRisk(
        makeAvailableContext({
          incidents: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'I-1' }, { key: 'I-2' }, { key: 'I-3' }],
          },
          inProgressItems: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'W-1' }, { key: 'W-2' }, { key: 'W-3' }],
          },
        }),
      );
      expect(score69.score).toBe(69);
      expect(score69.level).toBe(RISK_LEVELS.HIGH);

      // 70 = 2*15 + 3*10 + 10 (missing runbook)
      const score70 = scoreReleaseRisk(
        makeAvailableContext({
          incidents: { status: SOURCE_STATUS.AVAILABLE, items: [{ key: 'I-1' }, { key: 'I-2' }] },
          openHighBugs: {
            status: SOURCE_STATUS.AVAILABLE,
            items: [{ key: 'B-1' }, { key: 'B-2' }, { key: 'B-3' }],
          },
          runbook: { status: SOURCE_STATUS.AVAILABLE, exists: false, component: 'checkout' },
        }),
      );
      expect(score70.score).toBe(70);
      expect(score70.level).toBe(RISK_LEVELS.CRITICAL);
    });
  });

  describe('missing and unavailable data handling', () => {
    test('marks all sources as unavailable when given createUnavailableContext()', () => {
      const result = scoreReleaseRisk(createUnavailableContext({ issueKey: 'TEST-1' }));

      expect(result.score).toBe(0);
      expect(result.level).toBe(RISK_LEVELS.LOW);
      expect(result.reasons).toEqual([]);
      expect(result.missingSources).toEqual([
        { source: SIGNAL_KEYS.INCIDENTS, status: SOURCE_STATUS.UNAVAILABLE },
        { source: SIGNAL_KEYS.OPEN_HIGH_BUGS, status: SOURCE_STATUS.UNAVAILABLE },
        { source: SIGNAL_KEYS.IN_PROGRESS_ITEMS, status: SOURCE_STATUS.UNAVAILABLE },
        { source: SIGNAL_KEYS.BLOCKING_LINKS, status: SOURCE_STATUS.UNAVAILABLE },
        { source: SIGNAL_KEYS.RUNBOOK, status: SOURCE_STATUS.UNAVAILABLE },
      ]);
    });

    test('records missing/null sources as unavailable while scoring available ones', () => {
      const result = scoreReleaseRisk({
        incidents: {
          status: SOURCE_STATUS.AVAILABLE,
          items: [{ key: 'TEST-77' }],
        },
        openHighBugs: {
          status: SOURCE_STATUS.UNAVAILABLE,
          items: [],
          error: 'Jira search failed',
        },
        inProgressItems: { status: SOURCE_STATUS.AVAILABLE, items: [] },
        blockingLinks: undefined,
        runbook: {
          status: SOURCE_STATUS.UNAVAILABLE,
          exists: null,
          error: 'Confluence timeout',
        },
      });

      expect(result.score).toBe(15);
      expect(result.reasons).toHaveLength(1);
      expect(result.reasons[0].issueKeys).toEqual(['TEST-77']);
      expect(result.missingSources).toEqual([
        {
          source: SIGNAL_KEYS.OPEN_HIGH_BUGS,
          status: SOURCE_STATUS.UNAVAILABLE,
          reason: 'Jira search failed',
        },
        {
          source: SIGNAL_KEYS.BLOCKING_LINKS,
          status: SOURCE_STATUS.UNAVAILABLE,
        },
        {
          source: SIGNAL_KEYS.RUNBOOK,
          status: SOURCE_STATUS.UNAVAILABLE,
          reason: 'Confluence timeout',
        },
      ]);
    });

    test('handles null or undefined context safely by marking all 5 sources unavailable', () => {
      const result = scoreReleaseRisk(null);

      expect(result.score).toBe(0);
      expect(result.missingSources).toHaveLength(5);
      expect(result.missingSources.every((m) => m.status === SOURCE_STATUS.UNAVAILABLE)).toBe(true);
    });
  });
});
