/**
 * @file Jira issue-updated trigger handler.
 * Acts only when an issue's status changes to the target release-readiness status.
 */

import { assessAndApplyActions } from './actions.js';
import { DEFAULT_TARGET_STATUS } from './types.js';

/**
 * Checks whether the event's changelog indicates that `status` changed to `targetStatus`.
 *
 * @param {Object} event - Forge avi:jira:updated:issue event payload.
 * @param {string} [targetStatus] - Target status name (defaults to "Ready for Release").
 * @returns {boolean}
 */
export function hasStatusChangedTo(event, targetStatus = DEFAULT_TARGET_STATUS) {
  const items = event?.changelog?.items;
  if (!Array.isArray(items)) {
    return false;
  }

  return items.some((item) => {
    const isStatusField = item?.fieldId === 'status' || item?.field === 'status';
    if (!isStatusField) {
      return false;
    }
    return item.toString === targetStatus && item.fromString !== targetStatus;
  });
}

/**
 * Forge trigger entry point for `avi:jira:updated:issue`.
 * Builds live release-risk context from Jira & Confluence, runs deterministic scoring,
 * creates at most one checklist Task if High/Critical, posts/updates one comment,
 * persists the assessment to @forge/kvs, and logs the result.
 *
 * @param {Object} event - Jira issue updated event payload.
 * @param {Object} [options] - Optional overrides/dependencies (used in tests).
 * @returns {Promise<Object>}
 */
export async function handler(event, options = {}) {
  if (!hasStatusChangedTo(event, DEFAULT_TARGET_STATUS)) {
    return { skipped: true };
  }

  const issueKey = event?.issue?.key ?? null;
  if (!issueKey) {
    console.warn(
      JSON.stringify({
        event: 'release_risk_assessment_skipped',
        reason: 'Missing issue.key in trigger payload',
      }),
    );
    return { skipped: true, reason: 'Missing issue key' };
  }

  const record = await assessAndApplyActions(issueKey, options);

  console.log(
    JSON.stringify({
      event: 'release_risk_assessment',
      issueKey,
      targetStatus: DEFAULT_TARGET_STATUS,
      status: record.status,
      ...(record.message ? { message: record.message } : {}),
      components: record.components,
      commentId: record.commentId,
      checklistIssueKey: record.checklistIssueKey,
      assessment: record.assessment,
      suggestedReviewers: record.suggestedReviewers,
      ...(record.actionWarnings?.length ? { actionWarnings: record.actionWarnings } : {}),
    }),
  );

  return {
    skipped: false,
    issueKey,
    status: record.status,
    message: record.message,
    assessment: record.assessment,
    commentId: record.commentId,
    checklistIssueKey: record.checklistIssueKey,
    suggestedReviewers: record.suggestedReviewers,
    record,
  };
}
