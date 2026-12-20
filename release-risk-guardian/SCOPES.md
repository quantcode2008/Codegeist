# App Scopes (`SCOPES.md`)

This document explains why each permission scope in `manifest.yml` is required, following the principle of minimum scopes.

| Scope | Reason |
| --- | --- |
| `read:jira-work` | Required by the `avi:jira:updated:issue` trigger, `jira:workflowValidator`, `src/context.js`, `src/jira-issue-panel.js`, `src/jira-project-settings.js`, and `src/overrides.js` to verify `BROWSE_PROJECTS`, `ADD_COMMENTS`, `EDIT_ISSUES`, and `ADMINISTER_PROJECTS` permissions, read user profile (`/rest/api/3/myself`), read issue components/links/assignee, read component leads, and run JQL searches (`POST /rest/api/3/search/jql`). |
| `write:jira-work` | Required by `src/actions.js` to post or update the single risk-assessment comment (`POST`/`PUT /rest/api/3/issue/{issueKey}/comment`) and to create one linked checklist `Task` (`POST /rest/api/3/issue` and `POST /rest/api/3/issueLink`) when risk is `High` or `Critical`. |
| `search:confluence` | Required by `src/context.js` (and project settings dry-run tests) to check for Confluence runbook pages per component using CQL (`GET /wiki/rest/api/search`). |
| `storage:app` | Required by `@forge/kvs` in `src/context.js`, `src/actions.js`, `src/settings.js`, `src/overrides.js`, `src/validator.js`, `src/trigger.js`, and `src/jira-issue-panel.js` to store and read assessments, history, comment IDs, checklist keys, trigger deduplication state, project settings, and admin overrides. |
| `read:graph:issue:jira` | Required by Teamwork Graph curated queries in `src/twg.js` (invoked from the `getPeopleContext` resolver in `src/jira-issue-panel.js`) for `jiraWorkItem`, `jiraWorkItemComments`, and `jiraWorkItemGoals`. |
| `read:graph:issue-status:jira` | Required by `src/twg.js` (`rrguard_getIssueSummary`) to read `jiraWorkItem.status.name`. |
| `read:graph:issue-comment:jira` | Required by `src/twg.js` (`rrguard_getIssueComments`) to read recent `jiraWorkItemComments` on the issue. |
| `read:graph:user:atlassian` | Required by `src/twg.js` to read `assignee` (`rrguard_getIssueSummary`), comment `author` (`rrguard_getIssueComments`), and traverse `atlassianUserInTeams` (`rrguard_getUserTeams`). |
| `read:graph:team:atlassian` | Required by `src/twg.js` (`rrguard_getUserTeams`) to read `AtlassianTeam` nodes returned by `atlassianUserInTeams`. |
| `read:graph:goal:atlassian` | Required by `src/twg.js` (`rrguard_getIssueGoals`) to read `AtlassianGoal` nodes returned by `jiraWorkItemGoals`. |
