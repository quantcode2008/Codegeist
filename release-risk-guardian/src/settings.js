/**
 * @file Per-project configuration stored in @forge/kvs.
 */

import { kvs } from '@forge/kvs';
import {
  DEFAULT_BLOCK_THRESHOLD,
  DEFAULT_LOOKBACK_DAYS,
  DEFAULT_TARGET_STATUS,
} from './types.js';

export const MIN_BLOCK_THRESHOLD = 0;
export const MAX_BLOCK_THRESHOLD = 100;
export const MIN_LOOKBACK_DAYS = 1;
export const MAX_LOOKBACK_DAYS = 90;

export const DEFAULT_PROJECT_SETTINGS = Object.freeze({
  targetStatus: DEFAULT_TARGET_STATUS,
  blockThreshold: DEFAULT_BLOCK_THRESHOLD,
  lookbackDays: DEFAULT_LOOKBACK_DAYS,
  createChecklistTask: true,
});

/**
 * Extracts a Jira project key from an issue key when project key is not explicitly passed.
 *
 * @param {string|null|undefined} issueKey
 * @returns {string|null}
 */
export function deriveProjectKeyFromIssueKey(issueKey) {
  if (!issueKey || typeof issueKey !== 'string') {
    return null;
  }
  const dashIndex = issueKey.indexOf('-');
  if (dashIndex <= 0) {
    return null;
  }
  return issueKey.slice(0, dashIndex).trim() || null;
}

/**
 * Returns the KVS key for a project's Release Risk Guardian settings.
 *
 * @param {string} projectKey
 * @returns {string}
 */
export function getProjectSettingsStorageKey(projectKey) {
  return `settings:project:${projectKey}`;
}

/**
 * Validates and normalizes project settings input before saving.
 *
 * @param {Object} input
 * @returns {import('./types.js').ProjectSettings}
 */
export function validateProjectSettings(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('Settings payload must be an object.');
  }

  const targetStatus =
    typeof input.targetStatus === 'string' ? input.targetStatus.trim() : '';
  if (!targetStatus || targetStatus.length > 100) {
    throw new Error('Target status name must be between 1 and 100 characters.');
  }

  const parsedThreshold = Number(input.blockThreshold);
  if (
    !Number.isInteger(parsedThreshold) ||
    parsedThreshold < MIN_BLOCK_THRESHOLD ||
    parsedThreshold > MAX_BLOCK_THRESHOLD
  ) {
    throw new Error(
      `Block threshold must be an integer between ${MIN_BLOCK_THRESHOLD} and ${MAX_BLOCK_THRESHOLD}.`,
    );
  }

  const parsedLookback = Number(input.lookbackDays);
  if (
    !Number.isInteger(parsedLookback) ||
    parsedLookback < MIN_LOOKBACK_DAYS ||
    parsedLookback > MAX_LOOKBACK_DAYS
  ) {
    throw new Error(
      `Look-back days must be an integer between ${MIN_LOOKBACK_DAYS} and ${MAX_LOOKBACK_DAYS}.`,
    );
  }

  if (typeof input.createChecklistTask !== 'boolean') {
    throw new Error('Checklist setting must be a boolean.');
  }

  return {
    targetStatus,
    blockThreshold: parsedThreshold,
    lookbackDays: parsedLookback,
    createChecklistTask: input.createChecklistTask,
  };
}

/**
 * Loads project settings from @forge/kvs, filling missing fields with defaults.
 *
 * @param {string|null|undefined} projectKey
 * @param {{get: Function}} [storage]
 * @returns {Promise<import('./types.js').ProjectSettings>}
 */
export async function getProjectSettings(projectKey, storage = kvs) {
  if (!projectKey || typeof projectKey !== 'string') {
    return { ...DEFAULT_PROJECT_SETTINGS };
  }

  const stored = await storage.get(getProjectSettingsStorageKey(projectKey));
  if (!stored || typeof stored !== 'object') {
    return { ...DEFAULT_PROJECT_SETTINGS };
  }

  return {
    targetStatus:
      typeof stored.targetStatus === 'string' && stored.targetStatus.trim()
        ? stored.targetStatus.trim()
        : DEFAULT_PROJECT_SETTINGS.targetStatus,
    blockThreshold:
      Number.isInteger(stored.blockThreshold) &&
      stored.blockThreshold >= MIN_BLOCK_THRESHOLD &&
      stored.blockThreshold <= MAX_BLOCK_THRESHOLD
        ? stored.blockThreshold
        : DEFAULT_PROJECT_SETTINGS.blockThreshold,
    lookbackDays:
      Number.isInteger(stored.lookbackDays) &&
      stored.lookbackDays >= MIN_LOOKBACK_DAYS &&
      stored.lookbackDays <= MAX_LOOKBACK_DAYS
        ? stored.lookbackDays
        : DEFAULT_PROJECT_SETTINGS.lookbackDays,
    createChecklistTask:
      typeof stored.createChecklistTask === 'boolean'
        ? stored.createChecklistTask
        : DEFAULT_PROJECT_SETTINGS.createChecklistTask,
  };
}

/**
 * Validates and persists project settings in @forge/kvs.
 *
 * @param {string} projectKey
 * @param {Object} input
 * @param {{set: Function}} [storage]
 * @returns {Promise<import('./types.js').ProjectSettings>}
 */
export async function saveProjectSettings(projectKey, input, storage = kvs) {
  if (!projectKey || typeof projectKey !== 'string') {
    throw new Error('Missing project key.');
  }

  const validated = validateProjectSettings(input);
  await storage.set(getProjectSettingsStorageKey(projectKey), validated);
  return validated;
}
