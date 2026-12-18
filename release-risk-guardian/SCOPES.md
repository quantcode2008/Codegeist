# App Scopes (`SCOPES.md`)

This document explains why each permission scope in `manifest.yml` is required, following the principle of minimum scopes.

| Scope | Reason |
| --- | --- |
| `read:jira-work` | Required by the `avi:jira:updated:issue` trigger, `src/context.js`, and `src/jira-issue-panel.js` to check user `BROWSE_PROJECTS` permission, read issue components/links/comments, read component leads, and run JQL searches (`POST /rest/api/3/search/jql`). |
| `write:jira-work` | Required by `src/actions.js` to post or update the single risk-assessment comment (`POST`/`PUT /rest/api/3/issue/{issueKey}/comment`) and to create one linked checklist `Task` (`POST /rest/api/3/issue` and `POST /rest/api/3/issueLink`) when risk is `High` or `Critical`. |
| `search:confluence` | Required by `src/context.js` to check for Confluence runbook pages per component using CQL (`GET /wiki/rest/api/search`). |
| `storage:app` | Required by `@forge/kvs` in `src/context.js` and `src/actions.js` to persist each issue's latest assessment, assessment history, assessment comment ID, and checklist task key. |
