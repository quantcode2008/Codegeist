/**
 * @file Pure deterministic release risk scorer.
 * Computes a 0-100 score without any LLM involvement and preserves missing-source honesty.
 */

import { RISK_LEVELS, SIGNAL_KEYS, SOURCE_STATUS } from './types.js';

const MAX_TOTAL_SCORE = 100;

/**
 * Table-driven configuration for issue-list scoring rules.
 */
const ISSUE_SIGNAL_RULES = [
  {
    key: SIGNAL_KEYS.INCIDENTS,
    pointsPerItem: 15,
    maxPoints: 45,
    label: 'Recent incident(s)',
  },
  {
    key: SIGNAL_KEYS.OPEN_HIGH_BUGS,
    pointsPerItem: 10,
    maxPoints: 30,
    label: 'Open High/Highest non-incident bug(s)',
  },
  {
    key: SIGNAL_KEYS.IN_PROGRESS_ITEMS,
    pointsPerItem: 8,
    maxPoints: 24,
    label: 'Other In Progress non-bug item(s) on same component',
  },
  {
    key: SIGNAL_KEYS.BLOCKING_LINKS,
    pointsPerItem: 5,
    maxPoints: 10,
    label: 'Unresolved blocking link(s)',
  },
];

const MISSING_RUNBOOK_POINTS = 10;

/**
 * Maps a numeric risk score (0-100) to its risk level band.
 *
 * @param {number} score
 * @returns {'Low'|'Medium'|'High'|'Critical'}
 */
export function getRiskLevel(score) {
  if (score >= 70) {
    return RISK_LEVELS.CRITICAL;
  }
  if (score >= 50) {
    return RISK_LEVELS.HIGH;
  }
  if (score >= 30) {
    return RISK_LEVELS.MEDIUM;
  }
  return RISK_LEVELS.LOW;
}

/**
 * Extracts unique, non-empty issue keys from a signal's items list.
 *
 * @param {Array<{key?: string}|string>} items
 * @returns {string[]}
 */
function extractIssueKeys(items) {
  const seen = new Set();
  for (const item of items) {
    const rawKey = typeof item === 'string' ? item : item?.key;
    if (typeof rawKey === 'string' && rawKey.trim().length > 0) {
      seen.add(rawKey.trim());
    }
  }
  return Array.from(seen);
}

/**
 * Creates a standardized missing-source record.
 *
 * @param {string} source
 * @param {string} [reason]
 * @returns {import('./types.js').MissingSource}
 */
function toMissingSource(source, reason) {
  return {
    source,
    status: SOURCE_STATUS.UNAVAILABLE,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Deterministically computes a release risk assessment from a Context object.
 * Missing or failed sources are recorded in `missingSources` and never treated as zero risk.
 *
 * @param {import('./types.js').Context|null|undefined} context
 * @returns {import('./types.js').Assessment}
 */
export function scoreReleaseRisk(context) {
  const safeContext = context ?? {};
  let rawScore = 0;
  const reasons = [];
  const missingSources = [];

  for (const rule of ISSUE_SIGNAL_RULES) {
    const signal = safeContext[rule.key];
    if (signal?.status !== SOURCE_STATUS.AVAILABLE || !Array.isArray(signal.items)) {
      missingSources.push(toMissingSource(rule.key, signal?.error));
      continue;
    }

    const count = signal.items.length;
    if (count === 0) {
      continue;
    }

    const uncappedPoints = count * rule.pointsPerItem;
    const points = Math.min(uncappedPoints, rule.maxPoints);
    const issueKeys = extractIssueKeys(signal.items);
    const capNote = uncappedPoints > rule.maxPoints ? ` (capped at ${rule.maxPoints})` : '';

    rawScore += points;
    reasons.push({
      rule: rule.key,
      points,
      summary: `${rule.label}: ${count} found (+${points} pts${capNote})`,
      issueKeys,
    });
  }

  const runbookSignal = safeContext[SIGNAL_KEYS.RUNBOOK];
  if (
    runbookSignal?.status !== SOURCE_STATUS.AVAILABLE ||
    typeof runbookSignal.exists !== 'boolean'
  ) {
    missingSources.push(toMissingSource(SIGNAL_KEYS.RUNBOOK, runbookSignal?.error));
  } else if (!runbookSignal.exists) {
    const componentName = runbookSignal.component || safeContext.component;
    const targetLabel = componentName
      ? `labels "runbook" and "${componentName}"`
      : 'label "runbook" and component name';

    rawScore += MISSING_RUNBOOK_POINTS;
    reasons.push({
      rule: SIGNAL_KEYS.RUNBOOK,
      points: MISSING_RUNBOOK_POINTS,
      summary: `Missing Confluence runbook page with ${targetLabel} (+${MISSING_RUNBOOK_POINTS} pts)`,
      issueKeys: [],
    });
  }

  const score = Math.min(rawScore, MAX_TOTAL_SCORE);

  return {
    score,
    level: getRiskLevel(score),
    reasons,
    missingSources,
  };
}
