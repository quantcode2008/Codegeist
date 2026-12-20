import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  EmptyState,
  Heading,
  HelperMessage,
  Inline,
  Label,
  Link,
  List,
  ListItem,
  LoadingButton,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Text,
  TextArea,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { buildRuleBasedSummary } from '../summary.js';
import {
  areAllSignalsUnavailable,
  DEFAULT_BLOCK_THRESHOLD,
  formatSignalLabel,
  MIN_OVERRIDE_JUSTIFICATION_LENGTH,
  SOURCE_STATUS,
} from '../types.js';

const LEVEL_APPEARANCE = {
  Low: 'success',
  Medium: 'warning',
  High: 'moved',
  Critical: 'danger',
};

function buildIssueHref(siteBaseUrl, key) {
  return siteBaseUrl ? `${siteBaseUrl}/browse/${key}` : `/browse/${key}`;
}

function formatTimestamp(isoString) {
  if (!isoString) {
    return 'Unknown';
  }
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) {
    return isoString;
  }
  return parsed.toLocaleString();
}

const IssuePanel = () => {
  const productContext = useProductContext();
  const issueKey = productContext?.extension?.issue?.key ?? null;

  const [record, setRecord] = useState(null);
  const [settings, setSettings] = useState({ blockThreshold: DEFAULT_BLOCK_THRESHOLD });
  const [override, setOverride] = useState(null);
  const [isProjectAdmin, setIsProjectAdmin] = useState(false);
  const [minJustificationLength, setMinJustificationLength] = useState(
    MIN_OVERRIDE_JUSTIFICATION_LENGTH,
  );

  const [loading, setLoading] = useState(true);
  const [recalculating, setRecalculating] = useState(false);
  const [error, setError] = useState(null);

  const [peopleContext, setPeopleContext] = useState(null);
  const [peopleLoading, setPeopleLoading] = useState(true);
  const [peopleError, setPeopleError] = useState(null);

  const [justification, setJustification] = useState('');
  const [submittingOverride, setSubmittingOverride] = useState(false);
  const [overrideError, setOverrideError] = useState(null);

  const applyPanelResponse = (response) => {
    setRecord(response?.record ?? null);
    if (response?.settings) {
      setSettings(response.settings);
    }
    setOverride(response?.override ?? null);
    setIsProjectAdmin(Boolean(response?.isProjectAdmin));
    if (Number.isInteger(response?.minJustificationLength)) {
      setMinJustificationLength(response.minJustificationLength);
    }
  };

  const loadPeopleContext = useCallback(async () => {
    if (!issueKey) {
      return;
    }
    setPeopleLoading(true);
    setPeopleError(null);
    try {
      const response = await invoke('getPeopleContext');
      setPeopleContext(response ?? null);
    } catch (err) {
      setPeopleContext(null);
      setPeopleError(err?.message || 'People context is unavailable right now.');
    } finally {
      setPeopleLoading(false);
    }
  }, [issueKey]);

  const loadAssessment = useCallback(async () => {
    if (!issueKey) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const response = await invoke('getAssessment');
      applyPanelResponse(response);
    } catch (err) {
      setError(err?.message || 'Failed to load release risk assessment.');
    } finally {
      setLoading(false);
    }
  }, [issueKey]);

  useEffect(() => {
    loadAssessment();
    loadPeopleContext();
  }, [loadAssessment, loadPeopleContext]);

  const handleRecalculate = async () => {
    setRecalculating(true);
    setError(null);
    setOverrideError(null);
    try {
      const response = await invoke('recalculateAssessment');
      applyPanelResponse(response);
      setJustification('');
      loadPeopleContext();
    } catch (err) {
      setError(err?.message || 'Failed to recalculate release risk.');
    } finally {
      setRecalculating(false);
    }
  };

  const handleSubmitOverride = async () => {
    setSubmittingOverride(true);
    setOverrideError(null);
    try {
      const response = await invoke('submitOverride', { justification });
      setOverride(response?.override ?? null);
      setJustification('');
    } catch (err) {
      setOverrideError(err?.message || 'Failed to record override.');
    } finally {
      setSubmittingOverride(false);
    }
  };

  const renderSummarySection = (targetRecord) => {
    const summary = buildRuleBasedSummary(targetRecord);
    if (!summary) {
      return null;
    }
    return (
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Heading size="xsmall">Summary</Heading>
          <Lozenge appearance="default">{summary.label}</Lozenge>
        </Inline>
        <Text>{summary.headline}</Text>
        <List type="unordered">
          {summary.reasonLines.map((line, idx) => (
            <ListItem key={`sum-reason-${idx}`}>
              <Text>{line}</Text>
            </ListItem>
          ))}
        </List>
        <Text>
          <Strong>Next actions:</Strong>
        </Text>
        <List type="unordered">
          {summary.nextActions.map((action, idx) => (
            <ListItem key={`sum-action-${idx}`}>
              <Text>{action}</Text>
            </ListItem>
          ))}
        </List>
      </Stack>
    );
  };

  const renderPeopleContextSection = () => {
    if (peopleLoading) {
      return (
        <Stack space="space.075">
          <Heading size="xsmall">People &amp; Alignment Context (Teamwork Graph)</Heading>
          <Inline space="space.100" alignBlock="center">
            <Spinner size="small" label="Loading Teamwork Graph people context" />
            <Text>Loading people context...</Text>
          </Inline>
        </Stack>
      );
    }

    if (peopleError || !peopleContext) {
      return (
        <Stack space="space.100">
          <Heading size="xsmall">People &amp; Alignment Context (Teamwork Graph)</Heading>
          <SectionMessage appearance="warning" title="People context unavailable">
            <Text>
              {peopleError || 'Teamwork Graph data is unavailable.'} Unavailable sources are not
              treated as zero risk.
            </Text>
          </SectionMessage>
          <Inline>
            <LoadingButton appearance="default" isLoading={peopleLoading} onClick={loadPeopleContext}>
              Retry People Context
            </LoadingButton>
          </Inline>
        </Stack>
      );
    }

    const twgMissing = Array.isArray(peopleContext.missingSources)
      ? peopleContext.missingSources
      : [];
    const assigneeFailed = twgMissing.some(
      (m) => m.source === 'twgIssue' || m.source === 'jiraAssignee',
    );
    const assigneeLabel = peopleContext.assignee?.name
      ? peopleContext.assignee.name
      : assigneeFailed
        ? 'unavailable'
        : 'Unassigned';

    const teamsSource = peopleContext.teams;
    const commentersSource = peopleContext.recentCommenters;
    const goalsSource = peopleContext.linkedGoals;

    return (
      <Stack space="space.100">
        <Inline spread="space-between" alignBlock="center">
          <Heading size="xsmall">People &amp; Alignment Context (Teamwork Graph)</Heading>
          <LoadingButton appearance="subtle" isLoading={peopleLoading} onClick={loadPeopleContext}>
            Refresh
          </LoadingButton>
        </Inline>

        <Text>
          <Strong>Assignee:</Strong> {assigneeLabel}
        </Text>

        <Stack space="space.050">
          <Text>
            <Strong>Assignee&apos;s Teams:</Strong>
          </Text>
          {teamsSource?.status !== SOURCE_STATUS.AVAILABLE ? (
            <Text>
              unavailable{teamsSource?.error ? ` (${teamsSource.error})` : ''}
            </Text>
          ) : teamsSource.items.length === 0 ? (
            <Text>No teams found.</Text>
          ) : (
            <List type="unordered">
              {teamsSource.items.map((team) => (
                <ListItem key={team.id}>
                  <Text>
                    {team.displayName}
                    {team.description ? ` — ${team.description}` : ''}
                  </Text>
                </ListItem>
              ))}
            </List>
          )}
        </Stack>

        <Stack space="space.050">
          <Text>
            <Strong>Recent Commenters:</Strong>
          </Text>
          {commentersSource?.status !== SOURCE_STATUS.AVAILABLE ? (
            <Text>
              unavailable{commentersSource?.error ? ` (${commentersSource.error})` : ''}
            </Text>
          ) : commentersSource.items.length === 0 ? (
            <Text>No recent comments in the look-back window.</Text>
          ) : (
            <List type="unordered">
              {commentersSource.items.map((commenter, idx) => (
                <ListItem key={commenter.id || `commenter-${idx}`}>
                  <Text>
                    {commenter.name} ({commenter.commentCount} comment
                    {commenter.commentCount === 1 ? '' : 's'})
                  </Text>
                </ListItem>
              ))}
            </List>
          )}
        </Stack>

        <Stack space="space.050">
          <Text>
            <Strong>Linked Goals:</Strong>
          </Text>
          {goalsSource?.status !== SOURCE_STATUS.AVAILABLE ? (
            <Text>
              unavailable{goalsSource?.error ? ` (${goalsSource.error})` : ''}
            </Text>
          ) : goalsSource.items.length === 0 ? (
            <Text>No linked goals.</Text>
          ) : (
            <List type="unordered">
              {goalsSource.items.map((goal) => (
                <ListItem key={goal.id}>
                  <Text>
                    {goal.name}
                    {goal.status ? ` (${goal.status})` : ''}
                  </Text>
                </ListItem>
              ))}
            </List>
          )}
        </Stack>

        {twgMissing.length > 0 ? (
          <SectionMessage appearance="warning" title="Unavailable people context sources">
            <Text>
              These Teamwork Graph sources returned unavailable and are not treated as empty or zero
              risk:
            </Text>
            <List type="unordered">
              {twgMissing.map((m) => (
                <ListItem key={`twg-miss-${m.source}`}>
                  <Text>
                    {formatSignalLabel(m.source)}: {m.status}
                    {m.reason ? ` (${m.reason})` : ''}
                  </Text>
                </ListItem>
              ))}
            </List>
          </SectionMessage>
        ) : null}
      </Stack>
    );
  };

  if (!productContext || loading) {
    return (
      <Box padding="space.150">
        <Inline space="space.100" alignBlock="center">
          <Spinner size="medium" label="Loading release risk assessment" />
          <Text>Loading release risk assessment...</Text>
        </Inline>
      </Box>
    );
  }

  if (error) {
    return (
      <Box padding="space.150">
        <Stack space="space.150">
          <SectionMessage appearance="error" title="Could not load assessment">
            <Text>{error}</Text>
          </SectionMessage>
          <Inline space="space.100">
            <LoadingButton appearance="primary" isLoading={loading} onClick={loadAssessment}>
              Retry
            </LoadingButton>
          </Inline>
        </Stack>
      </Box>
    );
  }

  if (!record) {
    return (
      <Box padding="space.150">
        <Stack space="space.200">
          <EmptyState
            header="No release risk assessment yet"
            description="Move this issue to the configured target status or run an assessment now."
            primaryAction={
              <LoadingButton appearance="primary" isLoading={recalculating} onClick={handleRecalculate}>
                Run Assessment
              </LoadingButton>
            }
          />
          {renderPeopleContextSection()}
        </Stack>
      </Box>
    );
  }

  if (record.status === 'cannot_assess') {
    return (
      <Box padding="space.150">
        <Stack space="space.200">
          <SectionMessage appearance="warning" title="Cannot assess release risk">
            <Text>{record.message || 'cannot assess: no component'}</Text>
          </SectionMessage>
          <Text>Last run: {formatTimestamp(record.assessedAt)}</Text>
          <Inline space="space.100">
            <LoadingButton appearance="primary" isLoading={recalculating} onClick={handleRecalculate}>
              Recalculate
            </LoadingButton>
          </Inline>
          {renderSummarySection(record)}
          {renderPeopleContextSection()}
        </Stack>
      </Box>
    );
  }

  const assessment = record.assessment;
  const allUnavailable = areAllSignalsUnavailable(assessment);
  const hasMissingSources = (assessment.missingSources?.length ?? 0) > 0;
  const lozengeAppearance = allUnavailable
    ? 'removed'
    : hasMissingSources && assessment.level === 'Low'
      ? 'warning'
      : LEVEL_APPEARANCE[assessment.level] || 'neutral';
  const levelLabel = allUnavailable
    ? 'Unavailable'
    : hasMissingSources
      ? `${assessment.level} (Partial)`
      : assessment.level;
  const blockThreshold = settings?.blockThreshold ?? DEFAULT_BLOCK_THRESHOLD;
  const isBlockedScore = !allUnavailable && assessment.score >= blockThreshold;
  const trimmedJustificationLen = justification.trim().length;
  const componentsLabel =
    Array.isArray(record.components) && record.components.length > 0
      ? record.components.join(', ')
      : allUnavailable
        ? 'Unavailable'
        : 'None';

  return (
    <Box padding="space.150">
      <Stack space="space.200">
        <Inline spread="space-between" alignBlock="center" shouldWrap>
          <Inline space="space.150" alignBlock="center">
            <Heading size="large">
              {allUnavailable ? 'Score Unavailable' : `${assessment.score} / 100`}
            </Heading>
            <Lozenge appearance={lozengeAppearance} isBold>
              {levelLabel}
            </Lozenge>
          </Inline>
          <Inline space="space.100">
            <LoadingButton appearance="primary" isLoading={recalculating} onClick={handleRecalculate}>
              Recalculate
            </LoadingButton>
          </Inline>
        </Inline>

        {override ? (
          <SectionMessage appearance="information" title="Release gate override active">
            <Stack space="space.050">
              <Text>
                Approved by {override.displayName} at {formatTimestamp(override.overriddenAt)} (at
                score {override.score}/100).
              </Text>
              <Text>Reason: {override.justification}</Text>
              <Text>Running a new assessment will cancel this override.</Text>
            </Stack>
          </SectionMessage>
        ) : isBlockedScore ? (
          <SectionMessage appearance="warning" title="Release gate blocked">
            <Text>
              Score {assessment.score}/100 meets or exceeds the project block threshold (
              {blockThreshold}). Gated workflow transitions will block unless risk is lowered or a
              project administrator records an override.
            </Text>
          </SectionMessage>
        ) : null}

        <Stack space="space.050">
          <Text>Components: {componentsLabel}</Text>
          <Text>Last run: {formatTimestamp(record.assessedAt)}</Text>
          {record.checklistIssueKey ? (
            <Text>
              Linked checklist:{' '}
              <Link href={buildIssueHref(record.siteBaseUrl, record.checklistIssueKey)} openNewTab>
                {record.checklistIssueKey}
              </Link>
            </Text>
          ) : null}
        </Stack>

        <Stack space="space.075">
          <Heading size="xsmall">Risk Reasons</Heading>
          {assessment.reasons.length === 0 ? (
            <Text>
              {allUnavailable
                ? 'All risk data sources were unavailable. Missing data is not zero risk — recalculate or check Jira/Confluence access.'
                : hasMissingSources
                  ? 'No risk signals detected in the sources that succeeded, though some sources were unavailable (see below).'
                  : 'No risk signals detected across all checked sources.'}
            </Text>
          ) : (
            <List type="unordered">
              {assessment.reasons.map((reason) => (
                <ListItem key={reason.rule}>
                  <Text>
                    {reason.summary}
                    {reason.issueKeys.length > 0 ? ' — ' : ''}
                    {reason.issueKeys.map((key, index) => (
                      <React.Fragment key={key}>
                        {index > 0 ? ', ' : ''}
                        <Link href={buildIssueHref(record.siteBaseUrl, key)} openNewTab>
                          {key}
                        </Link>
                      </React.Fragment>
                    ))}
                  </Text>
                </ListItem>
              ))}
            </List>
          )}
        </Stack>

        {assessment.missingSources.length > 0 ? (
          <SectionMessage appearance="warning" title="Unavailable data sources">
            <Text>
              These sources could not be retrieved and are not treated as zero risk:
            </Text>
            <List type="unordered">
              {assessment.missingSources.map((missing) => (
                <ListItem key={missing.source}>
                  <Text>
                    {formatSignalLabel(missing.source)}: {missing.status}
                    {missing.reason ? ` (${missing.reason})` : ''}
                  </Text>
                </ListItem>
              ))}
            </List>
          </SectionMessage>
        ) : null}

        {renderSummarySection(record)}

        <Stack space="space.075">
          <Heading size="xsmall">Suggested Reviewers (not auto-assigned)</Heading>
          {Array.isArray(record.suggestedReviewers) && record.suggestedReviewers.length > 0 ? (
            <List type="unordered">
              {record.suggestedReviewers.map((reviewer) => (
                <ListItem key={reviewer.accountId}>
                  <Text>
                    {reviewer.displayName} — {reviewer.reason}
                  </Text>
                </ListItem>
              ))}
            </List>
          ) : (
            <Text>No component lead or recent incident resolvers found.</Text>
          )}
        </Stack>

        {renderPeopleContextSection()}

        {isBlockedScore && !override && isProjectAdmin ? (
          <Stack space="space.100">
            <Heading size="xsmall">Project Admin Override</Heading>
            <Label labelFor="rrg-override-justification">
              Override justification (minimum {minJustificationLength} characters)
            </Label>
            <TextArea
              id="rrg-override-justification"
              name="justification"
              minimumRows={2}
              value={justification}
              onChange={(e) => setJustification(e.target.value)}
              placeholder="Explain why this release can proceed despite the risk score..."
            />
            <HelperMessage>
              {trimmedJustificationLen}/{minJustificationLength} minimum characters. Any new
              assessment cancels the override.
            </HelperMessage>
            {overrideError ? (
              <SectionMessage appearance="error" title="Override failed">
                <Text>{overrideError}</Text>
              </SectionMessage>
            ) : null}
            <Inline>
              <LoadingButton
                appearance="warning"
                isLoading={submittingOverride}
                isDisabled={trimmedJustificationLen < minJustificationLength}
                onClick={handleSubmitOverride}
              >
                Override Gate
              </LoadingButton>
            </Inline>
          </Stack>
        ) : null}

        {Array.isArray(record.actionWarnings) && record.actionWarnings.length > 0 ? (
          <SectionMessage appearance="warning" title="Action warnings">
            <List type="unordered">
              {record.actionWarnings.map((warning, idx) => (
                <ListItem key={`warn-${idx}`}>
                  <Text>{warning}</Text>
                </ListItem>
              ))}
            </List>
          </SectionMessage>
        ) : null}
      </Stack>
    </Box>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <IssuePanel />
  </React.StrictMode>,
);
