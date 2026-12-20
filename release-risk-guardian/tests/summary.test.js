import { describe, expect, test } from '@jest/globals';
import { buildRuleBasedSummary, SUMMARY_SOURCE_LABEL } from '../src/summary.js';
import { RISK_LEVELS, SIGNAL_KEYS } from '../src/types.js';

describe('buildRuleBasedSummary', () => {
  test('returns null when record is null or undefined', () => {
    expect(buildRuleBasedSummary(null)).toBeNull();
    expect(buildRuleBasedSummary(undefined)).toBeNull();
  });

  test('builds a clear rule-based summary for cannot_assess issues', () => {
    const summary = buildRuleBasedSummary({
      issueKey: 'TEST-1',
      status: 'cannot_assess',
      message: 'cannot assess: no component',
      components: [],
      assessment: null,
    });

    expect(summary.label).toBe(SUMMARY_SOURCE_LABEL);
    expect(summary.label).toBe('Generated from rules');
    expect(summary.headline).toContain('TEST-1');
    expect(summary.headline).toContain('cannot assess: no component');
    expect(summary.reasonLines).toHaveLength(1);
    expect(summary.nextActions.length).toBeGreaterThanOrEqual(2);
    expect(summary.nextActions.length).toBeLessThanOrEqual(3);
  });

  test('reports Unavailable headline when all 5 sources fail without treating them as zero risk', () => {
    const summary = buildRuleBasedSummary({
      issueKey: 'TEST-2',
      status: 'assessed',
      components: [],
      assessment: {
        score: 0,
        level: RISK_LEVELS.LOW,
        reasons: [],
        missingSources: [
          { source: SIGNAL_KEYS.INCIDENTS, status: 'unavailable', reason: 'HTTP 503' },
          { source: SIGNAL_KEYS.OPEN_HIGH_BUGS, status: 'unavailable' },
          { source: SIGNAL_KEYS.IN_PROGRESS_ITEMS, status: 'unavailable' },
          { source: SIGNAL_KEYS.BLOCKING_LINKS, status: 'unavailable' },
          { source: SIGNAL_KEYS.RUNBOOK, status: 'unavailable' },
        ],
      },
      suggestedReviewers: [],
    });

    expect(summary.label).toBe('Generated from rules');
    expect(summary.headline).toContain('Unavailable');
    expect(summary.headline).not.toContain('0/100');
    expect(summary.reasonLines).toHaveLength(5);
    expect(summary.reasonLines[0]).toContain('unavailable');
    expect(summary.nextActions).toHaveLength(3);
  });

  test('includes level, score, reason lines with issue keys, and 2-3 template next actions', () => {
    const summary = buildRuleBasedSummary({
      issueKey: 'TEST-10',
      status: 'assessed',
      components: ['payments'],
      assessment: {
        score: 63,
        level: RISK_LEVELS.HIGH,
        reasons: [
          {
            rule: SIGNAL_KEYS.INCIDENTS,
            points: 30,
            summary: 'Recent incident(s): 2 found (+30 pts)',
            issueKeys: ['TEST-1', 'TEST-2'],
          },
          {
            rule: SIGNAL_KEYS.IN_PROGRESS_ITEMS,
            points: 16,
            summary: 'Other In Progress non-bug item(s) on same component: 2 found (+16 pts)',
            issueKeys: ['TEST-8', 'TEST-9'],
          },
          {
            rule: SIGNAL_KEYS.RUNBOOK,
            points: 10,
            summary: 'Missing Confluence runbook page with labels "runbook" and "payments" (+10 pts)',
            issueKeys: [],
          },
        ],
        missingSources: [],
      },
      suggestedReviewers: [
        {
          accountId: 'acc-lead',
          displayName: 'Pat Lead',
          reason: 'Component lead for "payments"',
        },
      ],
    });

    expect(summary.label).toBe('Generated from rules');
    expect(summary.headline).toContain('High risk');
    expect(summary.headline).toContain('63/100');
    expect(summary.reasonLines).toHaveLength(3);
    expect(summary.reasonLines[0]).toContain('TEST-1, TEST-2');
    expect(summary.reasonLines[1]).toContain('TEST-8, TEST-9');
    expect(summary.nextActions).toHaveLength(3);
    expect(summary.nextActions[0]).toContain('Pat Lead');
    expect(summary.nextActions[1]).toContain('Confluence runbook');
    expect(summary.nextActions[2]).toContain('Wait for or coordinate');
    expect(summary.nextActions[2]).toContain('TEST-8, TEST-9');
  });
});
