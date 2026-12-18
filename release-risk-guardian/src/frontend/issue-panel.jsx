import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  EmptyState,
  Heading,
  Inline,
  Link,
  List,
  ListItem,
  LoadingButton,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  useProductContext,
} from '@forge/react';
import { invoke, rovo } from '@forge/bridge';

const ROVO_AGENT_KEY = 'release-risk-guardian-agent';
const ROVO_AGENT_NAME = 'Release Risk Guardian';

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
  const [loading, setLoading] = useState(true);
  const [recalculating, setRecalculating] = useState(false);
  const [openingRovo, setOpeningRovo] = useState(false);
  const [rovoMessage, setRovoMessage] = useState(null);
  const [error, setError] = useState(null);

  const loadAssessment = useCallback(async () => {
    if (!issueKey) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const response = await invoke('getAssessment');
      setRecord(response?.record ?? null);
    } catch (err) {
      setError(err?.message || 'Failed to load release risk assessment.');
    } finally {
      setLoading(false);
    }
  }, [issueKey]);

  useEffect(() => {
    loadAssessment();
  }, [loadAssessment]);

  const handleRecalculate = async () => {
    setRecalculating(true);
    setError(null);
    try {
      const response = await invoke('recalculateAssessment');
      setRecord(response?.record ?? null);
    } catch (err) {
      setError(err?.message || 'Failed to recalculate release risk.');
    } finally {
      setRecalculating(false);
    }
  };

  const handleExplainWithRovo = async () => {
    if (!issueKey) {
      return;
    }
    setOpeningRovo(true);
    setRovoMessage(null);
    try {
      const isEnabled = typeof rovo?.isEnabled === 'function' ? await rovo.isEnabled() : true;
      if (!isEnabled) {
        setRovoMessage(
          'Rovo is not enabled or available on this Jira site. Ask an administrator to enable Rovo, or review the risk breakdown and checklist directly in this panel.',
        );
        return;
      }

      await rovo.open({
        type: 'forge',
        agentKey: ROVO_AGENT_KEY,
        agentName: ROVO_AGENT_NAME,
        prompt: `Explain the release risk assessment, team/goal context, and next actions for ${issueKey}.`,
      });
    } catch (err) {
      const detail = err?.message ? ` (${err.message})` : '';
      setRovoMessage(
        `Rovo is unavailable right now${detail}. You can still use the deterministic risk score, reasons, and suggested reviewers shown in this panel.`,
      );
    } finally {
      setOpeningRovo(false);
    }
  };

  const rovoNotice = rovoMessage ? (
    <SectionMessage appearance="information" title="Rovo unavailable">
      <Text>{rovoMessage}</Text>
    </SectionMessage>
  ) : null;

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
          {rovoNotice}
          <Inline space="space.100">
            <LoadingButton appearance="primary" isLoading={recalculating} onClick={handleRecalculate}>
              Recalculate
            </LoadingButton>
            <LoadingButton appearance="default" isLoading={openingRovo} onClick={handleExplainWithRovo}>
              Explain with Rovo
            </LoadingButton>
          </Inline>
        </Stack>
      </Box>
    );
  }

  if (!record) {
    return (
      <Box padding="space.150">
        <Stack space="space.150">
          {rovoNotice}
          <EmptyState
            header="No release risk assessment yet"
            description="Move this issue to Ready for Release or run an assessment now."
            primaryAction={
              <LoadingButton appearance="primary" isLoading={recalculating} onClick={handleRecalculate}>
                Recalculate
              </LoadingButton>
            }
            secondaryAction={
              <LoadingButton appearance="default" isLoading={openingRovo} onClick={handleExplainWithRovo}>
                Explain with Rovo
              </LoadingButton>
            }
          />
        </Stack>
      </Box>
    );
  }

  if (record.status === 'cannot_assess') {
    return (
      <Box padding="space.150">
        <Stack space="space.150">
          <SectionMessage appearance="warning" title="Cannot assess release risk">
            <Text>{record.message || 'cannot assess: no component'}</Text>
          </SectionMessage>
          {rovoNotice}
          <Text>Last run: {formatTimestamp(record.assessedAt)}</Text>
          <Inline space="space.100">
            <LoadingButton appearance="primary" isLoading={recalculating} onClick={handleRecalculate}>
              Recalculate
            </LoadingButton>
            <LoadingButton appearance="default" isLoading={openingRovo} onClick={handleExplainWithRovo}>
              Explain with Rovo
            </LoadingButton>
          </Inline>
        </Stack>
      </Box>
    );
  }

  const assessment = record.assessment;
  const lozengeAppearance = LEVEL_APPEARANCE[assessment.level] || 'neutral';
  const componentsLabel =
    Array.isArray(record.components) && record.components.length > 0
      ? record.components.join(', ')
      : 'None';

  return (
    <Box padding="space.150">
      <Stack space="space.200">
        <Inline spread="space-between" alignBlock="center" shouldWrap>
          <Inline space="space.150" alignBlock="center">
            <Heading size="large">{assessment.score} / 100</Heading>
            <Lozenge appearance={lozengeAppearance} isBold>
              {assessment.level}
            </Lozenge>
          </Inline>
          <Inline space="space.100">
            <LoadingButton appearance="default" isLoading={openingRovo} onClick={handleExplainWithRovo}>
              Explain with Rovo
            </LoadingButton>
            <LoadingButton appearance="primary" isLoading={recalculating} onClick={handleRecalculate}>
              Recalculate
            </LoadingButton>
          </Inline>
        </Inline>

        {rovoNotice}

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
            <Text>No risk signals detected for available sources.</Text>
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
                    {missing.source}: {missing.status}
                    {missing.reason ? ` (${missing.reason})` : ''}
                  </Text>
                </ListItem>
              ))}
            </List>
          </SectionMessage>
        ) : null}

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
