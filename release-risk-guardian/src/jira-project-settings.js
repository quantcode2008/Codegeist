/**
 * @file Admin-only Forge resolvers for the Release Risk Guardian project settings page.
 */

import api from '@forge/api';
import { kvs } from '@forge/kvs';
import Resolver from '@forge/resolver';
import { buildIssueContext } from './context.js';
import { assertUserIsProjectAdmin } from './overrides.js';
import { scoreReleaseRisk } from './scorer.js';
import { getProjectSettings, saveProjectSettings } from './settings.js';
import { isValidIssueKey } from './types.js';

/**
 * Extracts and validates the current project key from resolver context.
 *
 * @param {Object} req
 * @returns {string}
 */
function requireProjectKey(req) {
  const projectKey = req?.context?.extension?.project?.key;
  if (!projectKey || typeof projectKey !== 'string') {
    throw new Error('Missing project key in project settings context.');
  }
  return projectKey;
}

/**
 * Resolver: fetches current project settings (project admins only).
 *
 * @param {Object} req
 * @param {Object} [deps]
 * @returns {Promise<{projectKey: string, settings: import('./types.js').ProjectSettings}>}
 */
export async function handleGetProjectSettings(req, deps = {}) {
  const projectKey = requireProjectKey(req);
  const storage = deps.storage ?? kvs;

  await assertUserIsProjectAdmin({ projectKey }, deps.requestJiraAsUser);

  const settings = await getProjectSettings(projectKey, storage);
  return {
    projectKey,
    settings,
  };
}

/**
 * Resolver: validates and saves project settings (project admins only).
 *
 * @param {Object} req
 * @param {Object} [deps]
 * @returns {Promise<{projectKey: string, settings: import('./types.js').ProjectSettings}>}
 */
export async function handleSaveProjectSettings(req, deps = {}) {
  const projectKey = requireProjectKey(req);
  const storage = deps.storage ?? kvs;

  await assertUserIsProjectAdmin({ projectKey }, deps.requestJiraAsUser);

  const settings = await saveProjectSettings(projectKey, req?.payload, storage);
  return {
    projectKey,
    settings,
  };
}

/**
 * Resolver: performs a read-only dry-run risk assessment for a given issue key (project admins only).
 * Does not save to KVS, post comments, or create checklist Tasks.
 *
 * @param {Object} req
 * @param {Object} [deps]
 * @returns {Promise<Object>}
 */
export async function handleTestWithIssueKey(req, deps = {}) {
  const projectKey = requireProjectKey(req);
  const storage = deps.storage ?? kvs;

  await assertUserIsProjectAdmin({ projectKey }, deps.requestJiraAsUser);

  const rawIssueKey = req?.payload?.issueKey;
  const issueKey = typeof rawIssueKey === 'string' ? rawIssueKey.trim().toUpperCase() : '';
  if (!issueKey) {
    throw new Error('Please enter an issue key to test.');
  }
  if (!isValidIssueKey(issueKey)) {
    throw new Error('Please enter a valid Jira issue key (for example, PROJ-123).');
  }

  const requestJira =
    deps.requestJiraAsUser ?? ((...args) => api.asUser().requestJira(...args));
  const requestConfluence =
    deps.requestConfluenceAsUser ?? ((...args) => api.asUser().requestConfluence(...args));

  const settings =
    req?.payload?.settings && typeof req.payload.settings === 'object'
      ? await (async () => {
          const { validateProjectSettings } = await import('./settings.js');
          return validateProjectSettings(req.payload.settings);
        })()
      : await getProjectSettings(projectKey, storage);

  const contextResult = await (deps.buildIssueContext ?? buildIssueContext)(issueKey, {
    lookbackDays: settings.lookbackDays,
    deps: {
      requestJira,
      requestConfluence,
    },
  });

  if (contextResult.meta?.projectKey && contextResult.meta.projectKey !== projectKey) {
    throw new Error(
      `Issue ${issueKey} belongs to project ${contextResult.meta.projectKey}, not ${projectKey}. Test issues inside ${projectKey} only.`,
    );
  }

  if (contextResult.status === 'cannot_assess') {
    return {
      issueKey,
      status: 'cannot_assess',
      message: contextResult.message,
      components: [],
      assessment: null,
      wouldBlock: false,
      threshold: settings.blockThreshold,
    };
  }

  const assessment = scoreReleaseRisk(contextResult.context);
  return {
    issueKey,
    status: 'assessed',
    message: null,
    components: contextResult.context.components ?? [],
    assessment,
    wouldBlock: assessment.score >= settings.blockThreshold,
    threshold: settings.blockThreshold,
  };
}

const ResolverClass = typeof Resolver === 'function' ? Resolver : Resolver?.default;
const resolver = new ResolverClass();

resolver.define('getProjectSettings', (req) => handleGetProjectSettings(req));
resolver.define('saveProjectSettings', (req) => handleSaveProjectSettings(req));
resolver.define('testWithIssueKey', (req) => handleTestWithIssueKey(req));

export const handler = resolver.getDefinitions();
