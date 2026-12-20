/**
 * @file Forge jira:workflowValidator handler enforcing the release risk threshold gate.
 */

import { kvs } from '@forge/kvs';
import { getLatestStorageKey } from './context.js';
import { getActiveOverride, isOverrideValidForAssessment } from './overrides.js';
import { deriveProjectKeyFromIssueKey, getProjectSettings } from './settings.js';
import { areAllSignalsUnavailable } from './types.js';

/**
 * Evaluates whether a workflow transition is allowed based on the stored risk assessment,
 * project block threshold, and any active server-verified admin override.
 *
 * @param {{issue?: Object, transition?: Object, configuration?: Object}} payload
 * @param {{storage?: {get: Function}}} [deps]
 * @returns {Promise<{result: boolean, errorMessage?: string}>}
 */
export async function handler(payload = {}, deps = {}) {
  const storage = deps.storage ?? kvs;
  const issue = payload?.issue;
  const issueKey = issue?.key ?? null;

  if (!issueKey) {
    console.warn(
      JSON.stringify({
        event: 'workflow_validator_no_assessment',
        issueKey: null,
        reason: 'Missing issue key in workflow validator payload; allowing transition.',
      }),
    );
    return { result: true };
  }

  const projectKey = issue?.fields?.project?.key ?? deriveProjectKeyFromIssueKey(issueKey);
  const [record, settings] = await Promise.all([
    storage.get(getLatestStorageKey(issueKey)),
    getProjectSettings(projectKey, storage),
  ]);

  if (!record || record.status !== 'assessed' || !record.assessment) {
    console.warn(
      JSON.stringify({
        event: 'workflow_validator_no_assessment',
        issueKey,
        status: record?.status ?? 'none',
        message: record?.message ?? 'No completed risk assessment found; allowing transition.',
      }),
    );
    return { result: true };
  }

  const { score, level } = record.assessment;
  const threshold = settings.blockThreshold;
  const missingSources = Array.isArray(record.assessment.missingSources)
    ? record.assessment.missingSources
    : [];

  if (areAllSignalsUnavailable(record.assessment)) {
    console.warn(
      JSON.stringify({
        event: 'workflow_validator_incomplete_assessment',
        issueKey,
        allSourcesUnavailable: true,
        missingSources: missingSources.map((m) => m.source),
        message: 'All risk signal sources were unavailable; allowing transition with warning.',
      }),
    );
    return { result: true };
  }

  if (score < threshold) {
    if (missingSources.length > 0) {
      console.warn(
        JSON.stringify({
          event: 'workflow_validator_incomplete_assessment',
          issueKey,
          allSourcesUnavailable: false,
          score,
          threshold,
          missingSources: missingSources.map((m) => m.source),
        }),
      );
    }
    return { result: true };
  }

  const override = await getActiveOverride(issueKey, record, storage);
  if (isOverrideValidForAssessment(override, record)) {
    console.log(
      JSON.stringify({
        event: 'workflow_validator_override_allowed',
        issueKey,
        score,
        threshold,
        overriddenBy: override.displayName,
        overriddenAt: override.overriddenAt,
      }),
    );
    return { result: true };
  }

  return {
    result: false,
    errorMessage: `Release blocked by Release Risk Guardian: risk score ${score}/100 (${level}) meets or exceeds threshold ${threshold}. Reduce the risk signals or ask a project administrator to record an override with justification in the Release Risk Guardian panel.`,
  };
}
