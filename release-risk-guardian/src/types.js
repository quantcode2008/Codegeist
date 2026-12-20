/**
 * @file Documented types, constants, and context helpers for Release Risk Guardian.
 */

export const DEFAULT_TARGET_STATUS = 'Ready for Release';
export const DEFAULT_BLOCK_THRESHOLD = 70;
export const DEFAULT_LOOKBACK_DAYS = 14;
export const MAX_HISTORY_ENTRIES = 10;
export const MAX_REVIEWER_SUGGESTIONS = 3;
export const MIN_OVERRIDE_JUSTIFICATION_LENGTH = 15;
export const ISSUE_KEY_REGEX = /^[A-Z][A-Z0-9_]+-\d+$/;
export const TOTAL_RISK_SIGNAL_COUNT = 5;

export const SIGNAL_LABELS = Object.freeze({
  incidents: 'Recent Incidents',
  openHighBugs: 'Open High/Highest Bugs',
  inProgressItems: 'Other In Progress Items',
  blockingLinks: 'Unresolved Blocking Links',
  runbook: 'Confluence Runbook',
  componentLeads: 'Jira Component Leads',
  jiraAssignee: 'Jira Issue Assignee',
  twgIssue: 'Teamwork Graph Issue',
  teams: 'Assignee Teams',
  recentCommenters: 'Recent Commenters',
  linkedGoals: 'Linked Goals',
});

/**
 * Formats an internal signal key into a user-friendly label.
 *
 * @param {string} sourceKey
 * @returns {string}
 */
export function formatSignalLabel(sourceKey) {
  return SIGNAL_LABELS[sourceKey] || sourceKey;
}

/**
 * Validates Jira issue key syntax (e.g., "RRG-12").
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidIssueKey(value) {
  return typeof value === 'string' && ISSUE_KEY_REGEX.test(value.trim());
}

/**
 * Returns true when every deterministic risk signal source in an assessment was unavailable.
 *
 * @param {import('./types.js').Assessment|null|undefined} assessment
 * @returns {boolean}
 */
export function areAllSignalsUnavailable(assessment) {
  if (!assessment || !Array.isArray(assessment.missingSources)) {
    return false;
  }
  return (
    assessment.reasons?.length === 0 &&
    assessment.missingSources.length >= TOTAL_RISK_SIGNAL_COUNT
  );
}

export const SOURCE_STATUS = Object.freeze({
  AVAILABLE: 'available',
  UNAVAILABLE: 'unavailable',
});

export const RISK_LEVELS = Object.freeze({
  LOW: 'Low',
  MEDIUM: 'Medium',
  HIGH: 'High',
  CRITICAL: 'Critical',
});

export const SIGNAL_KEYS = Object.freeze({
  INCIDENTS: 'incidents',
  OPEN_HIGH_BUGS: 'openHighBugs',
  IN_PROGRESS_ITEMS: 'inProgressItems',
  BLOCKING_LINKS: 'blockingLinks',
  RUNBOOK: 'runbook',
});

/**
 * Reference to a Jira issue contributing to a risk signal.
 *
 * @typedef {Object} IssueReference
 * @property {string} key - Jira issue key (for example, "PROJ-12").
 * @property {string} [summary] - Optional issue summary.
 * @property {{accountId: string, displayName: string}|null} [assignee] - Optional assignee metadata.
 * @property {boolean} [isResolved] - Whether the issue is resolved/done.
 */

/**
 * Suggested reviewer entry (suggestion only; never auto-assigned).
 *
 * @typedef {Object} SuggestedReviewer
 * @property {string} accountId - Atlassian account ID.
 * @property {string} displayName - User display name.
 * @property {string} reason - Why this person is suggested.
 */

/**
 * Signal source containing matching Jira issues and explicit availability status.
 * Missing or failed sources must use status "unavailable" and are never treated as zero risk.
 *
 * @typedef {Object} IssueSignalSource
 * @property {'available'|'unavailable'} status - Whether the signal was retrieved successfully.
 * @property {IssueReference[]} items - Matching issues when status is "available".
 * @property {string} [error] - Optional diagnostic reason when status is "unavailable".
 */

/**
 * Signal source describing whether a Confluence runbook page exists for the component.
 * A runbook matches when a Confluence page carries both the "runbook" label and the component name.
 *
 * @typedef {Object} RunbookSignalSource
 * @property {'available'|'unavailable'} status - Whether the Confluence check succeeded.
 * @property {boolean|null} exists - True if a matching runbook exists, false if absent, null when unavailable.
 * @property {string|null} [component] - Component name(s) checked for the runbook label.
 * @property {string} [error] - Optional diagnostic reason when status is "unavailable".
 */

/**
 * Input context passed to the deterministic release risk scorer.
 *
 * @typedef {Object} Context
 * @property {string|null} [issueKey] - Issue key being assessed, if known.
 * @property {string|null} [component] - Primary Jira component (service) name, if known.
 * @property {string[]} [components] - All Jira component names on the issue.
 * @property {IssueSignalSource} incidents - Recent Bug issues labelled "incident".
 * @property {IssueSignalSource} openHighBugs - Open High/Highest Bugs without the "incident" label.
 * @property {IssueSignalSource} inProgressItems - Other In Progress non-bug items on the same component.
 * @property {IssueSignalSource} blockingLinks - Unresolved blocking issue links.
 * @property {RunbookSignalSource} runbook - Confluence runbook presence check.
 */

/**
 * Single deterministic rule contribution in an assessment.
 *
 * @typedef {Object} AssessmentReason
 * @property {string} rule - Signal identifier from SIGNAL_KEYS.
 * @property {number} points - Points added by this rule (after per-rule cap).
 * @property {string} summary - Human-readable explanation of the contribution.
 * @property {string[]} issueKeys - Jira issue keys involved in this rule (empty for runbook).
 */

/**
 * Record of a signal source whose data could not be retrieved.
 *
 * @typedef {Object} MissingSource
 * @property {string} source - Signal identifier from SIGNAL_KEYS.
 * @property {'unavailable'} status - Explicit unavailability marker.
 * @property {string} [reason] - Optional explanation for why the source was unavailable.
 */

/**
 * Deterministic risk assessment produced by scoreReleaseRisk.
 *
 * @typedef {Object} Assessment
 * @property {number} score - Deterministic integer risk score from 0 to 100.
 * @property {'Low'|'Medium'|'High'|'Critical'} level - Risk band derived from score.
 * @property {AssessmentReason[]} reasons - Scored rule explanations with issue keys.
 * @property {MissingSource[]} missingSources - Data sources marked "unavailable".
 */

/**
 * Per-project configuration stored in @forge/kvs.
 *
 * @typedef {Object} ProjectSettings
 * @property {string} targetStatus - Issue status that triggers automatic assessments.
 * @property {number} blockThreshold - Risk score threshold (0-100) at or above which transitions block.
 * @property {number} lookbackDays - Number of days to look back for recent incidents (1-90).
 * @property {boolean} createChecklistTask - Whether to create a linked Task checklist for High/Critical risk.
 */

/**
 * Admin override record allowing a transition even when score >= blockThreshold.
 * Cancelled automatically whenever a new assessment runs.
 *
 * @typedef {Object} AssessmentOverride
 * @property {string} issueKey - Jira issue key.
 * @property {string} accountId - Atlassian accountId of the project admin who approved the override.
 * @property {string} displayName - Display name of the project admin.
 * @property {string} overriddenAt - ISO 8601 timestamp when override was recorded.
 * @property {string} justification - Admin justification (>= 15 characters).
 * @property {number} score - Assessment score at the time of override.
 * @property {'Low'|'Medium'|'High'|'Critical'} level - Assessment risk level at the time of override.
 * @property {string} assessedAt - ISO timestamp linking this override to a specific assessment run.
 */

/**
 * Stored record persisted per issue in @forge/kvs.
 *
 * @typedef {Object} StoredAssessmentRecord
 * @property {string} issueKey - Jira issue key.
 * @property {string[]} components - Component names on the issue at assessment time.
 * @property {'assessed'|'cannot_assess'} status - Whether assessment was possible.
 * @property {string|null} [message] - Explanation when status is "cannot_assess" (for example, "cannot assess: no component").
 * @property {Assessment|null} assessment - Deterministic assessment when status is "assessed".
 * @property {SuggestedReviewer[]} [suggestedReviewers] - Up to 3 suggested reviewers with reasons.
 * @property {string|null} [siteBaseUrl] - Jira site origin for clickable links.
 * @property {string|null} [commentId] - ID of the single assessment comment on the issue.
 * @property {string|null} [checklistIssueKey] - Key of the linked checklist Task when level is High/Critical.
 * @property {string[]} [actionWarnings] - Non-fatal warnings if comment/task actions failed.
 * @property {string} assessedAt - ISO 8601 timestamp.
 */

/**
 * Builds an empty Context where every signal source is explicitly marked "unavailable".
 *
 * @param {Object} [options]
 * @param {string|null} [options.issueKey]
 * @param {string|null} [options.component]
 * @param {string[]} [options.components]
 * @param {string} [options.reason]
 * @returns {Context}
 */
export function createUnavailableContext(options = {}) {
  const { issueKey = null, component = null, components = [], reason } = options;

  const makeUnavailableIssueSource = () => ({
    status: SOURCE_STATUS.UNAVAILABLE,
    items: [],
    ...(reason ? { error: reason } : {}),
  });

  return {
    issueKey,
    component,
    components,
    incidents: makeUnavailableIssueSource(),
    openHighBugs: makeUnavailableIssueSource(),
    inProgressItems: makeUnavailableIssueSource(),
    blockingLinks: makeUnavailableIssueSource(),
    runbook: {
      status: SOURCE_STATUS.UNAVAILABLE,
      exists: null,
      component,
      ...(reason ? { error: reason } : {}),
    },
  };
}
