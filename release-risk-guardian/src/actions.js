/**
 * @file Side-effect actions on Jira issues: idempotent assessment comment and High/Critical checklist Task.
 */

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { buildIssueContext, saveIssueAssessment } from './context.js';
import { fetchWithRetry } from './http.js';
import { clearIssueOverride } from './overrides.js';
import { scoreReleaseRisk } from './scorer.js';
import { deriveProjectKeyFromIssueKey, getProjectSettings } from './settings.js';
import { areAllSignalsUnavailable, formatSignalLabel, RISK_LEVELS, SIGNAL_KEYS } from './types.js';

const COMMENT_PAGE_SIZE = 100;

export function getCommentStorageKey(issueKey) {
  return `assessment:comment:${issueKey}`;
}

export function getChecklistStorageKey(issueKey) {
  return `assessment:checklist:${issueKey}`;
}

export function buildCommentMarker(issueKey) {
  return `[rrg-assessment:${issueKey}]`;
}

export function buildChecklistSummary(issueKey, level) {
  return `Release Risk Checklist: ${issueKey} (${level})`;
}

/**
 * Reads an HTTP error body safely for diagnostics.
 *
 * @param {Response} response
 * @returns {Promise<string>}
 */
async function readErrorMessage(response) {
  const statusInfo = `HTTP ${response.status}`;
  try {
    const text = await response.text();
    return text ? `${statusInfo}: ${text.slice(0, 200)}` : statusInfo;
  } catch {
    return statusInfo;
  }
}

/**
 * Recursively checks whether an ADF node contains the given substring.
 *
 * @param {Object|null|undefined} node
 * @param {string} needle
 * @returns {boolean}
 */
export function adfContainsText(node, needle) {
  if (!node || typeof node !== 'object') {
    return false;
  }
  if (typeof node.text === 'string' && node.text.includes(needle)) {
    return true;
  }
  if (Array.isArray(node.content)) {
    return node.content.some((child) => adfContainsText(child, needle));
  }
  return false;
}

/**
 * Creates a simple ADF text paragraph node.
 *
 * @param {string} text
 * @returns {Object}
 */
function adfParagraph(text) {
  return {
    type: 'paragraph',
    content: [{ type: 'text', text }],
  };
}

/**
 * Builds an ADF bullet list from string items.
 *
 * @param {string[]} items
 * @returns {Object}
 */
function adfBulletList(items) {
  return {
    type: 'bulletList',
    content: items.map((item) => ({
      type: 'listItem',
      content: [adfParagraph(item)],
    })),
  };
}

/**
 * Builds the ADF document body for the single Release Risk Guardian issue comment.
 *
 * @param {import('./types.js').StoredAssessmentRecord} record
 * @returns {Object}
 */
export function buildAssessmentCommentAdf(record) {
  const content = [
    {
      type: 'heading',
      attrs: { level: 3 },
      content: [{ type: 'text', text: 'Release Risk Guardian' }],
    },
  ];

  if (record.status === 'cannot_assess') {
    content.push(adfParagraph(`Status: ${record.message || 'cannot assess: no component'}`));
  } else {
    const assessment = record.assessment;
    const allUnavailable = areAllSignalsUnavailable(assessment);
    const componentsLabel =
      Array.isArray(record.components) && record.components.length > 0
        ? record.components.join(', ')
        : 'None';

    if (allUnavailable) {
      content.push(
        adfParagraph(
          `Risk Score: Unavailable (all risk data sources failed to load; NOT treated as zero risk) | Components: ${componentsLabel}`,
        ),
      );
    } else {
      content.push(
        adfParagraph(
          `Risk Score: ${assessment.score}/100 (${assessment.level}) | Components: ${componentsLabel}`,
        ),
      );
    }

    if (record.checklistIssueKey) {
      content.push(adfParagraph(`Linked Remediation Checklist: ${record.checklistIssueKey}`));
    }

    if (assessment.reasons.length > 0) {
      content.push(adfParagraph('Risk Signals:'));
      content.push(
        adfBulletList(
          assessment.reasons.map((r) =>
            r.issueKeys.length > 0 ? `${r.summary} [${r.issueKeys.join(', ')}]` : r.summary,
          ),
        ),
      );
    } else if (allUnavailable) {
      content.push(
        adfParagraph(
          'Risk Signals: Unable to evaluate risk signals because all data sources were unavailable.',
        ),
      );
    } else if (assessment.missingSources.length > 0) {
      content.push(
        adfParagraph(
          'Risk Signals: None detected in the sources that succeeded (see unavailable sources below).',
        ),
      );
    } else {
      content.push(adfParagraph('Risk Signals: None detected across all checked sources.'));
    }

    if (assessment.missingSources.length > 0) {
      content.push(
        adfParagraph(
          `Unavailable sources (not treated as zero risk): ${assessment.missingSources
            .map((m) => formatSignalLabel(m.source))
            .join(', ')}`,
        ),
      );
    }

    if (Array.isArray(record.suggestedReviewers) && record.suggestedReviewers.length > 0) {
      content.push(adfParagraph('Suggested Reviewers (not auto-assigned):'));
      content.push(
        adfBulletList(record.suggestedReviewers.map((r) => `${r.displayName} — ${r.reason}`)),
      );
    }
  }

  content.push(
    adfParagraph(`Last assessed: ${record.assessedAt} | ${buildCommentMarker(record.issueKey)}`),
  );

  return {
    type: 'doc',
    version: 1,
    content,
  };
}

/**
 * Finds an existing Release Risk Guardian comment on an issue by marker text.
 *
 * @param {Object} params
 * @param {string} params.issueKey
 * @param {Function} params.requestJira
 * @returns {Promise<string|null>}
 */
async function findExistingAssessmentCommentId({ issueKey, requestJira, retryOptions = {} }) {
  const marker = buildCommentMarker(issueKey);
  let startAt = 0;

  for (let page = 0; page < 10; page += 1) {
    const response = await fetchWithRetry(
      () =>
        requestJira(
          route`/rest/api/3/issue/${issueKey}/comment?startAt=${startAt}&maxResults=${COMMENT_PAGE_SIZE}`,
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
          },
        ),
      { label: `Jira comments list (${issueKey})`, ...retryOptions },
    );

    if (!response.ok) {
      throw new Error(`Failed to list comments on ${issueKey} (${await readErrorMessage(response)})`);
    }

    const data = await response.json();
    const comments = Array.isArray(data?.comments) ? data.comments : [];
    const match = comments.find((c) => adfContainsText(c?.body, marker));
    if (match?.id) {
      return String(match.id);
    }

    const total = typeof data?.total === 'number' ? data.total : comments.length;
    startAt += comments.length;
    if (comments.length === 0 || startAt >= total) {
      break;
    }
  }

  return null;
}

/**
 * Posts one assessment comment on the issue or updates it in place instead of duplicating.
 *
 * @param {Object} params
 * @param {string} params.issueKey
 * @param {import('./types.js').StoredAssessmentRecord} params.record
 * @param {Function} [params.requestJira]
 * @param {{get: Function, set: Function}} [params.storage]
 * @param {Object} [params.retryOptions]
 * @returns {Promise<{commentId: string, action: 'created'|'updated'}>}
 */
export async function upsertAssessmentComment({
  issueKey,
  record,
  requestJira = (...args) => api.asApp().requestJira(...args),
  storage = kvs,
  retryOptions = {},
}) {
  const storageKey = getCommentStorageKey(issueKey);
  const body = buildAssessmentCommentAdf(record);

  let commentId = await storage.get(storageKey);
  if (!commentId) {
    commentId = await findExistingAssessmentCommentId({ issueKey, requestJira, retryOptions });
  }

  if (commentId) {
    const updateRes = await fetchWithRetry(
      () =>
        requestJira(route`/rest/api/3/issue/${issueKey}/comment/${String(commentId)}`, {
          method: 'PUT',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ body }),
        }),
      { label: `Jira update comment (${issueKey})`, ...retryOptions },
    );

    if (updateRes.ok) {
      await storage.set(storageKey, String(commentId));
      return { commentId: String(commentId), action: 'updated' };
    }

    if (updateRes.status !== 404) {
      throw new Error(
        `Failed to update comment ${commentId} on ${issueKey} (${await readErrorMessage(updateRes)})`,
      );
    }
  }

  const createRes = await fetchWithRetry(
    () =>
      requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body }),
      }),
    { label: `Jira create comment (${issueKey})`, ...retryOptions },
  );

  if (!createRes.ok) {
    throw new Error(`Failed to post comment on ${issueKey} (${await readErrorMessage(createRes)})`);
  }

  const created = await createRes.json();
  const createdId = String(created.id);
  await storage.set(storageKey, createdId);
  return { commentId: createdId, action: 'created' };
}

/**
 * Builds concrete checklist items derived from the assessment's reasons and runbook status.
 *
 * @param {import('./types.js').StoredAssessmentRecord} record
 * @returns {string[]}
 */
export function buildChecklistItems(record) {
  const items = [];
  const assessment = record.assessment;
  const componentsLabel =
    Array.isArray(record.components) && record.components.length > 0
      ? record.components.join(', ')
      : 'target component';

  let runbookFlaggedMissing = false;

  for (const reason of assessment?.reasons ?? []) {
    const keys = reason.issueKeys?.length ? reason.issueKeys.join(', ') : '';
    switch (reason.rule) {
      case SIGNAL_KEYS.INCIDENTS:
        items.push(`Review recent incident(s) and confirm mitigation: ${keys}`);
        break;
      case SIGNAL_KEYS.OPEN_HIGH_BUGS:
        items.push(`Triage or resolve open High/Highest bug(s): ${keys}`);
        break;
      case SIGNAL_KEYS.IN_PROGRESS_ITEMS:
        items.push(`Coordinate with owners of overlapping In Progress item(s): ${keys}`);
        break;
      case SIGNAL_KEYS.BLOCKING_LINKS:
        items.push(`Resolve or explicitly waive blocking issue(s): ${keys}`);
        break;
      case SIGNAL_KEYS.RUNBOOK:
        runbookFlaggedMissing = true;
        items.push(
          `Create or tag a Confluence runbook page with labels "runbook" and "${componentsLabel}"`,
        );
        break;
      default:
        items.push(reason.summary);
    }
  }

  const runbookUnavailable = (assessment?.missingSources ?? []).some(
    (m) => m.source === SIGNAL_KEYS.RUNBOOK,
  );
  if (!runbookFlaggedMissing && !runbookUnavailable) {
    items.push(`Verify release steps against the Confluence runbook for "${componentsLabel}"`);
  }

  if ((assessment?.missingSources ?? []).length > 0) {
    items.push(
      `Manually verify unavailable risk source(s): ${assessment.missingSources
        .map((m) => formatSignalLabel(m.source))
        .join(', ')}`,
    );
  }

  if (Array.isArray(record.suggestedReviewers) && record.suggestedReviewers.length > 0) {
    items.push(
      `Request peer review from suggested reviewer(s): ${record.suggestedReviewers
        .map((r) => r.displayName)
        .join(', ')}`,
    );
  }

  if (items.length === 0) {
    items.push(`Complete release readiness review for ${record.issueKey}`);
  }

  return items;
}

/**
 * Builds the ADF description with an interactive taskList for the checklist Task.
 *
 * @param {import('./types.js').StoredAssessmentRecord} record
 * @returns {Object}
 */
export function buildChecklistDescriptionAdf(record) {
  const checklistItems = buildChecklistItems(record);

  return {
    type: 'doc',
    version: 1,
    content: [
      adfParagraph(
        `Automated release-risk remediation checklist for ${record.issueKey} (Score: ${record.assessment.score}/100, Level: ${record.assessment.level}).`,
      ),
      {
        type: 'taskList',
        attrs: { localId: `rrg-checklist-${record.issueKey}` },
        content: checklistItems.map((text, index) => ({
          type: 'taskItem',
          attrs: {
            localId: `rrg-item-${record.issueKey}-${index + 1}`,
            state: 'TODO',
          },
          content: [{ type: 'text', text }],
        })),
      },
    ],
  };
}

/**
 * Checks existing issue links on the seed issue for an already-created checklist Task.
 *
 * @param {Array<Object>} existingLinks
 * @param {string} issueKey
 * @returns {string|null}
 */
function findLinkedChecklistKey(existingLinks, issueKey) {
  if (!Array.isArray(existingLinks)) {
    return null;
  }
  const summaryPrefix = `Release Risk Checklist: ${issueKey}`;
  for (const link of existingLinks) {
    const linked = link?.inwardIssue || link?.outwardIssue;
    if (linked?.key && linked?.fields?.summary?.startsWith(summaryPrefix)) {
      return linked.key;
    }
  }
  return null;
}

/**
 * Creates at most one linked Task work item when risk level is High or Critical.
 * Never creates a second checklist Task for the same issue.
 *
 * @param {Object} params
 * @param {string} params.issueKey
 * @param {string|null} params.projectKey
 * @param {import('./types.js').StoredAssessmentRecord} params.record
 * @param {Array<Object>} [params.existingLinks]
 * @param {Function} [params.requestJira]
 * @param {{get: Function, set: Function}} [params.storage]
 * @returns {Promise<{checklistIssueKey: string|null, action: 'created'|'existing'|'not_needed'}>}
 */
export async function ensureChecklistTask({
  issueKey,
  projectKey,
  record,
  existingLinks = [],
  checklistIssueType = 'Task',
  checklistLinkType = 'Relates',
  requestJira = (...args) => api.asApp().requestJira(...args),
  storage = kvs,
  retryOptions = {},
}) {
  const storageKey = getChecklistStorageKey(issueKey);
  const existingStoredKey = await storage.get(storageKey);

  const isHighOrCritical =
    record.status === 'assessed' &&
    (record.assessment?.level === RISK_LEVELS.HIGH ||
      record.assessment?.level === RISK_LEVELS.CRITICAL);

  if (!isHighOrCritical) {
    return { checklistIssueKey: existingStoredKey ?? null, action: 'not_needed' };
  }

  if (existingStoredKey) {
    const checkRes = await fetchWithRetry(
      () =>
        requestJira(route`/rest/api/3/issue/${existingStoredKey}?fields=key`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        }),
      { label: `Jira verify checklist ${existingStoredKey}`, ...retryOptions },
    );
    if (checkRes.status !== 404) {
      return { checklistIssueKey: existingStoredKey, action: 'existing' };
    }
  }

  const linkedKey = findLinkedChecklistKey(existingLinks, issueKey);
  if (linkedKey) {
    await storage.set(storageKey, linkedKey);
    return { checklistIssueKey: linkedKey, action: 'existing' };
  }

  const targetProjectKey = projectKey || issueKey.split('-')[0];
  if (!targetProjectKey) {
    throw new Error(`Cannot create checklist Task for ${issueKey}: missing project key`);
  }

  const createRes = await fetchWithRetry(
    () =>
      requestJira(route`/rest/api/3/issue`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fields: {
            project: { key: targetProjectKey },
            issuetype: { name: checklistIssueType },
            summary: buildChecklistSummary(issueKey, record.assessment.level),
            description: buildChecklistDescriptionAdf(record),
          },
        }),
      }),
    { label: `Jira create checklist (${issueKey})`, ...retryOptions },
  );

  if (!createRes.ok) {
    throw new Error(
      `Failed to create checklist Task for ${issueKey} (${await readErrorMessage(createRes)})`,
    );
  }

  const createdIssue = await createRes.json();
  const checklistIssueKey = createdIssue.key;

  // Store the created key immediately so retries/re-runs never orphan and duplicate this Task.
  await storage.set(storageKey, checklistIssueKey);

  const linkRes = await fetchWithRetry(
    () =>
      requestJira(route`/rest/api/3/issueLink`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: { name: checklistLinkType },
          inwardIssue: { key: checklistIssueKey },
          outwardIssue: { key: issueKey },
        }),
      }),
    { label: `Jira link checklist (${checklistIssueKey} -> ${issueKey})`, ...retryOptions },
  );

  if (!linkRes.ok) {
    return {
      checklistIssueKey,
      action: 'created',
      linkWarning: `Created ${checklistIssueKey} but failed to link to ${issueKey} (${await readErrorMessage(linkRes)})`,
    };
  }

  return { checklistIssueKey, action: 'created' };
}

/**
 * End-to-end assessment pipeline used by both the trigger and the Recalculate resolver:
 * builds context, scores deterministically, creates at most one checklist Task if High/Critical,
 * posts/updates one comment, and persists the record in @forge/kvs.
 *
 * @param {string} issueKey
 * @param {Object} [options]
 * @param {number} [options.lookbackDays]
 * @param {Object} [options.retryOptions]
 * @param {{requestJira?: Function, readRequestJira?: Function, writeRequestJira?: Function, requestConfluence?: Function, storage?: {get: Function, set: Function}}} [options.deps]
 * @returns {Promise<import('./types.js').StoredAssessmentRecord>}
 */
export async function assessAndApplyActions(issueKey, options = {}) {
  const storage = options.deps?.storage ?? kvs;
  const readRequestJira = options.deps?.readRequestJira ?? options.deps?.requestJira;
  const writeRequestJira =
    options.deps?.writeRequestJira ??
    options.deps?.requestJira ??
    ((...args) => api.asApp().requestJira(...args));
  const retryOptions = options.retryOptions ?? {};

  const derivedProjectKey = deriveProjectKeyFromIssueKey(issueKey);
  let settings =
    options.settings ?? (await getProjectSettings(derivedProjectKey, storage));
  let lookbackDays = options.lookbackDays ?? settings.lookbackDays;
  const assessedAt = new Date().toISOString();
  const contextDeps = {
    ...options.deps,
    ...(readRequestJira ? { requestJira: readRequestJira } : {}),
  };
  let contextResult = await buildIssueContext(issueKey, {
    ...options,
    deps: contextDeps,
    lookbackDays,
    retryOptions,
  });

  const resolvedProjectKey = contextResult.meta?.projectKey ?? derivedProjectKey;
  if (resolvedProjectKey && resolvedProjectKey !== derivedProjectKey && !options.settings) {
    settings = await getProjectSettings(resolvedProjectKey, storage);
    if (options.lookbackDays === undefined && settings.lookbackDays !== lookbackDays) {
      lookbackDays = settings.lookbackDays;
      contextResult = await buildIssueContext(issueKey, {
        ...options,
        deps: contextDeps,
        lookbackDays,
        retryOptions,
      });
    }
  }

  /** @type {import('./types.js').StoredAssessmentRecord} */
  const record =
    contextResult.status === 'cannot_assess'
      ? {
          issueKey,
          ...(resolvedProjectKey ? { projectKey: resolvedProjectKey } : {}),
          components: [],
          status: 'cannot_assess',
          message: contextResult.message,
          assessment: null,
          suggestedReviewers: [],
          siteBaseUrl: contextResult.meta?.siteBaseUrl ?? null,
          commentId: null,
          checklistIssueKey: null,
          actionWarnings: [...(contextResult.meta?.componentLeadWarnings ?? [])],
          assessedAt,
        }
      : {
          issueKey,
          ...(resolvedProjectKey ? { projectKey: resolvedProjectKey } : {}),
          components: contextResult.context.components ?? [],
          status: 'assessed',
          message: null,
          assessment: scoreReleaseRisk(contextResult.context),
          suggestedReviewers: contextResult.meta?.suggestedReviewers ?? [],
          siteBaseUrl: contextResult.meta?.siteBaseUrl ?? null,
          commentId: null,
          checklistIssueKey: null,
          actionWarnings: [...(contextResult.meta?.componentLeadWarnings ?? [])],
          assessedAt,
        };

  if (settings.createChecklistTask !== false) {
    try {
      const checklistOutcome = await ensureChecklistTask({
        issueKey,
        projectKey: contextResult.meta?.projectKey ?? null,
        record,
        existingLinks: contextResult.meta?.existingLinks ?? [],
        requestJira: writeRequestJira,
        storage,
        retryOptions,
      });
      record.checklistIssueKey = checklistOutcome.checklistIssueKey;
      if (checklistOutcome.linkWarning) {
        record.actionWarnings.push(checklistOutcome.linkWarning);
      }
    } catch (error) {
      record.actionWarnings.push(error?.message || String(error));
    }
  }

  try {
    const commentOutcome = await upsertAssessmentComment({
      issueKey,
      record,
      requestJira: writeRequestJira,
      storage,
      retryOptions,
    });
    record.commentId = commentOutcome.commentId;
  } catch (error) {
    record.actionWarnings.push(error?.message || String(error));
  }

  await saveIssueAssessment(record, storage);
  await clearIssueOverride(issueKey, storage);
  return record;
}
