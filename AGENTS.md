# AGENTS.md — Context-Aware Release Risk Guardian

## Project Overview

- **Project**: Context-Aware Release Risk Guardian (a Forge app for Codegeist 2026)
- **Jira Cloud site**: `mirajmisba1.atlassian.net`
- **Jira project**: Company-managed project `RRG`
- **Forge app directory**: `release-risk-guardian/`
- **Developer level**: The project owner is a total beginner. Explain plans clearly, work one phase at a time, and provide exact commands and step-by-step browser verification instructions.

---

## Architecture

- **Issue update trigger**: `avi:jira:updated:issue` with `ignoreSelf: true`. Act only when the issue status changes to the configured target status (default: `"Ready for Release"`).
- **Deterministic scoring & rule summary**: A pure, deterministic scorer (`src/scorer.js`) computes a risk score from `0` to `100`, and a plain-code template builder (`src/summary.js`) produces the issue panel's `"Summary"` section labelled `"Generated from rules"`. No AI or LLM is used anywhere.
- **Explicit exclusions**:
  - No Rovo agent (`rovo:agent`, `action`, `rovo.open`)
  - No Compass
  - No Bitbucket
  - No external servers
  - No Forge LLM
- **Domain mapping**:
  - **Services** = Jira components
  - **Incidents** = Jira issues of type `Bug` labelled `"incident"` created within the look-back window (default: `14` days)
- **Teamwork Graph**:
  - Use **curated GraphQL queries only** (no raw Cypher) via `api.asUser().requestTeamworkGraph`.
  - Use **per-object scopes**.
  - Name every GraphQL operation like `rrguard_operationName`.
  - Request at most `25` rows per page and follow `hasNextPage`.
  - Always check for GraphQL `errors` in the response payload: an HTTP `200` response can still contain errors.
  - Because Teamwork Graph calls run as a user (`asUser()`), call them only from the issue panel resolver (`getPeopleContext`) — **never** from the event trigger.
- **Storage**: `@forge/kvs`
- **UI**: Forge UI Kit (`@forge/react`)

---

## Scoring Rules

Compute the deterministic score (`0–100`, capped at `100`) from the following signals:

| Signal | Points | Max |
| --- | --- | --- |
| Incident (`Bug` labelled `"incident"` within look-back window, default 14 days) | `+15` each | `45` |
| Open `High` / `Highest` `Bug` without `"incident"` label | `+10` each | `30` |
| Other `In Progress` non-bug item on the same component | `+8` each | `24` |
| Unresolved blocking link | `+5` each | `10` |
| No Confluence page labelled both `runbook` and `<component>` | `+10` | `10` |

- **Score cap**: `100`
- **Risk levels**:
  - `0–29`: Low
  - `30–49`: Medium
  - `50–69`: High
  - `70+`: Critical
- **Block threshold**: default `70`

---

## Working Rules

1. **Verify against official docs**: Check current official documentation at `developer.atlassian.com` before using any Forge module, scope, or API. Never guess. Explicitly say when you are unsure.
2. **Plan first, one phase at a time**: Always present a plan and wait for the user's `"go"` before writing or editing code. Execute one phase at a time.
3. **Minimum scopes & documentation**: Request only the minimum required scopes in `manifest.yml`, and explain each scope in `SCOPES.md`.
4. **No fake data or committed secrets**: Never hardcode demo issue keys or fake data in app code. Never commit tokens or credentials.
5. **Honest handling of missing data**: Missing or failed data must be shown as `"unavailable"`, never treated as zero risk.
6. **Verify after every change**: After making changes, run tests and `forge lint`, then give the user the exact commands to run and clear instructions on how to verify the change in the browser.
