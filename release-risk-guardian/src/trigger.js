/**
 * @file Jira issue-updated trigger handler.
 * Acts only when an issue's status changes to the configured target release-readiness status.
 */

import { kvs } from '@forge/kvs';
import { assessAndApplyActions } from './actions.js';
import { deriveProjectKeyFromIssueKey, getProjectSettings } from './settings.js';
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
 * creates at most one checklist Task if High/Critical (when enabled), posts/updates one comment,
 * persists the assessment to @forge/kvs (cancelling any prior override), and logs the result.
 *
 * @param {Object} event - Jira issue updated event payload.
 * @param {Object} [options] - Optional overrides/dependencies (used in tests).
 * @returns {Promise<Object>}
 */
export async function handler(event, options = {}) {
  const issueKey = event?.issue?.key ?? null;
  const projectKey =
    event?.issue?.fields?.project?.key ?? deriveProjectKeyFromIssueKey(issueKey);
  const storage = options.deps?.storage ?? kvs;
  const settings = options.settings ?? (await getProjectSettings(projectKey, storage));

  if (!hasStatusChangedTo(event, settings.targetStatus)) {
    return { skipped: true };
  }

  if (!issueKey) {
    console.warn(
      JSON.stringify({
        event: 'release_risk_assessment_skipped',
        reason: 'Missing issue.key in trigger payload',
      }),
    );
    return { skipped: true, reason: 'Missing issue key' };
  }

  const record = await assessAndApplyActions(issueKey, {
    ...options,
    settings,
    lookbackDays: options.lookbackDays ?? settings.lookbackDays,
  });

  console.log(
    JSON.stringify({
      event: 'release_risk_assessment',
      issueKey,
      targetStatus: settings.targetStatus,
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
