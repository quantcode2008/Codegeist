import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Heading,
  HelperMessage,
  Inline,
  Label,
  List,
  ListItem,
  LoadingButton,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Textfield,
  Toggle,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const LEVEL_APPEARANCE = {
  Low: 'success',
  Medium: 'warning',
  High: 'moved',
  Critical: 'danger',
};

const ProjectSettingsPage = () => {
  const productContext = useProductContext();
  const projectKey = productContext?.extension?.project?.key ?? null;

  const [targetStatus, setTargetStatus] = useState('Ready for Release');
  const [blockThreshold, setBlockThreshold] = useState('70');
  const [lookbackDays, setLookbackDays] = useState('14');
  const [createChecklistTask, setCreateChecklistTask] = useState(true);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [accessError, setAccessError] = useState(null);
  const [saveMessage, setSaveMessage] = useState(null);
  const [saveError, setSaveError] = useState(null);

  const [testIssueKey, setTestIssueKey] = useState('');
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState(null);
  const [testResult, setTestResult] = useState(null);

  const loadSettings = useCallback(async () => {
    if (!projectKey) {
      return;
    }
    setLoading(true);
    setAccessError(null);
    try {
      const response = await invoke('getProjectSettings');
      const s = response?.settings;
      if (s) {
        setTargetStatus(String(s.targetStatus ?? 'Ready for Release'));
        setBlockThreshold(String(s.blockThreshold ?? 70));
        setLookbackDays(String(s.lookbackDays ?? 14));
        setCreateChecklistTask(s.createChecklistTask !== false);
      }
    } catch (err) {
      setAccessError(err?.message || 'Unable to load project settings.');
    } finally {
      setLoading(false);
    }
  }, [projectKey]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const buildPayloadSettings = () => ({
    targetStatus: targetStatus.trim(),
    blockThreshold: Number.parseInt(blockThreshold, 10),
    lookbackDays: Number.parseInt(lookbackDays, 10),
    createChecklistTask,
  });

  const handleSave = async () => {
    setSaving(true);
    setSaveMessage(null);
    setSaveError(null);
    try {
      const response = await invoke('saveProjectSettings', buildPayloadSettings());
      const saved = response?.settings;
      if (saved) {
        setTargetStatus(String(saved.targetStatus));
        setBlockThreshold(String(saved.blockThreshold));
        setLookbackDays(String(saved.lookbackDays));
        setCreateChecklistTask(Boolean(saved.createChecklistTask));
      }
      setSaveMessage('Project settings saved.');
    } catch (err) {
      setSaveError(err?.message || 'Failed to save project settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleTestIssue = async () => {
    setTesting(true);
    setTestError(null);
    setTestResult(null);
    try {
      const response = await invoke('testWithIssueKey', {
        issueKey: testIssueKey.trim(),
        settings: buildPayloadSettings(),
      });
      setTestResult(response);
    } catch (err) {
      setTestError(err?.message || 'Failed to test issue assessment.');
    } finally {
      setTesting(false);
    }
  };

  if (!productContext || loading) {
    return (
      <Box padding="space.200">
        <Inline space="space.100" alignBlock="center">
          <Spinner size="medium" label="Loading project settings" />
          <Text>Loading Release Risk Guardian settings...</Text>
        </Inline>
      </Box>
    );
  }

  if (accessError) {
    return (
      <Box padding="space.200">
        <SectionMessage appearance="error" title="Project administrators only">
          <Text>{accessError}</Text>
        </SectionMessage>
      </Box>
    );
  }

  return (
    <Box padding="space.200">
      <Stack space="space.300">
        <Stack space="space.075">
          <Heading size="large">Release Risk Guardian Settings ({projectKey})</Heading>
          <Text>
            Configure automatic risk evaluation, blocking thresholds, and remediation checklists
            for this project. Only project administrators can view or edit these settings.
          </Text>
        </Stack>

        <Stack space="space.200">
          <Stack space="space.050">
            <Label labelFor="rrg-target-status">Target status name</Label>
            <Textfield
              id="rrg-target-status"
              name="targetStatus"
              value={targetStatus}
              onChange={(e) => setTargetStatus(e.target.value)}
              placeholder="Ready for Release"
            />
            <HelperMessage>
              Issues transitioning into this status trigger an automatic risk assessment.
            </HelperMessage>
          </Stack>

          <Stack space="space.050">
            <Label labelFor="rrg-block-threshold">Block threshold (0-100)</Label>
            <Textfield
              id="rrg-block-threshold"
              name="blockThreshold"
              type="number"
              min={0}
              max={100}
              value={blockThreshold}
              onChange={(e) => setBlockThreshold(e.target.value)}
            />
            <HelperMessage>
              Workflow transitions using the Release Risk Guardian validator block when score is at
              or above this value (default: 70).
            </HelperMessage>
          </Stack>

          <Stack space="space.050">
            <Label labelFor="rrg-lookback-days">Incident look-back window (days, 1-90)</Label>
            <Textfield
              id="rrg-lookback-days"
              name="lookbackDays"
              type="number"
              min={1}
              max={90}
              value={lookbackDays}
              onChange={(e) => setLookbackDays(e.target.value)}
            />
            <HelperMessage>
              Number of days back to count Bugs labelled &quot;incident&quot; on the same component
              (default: 14).
            </HelperMessage>
          </Stack>

          <Stack space="space.050">
            <Label labelFor="rrg-checklist-toggle">Create linked checklist Task (High/Critical)</Label>
            <Toggle
              id="rrg-checklist-toggle"
              name="createChecklistTask"
              label="Create linked checklist Task when risk level is High or Critical"
              isChecked={createChecklistTask}
              onChange={(e) => setCreateChecklistTask(Boolean(e.target.checked))}
            />
          </Stack>

          {saveError ? (
            <SectionMessage appearance="error" title="Could not save settings">
              <Text>{saveError}</Text>
            </SectionMessage>
          ) : null}

          {saveMessage ? (
            <SectionMessage appearance="success" title="Saved">
              <Text>{saveMessage}</Text>
            </SectionMessage>
          ) : null}

          <Inline space="space.100">
            <LoadingButton appearance="primary" isLoading={saving} onClick={handleSave}>
              Save settings
            </LoadingButton>
          </Inline>
        </Stack>

        <Stack space="space.150">
          <Heading size="medium">Test with issue key</Heading>
          <Text>
            Run a read-only dry-run assessment using the settings above without modifying comments,
            checklists, or stored overrides.
          </Text>
          <Inline space="space.100" alignBlock="end">
            <Box>
              <Label labelFor="rrg-test-issue-key">Issue key</Label>
              <Textfield
                id="rrg-test-issue-key"
                name="testIssueKey"
                value={testIssueKey}
                onChange={(e) => setTestIssueKey(e.target.value)}
                placeholder="Enter issue key"
              />
            </Box>
            <LoadingButton appearance="default" isLoading={testing} onClick={handleTestIssue}>
              Test with issue key
            </LoadingButton>
          </Inline>

          {testError ? (
            <SectionMessage appearance="error" title="Dry-run failed">
              <Text>{testError}</Text>
            </SectionMessage>
          ) : null}

          {testResult ? (
            testResult.status === 'cannot_assess' ? (
              <SectionMessage appearance="warning" title={`Result for ${testResult.issueKey}`}>
                <Text>{testResult.message || 'cannot assess: no component'}</Text>
              </SectionMessage>
            ) : (
              <SectionMessage
                appearance={testResult.wouldBlock ? 'warning' : 'success'}
                title={`Dry-run for ${testResult.issueKey}`}
              >
                <Stack space="space.100">
                  <Inline space="space.100" alignBlock="center">
                    <Text>
                      Score: {testResult.assessment.score} / 100 (Threshold: {testResult.threshold})
                    </Text>
                    <Lozenge
                      appearance={LEVEL_APPEARANCE[testResult.assessment.level] || 'neutral'}
                      isBold
                    >
                      {testResult.assessment.level}
                    </Lozenge>
                    <Lozenge appearance={testResult.wouldBlock ? 'removed' : 'success'}>
                      {testResult.wouldBlock ? 'Would Block' : 'Would Allow'}
                    </Lozenge>
                  </Inline>
                  {testResult.assessment.reasons.length > 0 ? (
                    <List type="unordered">
                      {testResult.assessment.reasons.map((r) => (
                        <ListItem key={r.rule}>
                          <Text>
                            {r.summary}
                            {r.issueKeys.length > 0 ? ` (${r.issueKeys.join(', ')})` : ''}
                          </Text>
                        </ListItem>
                      ))}
                    </List>
                  ) : (
                    <Text>No risk signals detected for available sources.</Text>
                  )}
                  {testResult.assessment.missingSources.length > 0 ? (
                    <Text>
                      Unavailable sources:{' '}
                      {testResult.assessment.missingSources.map((m) => m.source).join(', ')}
                    </Text>
                  ) : null}
                </Stack>
              </SectionMessage>
            )
          ) : null}
        </Stack>
      </Stack>
    </Box>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <ProjectSettingsPage />
  </React.StrictMode>,
);
