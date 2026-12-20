# Release Risk Guardian

Context-Aware Release Risk Guardian is a deterministic Atlassian Forge app for Jira Cloud that evaluates release readiness from live Jira, Confluence, and Teamwork Graph signals, enforces optional workflow transition gates with audited project-admin overrides, and displays a rule-based Summary without using AI or LLMs.

---

## The Problem

Before shipping a Jira work item, teams often manually hunt across Jira projects and Confluence spaces to check whether the target service has:

- Recent production incidents
- Unresolved high-priority bugs
- Concurrent in-progress changes that increase deployment collision risk
- Unresolved blocking dependencies
- Up-to-date operational runbooks
- Assignee team ownership, recent issue commenters, and linked goals

When those signals are checked manually (or skipped under deadline pressure), risky releases slip through, missing data looks the same as "safe", and there is no consistent audit trail for exceptions.

---

## Architecture

- **Runtime & UI**: Forge `nodejs24.x` (`arm64`), `@forge/api`, `@forge/kvs`, `@forge/resolver`, and native Forge UI Kit (`@forge/react` + `@forge/bridge`). No Rovo agent, no AI/LLM, no Compass, no Bitbucket, and no external servers.
- **Trigger (`avi:jira:updated:issue`, `ignoreSelf: true`)**: [src/trigger.js](src/trigger.js) inspects `changelog.items` for a `status` transition into the project's configured target status (default: `"Ready for Release"`), deduplicates repeated `changelog.id` deliveries within a 30-second window, runs assessment & Jira actions via `api.asApp()`, and persists results in `@forge/kvs`.
- **Context Collector**: [src/context.js](src/context.js) inspects the issue's Jira `components` and `issuelinks`, runs bounded-concurrency Jira enhanced JQL searches (`POST /rest/api/3/search/jql`, up to 10 pages of 50 issues) and Confluence CQL searches (`GET /wiki/rest/api/search?cql=...&limit=1`), fetches component leads (`GET /rest/api/3/component/{id}`), and retries HTTP `429` and `502`/`503`/`504` responses via [src/http.js](src/http.js) honoring `Retry-After`.
- **Deterministic Scorer**: [src/scorer.js](src/scorer.js) computes a pure `0–100` integer score (capped at `100`) strictly from verified signals. Failed lookups go into `missingSources` marked `"unavailable"` and are never treated as zero risk.
- **Template-Based Summary**: [src/summary.js](src/summary.js) builds a deterministic `"Summary"` section labelled `"Generated from rules"` from the stored record using plain JavaScript templates: one headline sentence of risk level and score, one line per reason with issue keys (or unavailable sources), and 2–3 next actions (component lead review, Confluence runbook check, waiting/coordinating on overlapping work or blockers).
- **Issue Actions**: [src/actions.js](src/actions.js) posts or updates one ADF risk comment in place (using marker `[rrg-assessment:<issueKey>]`), and when risk is `High` or `Critical` (and enabled), creates at most one linked `Task` checklist (`Relates` link), storing the created key immediately so retries do not duplicate orphan Tasks. Each assessment resets any prior admin override.
- **Jira Issue Panel & Teamwork Graph Resolver**: [src/frontend/issue-panel.jsx](src/frontend/issue-panel.jsx) + [src/jira-issue-panel.js](src/jira-issue-panel.js):
  - Enforces `BROWSE_PROJECTS` on reads (`getAssessment`, `getPeopleContext`), `ADD_COMMENTS` or `EDIT_ISSUES` on `Recalculate` (running interactive Jira/Confluence context reads as `api.asUser()`), and server-verified `ADMINISTER_PROJECTS` for overrides (`>= 15`-char justification).
  - Displays score, colored risk lozenge (or `Unavailable` / `(Partial)` indicators when sources fail), the `"Summary"` (`"Generated from rules"`) section, clickable reason issue links, unavailable data sources, suggested reviewers (never auto-assigned), active overrides, and a **People & Alignment Context** section.
  - `getPeopleContext` reads issue `assignee`, `project`, and `status` via `api.asUser().requestJira` and calls [src/twg.js](src/twg.js) (`api.asUser().requestTeamworkGraph`, curated GraphQL operations `rrguard_getUserTeams`, `rrguard_getIssueComments`, `rrguard_getIssueGoals`, `<= 25` rows per page, up to 4 pages, checking HTTP 200 GraphQL `errors`, using the project's configured `lookbackDays`) to render the assignee's teams, recent commenters, and linked goals — explicitly showing `"unavailable"` (never zero or safe) if any lookup fails.
- **Workflow Validator**: [src/validator.js](src/validator.js) (`jira:workflowValidator`) blocks a transition when the stored `score >= blockThreshold` (default `70`) unless a valid server-verified override matches the current assessment's `assessedAt` timestamp. Allows transitions with structured warnings when no assessment exists or when sources were unavailable.
- **Project Settings Page**: [src/frontend/project-settings.jsx](src/frontend/project-settings.jsx) + [src/jira-project-settings.js](src/jira-project-settings.js) restrict access to project admins (`ADMINISTER_PROJECTS`) to configure target status, block threshold (`0–100`), look-back window (`1–90` days), checklist Task creation, and run a project-scoped read-only dry-run (**Test with issue key**).

### Deterministic Scoring Rules

| Signal | Points | Cap |
| --- | --- | --- |
| Recent incident (`issuetype = Bug`, label `"incident"`, created within look-back window, default `14` days, same component, excluding seed issue) | `+15` each | `45` |
| Open `High` / `Highest` `Bug` (`statusCategory != Done`, without `"incident"` label, same component, excluding seed issue) | `+10` each | `30` |
| Other non-bug item (`issuetype != Bug`, `statusCategory = "In Progress"`, same component, excluding seed issue) | `+8` each | `24` |
| Unresolved blocking link (inward `Blocks` / `"is blocked by"` issue not in `done` category) | `+5` each | `10` |
| Missing Confluence runbook page (`type = page` with both `"runbook"` and exact `<component>` labels) | `+10` (flat if any component lacks one) | `10` |

- **Total cap**: `100`
- **Risk levels**: `0–29` Low, `30–49` Medium, `50–69` High, `70+` Critical
- **No component**: Issues with no Jira components return `cannot assess: no component` and are not scored.

---

## Setup & Installation

### Prerequisites

- Node.js 24+ and npm
- Atlassian Forge CLI (`npm install -g @forge/cli`) logged in via `forge login`
- A Jira Cloud site and Confluence Cloud site in the same Atlassian cloud organization

### Install Dependencies, Test, and Lint

```bash
cd release-risk-guardian
npm install
npm test
npm run lint
```

### Deploy and Install / Upgrade

```bash
cd release-risk-guardian
forge deploy -e development
forge install --non-interactive --site <your-site>.atlassian.net --product jira --environment development
forge install --non-interactive --site <your-site>.atlassian.net --product confluence --environment development
```

When upgrading an existing installation after scope or permission changes, pass `--upgrade`:

```bash
forge install --upgrade --non-interactive --site <your-site>.atlassian.net --product jira --environment development
forge install --upgrade --non-interactive --site <your-site>.atlassian.net --product confluence --environment development
```

### Configure the Workflow Validator Gate (Optional but Recommended)

1. In Jira, open **Project settings → Workflows** for your company-managed project and edit the active workflow.
2. Select the transition into your release status (for example, transition into `"Done"` or `"Released"` from `"Ready for Release"`).
3. Under **Validators → Add validator**, select **Release Risk Guardian Gate** (`release-risk-validator`) and publish the workflow.
4. Open **Project settings → Release Risk Guardian** to customize the trigger status, block threshold (`70`), incident look-back days (`14`), or toggle checklist Task creation.

---

## Sample-Data Walkthrough (Verification in Jira & Confluence)

Use a company-managed Jira project with the `Task`, `Bug`, and `Blocks` link types enabled:

1. **Create a component (service)**: In **Project settings → Components**, create a component (for example, `payments`) and optionally assign a Component Lead (used for reviewer suggestions).
2. **Create risk signals on `payments`**:
   - Create 1–3 `Bug` issues with component `payments` and label `incident` (each adds `+15`, up to `45`). Resolve at least one to verify reviewer suggestions from recent incident resolvers.
   - Create 1–2 open `High` or `Highest` `Bug` issues on `payments` without the `incident` label (`+10` each, up to `30`).
   - Create an overlapping non-bug work item (e.g., `Story` or `Task`) on `payments` and move it to `In Progress` (`+8` each, up to `24`).
   - Create an unresolved blocker work item and link it using **is blocked by** on your release candidate issue (`+5`, up to `10`).
3. **Create the release candidate work item**:
   - Create an issue with component `payments`, assign a user (and add comments if testing Teamwork Graph commenters/teams), and transition it to **`Ready for Release`** (or the configured target status).
   - Open the **Release Risk Guardian** panel: confirm the deterministic score, risk lozenge, **Summary (`Generated from rules`)** with headline/reasons/2–3 next actions, clickable risk links, suggested reviewers, **People & Alignment Context** (assignee teams, recent commenters, linked goals, or `unavailable`), a single ADF comment, and (for `High`/`Critical` risk) a single linked `Release Risk Checklist` `Task`.
4. **Verify Confluence runbook check**:
   - Without a Confluence page labelled both `runbook` and `payments`, the assessment includes `+10` for the missing runbook.
   - Create a Confluence page in the linked site, add labels `runbook` and `payments`, and click **Recalculate** in the Jira issue panel: the score drops by `10` and the existing comment updates in place without creating duplicates.
5. **Verify workflow gate & admin override**:
   - Ensure the score meets or exceeds `blockThreshold` (`70`), then attempt the gated workflow transition: Jira blocks the transition with the score/threshold error message.
   - As a Project Admin, enter a justification (`>= 15` characters) in **Override Gate** and retry the transition: the transition succeeds.

---

## Scopes

All 9 permission scopes declared in [manifest.yml](manifest.yml) are documented in [SCOPES.md](SCOPES.md):

- `read:jira-work` — verify permissions (`BROWSE_PROJECTS`, `ADD_COMMENTS`, `EDIT_ISSUES`, `ADMINISTER_PROJECTS`), read `/rest/api/3/myself`, read issues/components/links/assignee, read component leads, and run JQL searches.
- `write:jira-work` — create/update the single assessment comment and create/link at most one checklist `Task`.
- `search:confluence` — run CQL searches (`/wiki/rest/api/search`) to verify component runbooks.
- `storage:app` — store latest assessments, capped history, comment/checklist IDs, trigger deduplication state, project settings, and admin overrides in `@forge/kvs`.
- `read:graph:issue:jira`, `read:graph:issue-comment:jira`, `read:graph:user:atlassian`, `read:graph:team:atlassian`, `read:graph:goal:atlassian` — curated Teamwork Graph GraphQL queries in [src/twg.js](src/twg.js), invoked from the `getPeopleContext` resolver in [src/jira-issue-panel.js](src/jira-issue-panel.js).

---

## Known Limits

- **No AI / No Rovo**: By design, the app has no AI agent or LLM calls; the **Summary** section is strictly rule-and-template generated (`Generated from rules`).
- **No Unassessed Blocking**: Per workflow validator design, if an issue has no stored assessment (or returned `cannot assess: no component`), `Release Risk Guardian Gate` allows the transition and writes a warning to app logs.
- **JQL & Schema Assumptions**:
  - Issue-signal JQL queries match Jira issue type `Bug`, label `"incident"`, and priorities `High` / `Highest`, plus `statusCategory = "In Progress"`.
  - Checklist creation requires the project to allow issue type `Task` and link type `Relates`.
  - Runbook discovery checks Confluence `type = page` matching both exact labels `"runbook"` and the exact component name; Confluence pages restricted from the user during interactive `Recalculate` (`asUser()`) will not be visible to that user.
- **Pagination Bounds**: JQL searches scan up to 10 pages (`500` issues max per query); Teamwork Graph connections scan up to 4 pages (`100` nodes max per query); comment marker discovery scans up to 10 pages (`1,000` comments); per-issue KVS history keeps the newest 10 entries.
- **Teamwork Graph Indexing & Entitlement**: `getPeopleContext` runs strictly as the signed-in user (`api.asUser().requestTeamworkGraph`) and only works when `cloudId` is available and Teamwork Graph has indexed the issue/user/goal nodes; missing or failed Teamwork Graph calls display `"unavailable"` rather than zero.
- **Event Concurrency**: While trigger events deduplicate matching `changelog.id` values within 30 seconds and created checklist keys persist prior to issue linking, `@forge/kvs` does not provide multi-key transactions, so simultaneous manual recalculations can race on the history list.
