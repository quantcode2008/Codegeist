/**
 * @file Deterministic template-based summary generator for release risk assessments (no AI/LLM).
 */

import { areAllSignalsUnavailable, formatSignalLabel, SIGNAL_KEYS } from './types.js';

export const SUMMARY_SOURCE_LABEL = 'Generated from rules';

/**
 * Builds a deterministic, rule-based summary and 2-3 concrete next actions from a StoredAssessmentRecord.
 * Never uses AI/LLM inference and never obscures unavailable sources as zero risk.
 *
 * @param {import('./types.js').StoredAssessmentRecord|null|undefined} record
 * @returns {{label: string, headline: string, reasonLines: string[], nextActions: string[]}|null}
 */
export function buildRuleBasedSummary(record) {
  if (!record) {
    return null;
  }

  const issueKey = record.issueKey || 'This issue';
  const componentsLabel =
    Array.isArray(record.components) && record.components.length > 0
      ? record.components.join(', ')
      : 'target component';

  if (record.status === 'cannot_assess') {
    return {
      label: SUMMARY_SOURCE_LABEL,
      headline: `Assessment unavailable for ${issueKey} (${record.message || 'cannot assess: no component'}).`,
      reasonLines: [
        'No Jira component is assigned to this issue, so component-scoped release signals could not be evaluated.',
      ],
      nextActions: [
        'Assign a Jira component (service) to this issue and run the assessment again.',
        'Confirm a Confluence runbook page exists with the "runbook" and component labels.',
      ],
    };
  }

  const assessment = record.assessment;
  if (!assessment) {
    return null;
  }

  const reasons = Array.isArray(assessment.reasons) ? assessment.reasons : [];
  const missingSources = Array.isArray(assessment.missingSources) ? assessment.missingSources : [];
  const allUnavailable = areAllSignalsUnavailable(assessment);

  const headline = allUnavailable
    ? `Release risk for ${issueKey} is Unavailable because all risk data sources failed to load.`
    : missingSources.length > 0
      ? `${issueKey} is rated ${assessment.level} risk with a score of ${assessment.score}/100 (partial — some data sources were unavailable).`
      : `${issueKey} is rated ${assessment.level} risk with a score of ${assessment.score}/100.`;

  const reasonLines = reasons.map((reason) =>
    Array.isArray(reason.issueKeys) && reason.issueKeys.length > 0
      ? `${reason.summary} — Issue key(s): ${reason.issueKeys.join(', ')}.`
      : `${reason.summary}.`,
  );

  for (const missing of missingSources) {
    reasonLines.push(
      `${formatSignalLabel(missing.source)}: unavailable${missing.reason ? ` (${missing.reason})` : ''}.`,
    );
  }

  if (reasonLines.length === 0) {
    reasonLines.push(
      'No risk signals were detected across all checked Jira and Confluence sources.',
    );
  }

  const nextActions = [];
  const reviewers = Array.isArray(record.suggestedReviewers) ? record.suggestedReviewers : [];
  const componentLeads = reviewers.filter((r) =>
    typeof r?.reason === 'string' ? r.reason.startsWith('Component lead') : false,
  );

  if (componentLeads.length > 0) {
    nextActions.push(
      `Request release review from component lead ${componentLeads.map((r) => r.displayName).join(', ')} (suggestion only).`,
    );
  } else if (reviewers.length > 0) {
    nextActions.push(
      `Request release review from ${reviewers.map((r) => r.displayName).join(', ')} (suggestion only).`,
    );
  } else {
    nextActions.push(
      `Request release review from the component lead for ${componentsLabel}.`,
    );
  }

  const runbookMissing = reasons.some((r) => r.rule === SIGNAL_KEYS.RUNBOOK);
  const runbookUnavailable = missingSources.some((m) => m.source === SIGNAL_KEYS.RUNBOOK);

  if (runbookMissing) {
    nextActions.push(
      `Create or label a Confluence runbook page with "runbook" and "${componentsLabel}".`,
    );
  } else if (runbookUnavailable) {
    nextActions.push(
      `Check Confluence permissions and verify the runbook page labelled "runbook" and "${componentsLabel}".`,
    );
  } else {
    nextActions.push(
      `Check deployment and rollback steps against the Confluence runbook for "${componentsLabel}".`,
    );
  }

  const blockingReason = reasons.find((r) => r.rule === SIGNAL_KEYS.BLOCKING_LINKS);
  const inProgressReason = reasons.find((r) => r.rule === SIGNAL_KEYS.IN_PROGRESS_ITEMS);
  const highBugsReason = reasons.find((r) => r.rule === SIGNAL_KEYS.OPEN_HIGH_BUGS);
  const incidentsReason = reasons.find((r) => r.rule === SIGNAL_KEYS.INCIDENTS);

  if (inProgressReason) {
    nextActions.push(
      `Wait for or coordinate with overlapping In Progress work (${inProgressReason.issueKeys.join(', ')}).`,
    );
  } else if (blockingReason) {
    nextActions.push(
      `Wait for or resolve blocking dependency issue(s) (${blockingReason.issueKeys.join(', ')}) before release.`,
    );
  } else if (highBugsReason) {
    nextActions.push(
      `Triage or resolve open High/Highest bug(s) (${highBugsReason.issueKeys.join(', ')}) before releasing.`,
    );
  } else if (incidentsReason) {
    nextActions.push(
      `Confirm recent incident(s) (${incidentsReason.issueKeys.join(', ')}) are mitigated before release.`,
    );
  } else if (missingSources.length > 0) {
    nextActions.push(
      `Manually verify unavailable source(s): ${missingSources.map((m) => formatSignalLabel(m.source)).join(', ')}.`,
    );
  } else {
    nextActions.push(
      `Wait for any overlapping work on ${componentsLabel} to finish if changes are queued outside the target status.`,
    );
  }

  return {
    label: SUMMARY_SOURCE_LABEL,
    headline,
    reasonLines,
    nextActions: nextActions.slice(0, 3),
  };
}
