import { useCallback, useEffect, useState } from 'react';
import { Announcer } from './components/Announcer';
import { Dialog } from './components/Dialog';
import { ExportPanel } from './components/ExportPanel';
import { DropZone } from './components/DropZone';
import { Footer } from './components/Footer';
import { Header } from './components/Header';
import { HistorySettings } from './components/HistorySettings';
import { RecoveryBanner } from './components/RecoveryBanner';
import { JobControls } from './components/JobControls';
import { JobProgress } from './components/JobProgress';
import { ModelManager } from './components/ModelManager';
import { ModelStatus } from './components/ModelStatus';
import { PrivacyDetails, PrivacyNote } from './components/PrivacyNote';
import { ProcessingSettings } from './components/ProcessingSettings';
import { QueueList } from './components/QueueList';
import { SettingsDialog } from './components/SettingsDialog';
import { TranscriptionOptions } from './components/TranscriptionOptions';
import { TranscriptEditor } from './components/TranscriptEditor';
import { useModelCacheStatus } from './hooks/useModelCache';
import { useProbeQueue } from './hooks/useProbeQueue';
import { useTheme } from './hooks/useTheme';
import { useWindowFileDrop } from './hooks/useWindowFileDrop';
import { announce } from './lib/announcer';
import { detectCapabilities } from './lib/gpu/capabilities';
import { classifyInferenceError } from './lib/gpu/errors';
import type { ModelId } from './lib/models/registry';
import { effectiveDevice, effectiveModelId, getEngineManager } from './services/engine';
import { ACTIVE_STATUSES } from './state/job';
import { isItemReady } from './state/selectors';
import { useAppStore } from './state/store';
import { transcriptionController } from './services/transcription-controller';
import { persistence, recordToItem } from './services/persistence';
import { ensureFile } from './services/recovery';
import { pickFilesWithHandles, supportsFileHandles } from './services/file-access';
import type { QueueItem } from './state/types';

function describeAdded(added: number, duplicates: number): string {
  const parts: string[] = [];
  if (added > 0) parts.push(added === 1 ? 'Added 1 file.' : `Added ${added} files.`);
  if (duplicates > 0) {
    parts.push(
      duplicates === 1
        ? '1 file was already in the queue.'
        : `${duplicates} files were already in the queue.`,
    );
  }
  return parts.join(' ');
}

export function App() {
  const { preference, setPreference } = useTheme();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);

  const items = useAppStore((state) => state.items);
  const addFiles = useAppStore((state) => state.addFiles);
  const removeItem = useAppStore((state) => state.removeItem);
  const selectTrack = useAppStore((state) => state.selectTrack);
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const capabilities = useAppStore((state) => state.capabilities);
  const setCapabilities = useAppStore((state) => state.setCapabilities);
  const engine = useAppStore((state) => state.engine);
  const selectedItemId = useAppStore((state) => state.selectedItemId);
  const selectItem = useAppStore((state) => state.selectItem);
  const restoreItems = useAppStore((state) => state.restoreItems);
  const attachFile = useAppStore((state) => state.attachFile);
  const persistenceError = useAppStore((state) => state.persistenceError);
  const recoverable = items.filter((item) => item.recovered && item.job.status === 'paused');

  useEffect(() => {
    let active = true;
    void persistence.recover().then((recovered) => {
      if (!active || recovered.length === 0) return;
      restoreItems(recovered);
      announce(
        recovered.length === 1
          ? 'An unfinished transcription was recovered.'
          : `${recovered.length} unfinished transcriptions were recovered.`,
      );
    });
    return () => {
      active = false;
    };
  }, [restoreItems]);

  const resumeItem = useCallback(async (item: QueueItem, mode: 'resume' | 'continue') => {
    if (!(await ensureFile(item))) return;
    if (mode === 'resume') transcriptionController.resume(item.id);
    else transcriptionController.continueJob(item.id);
  }, []);
  const busy = items.some((item) => ACTIVE_STATUSES.includes(item.job.status));
  const startable = items.filter((item) => isItemReady(item) && item.job.status === 'idle');
  const [confirmClear, setConfirmClear] = useState(false);
  const shownItem =
    items.find((item) => item.id === selectedItemId) ??
    items.find((item) => item.job.status !== 'idle') ??
    null;
  const filesRemaining = items.filter((item) => ACTIVE_STATUSES.includes(item.job.status)).length;
  const modelId = capabilities ? effectiveModelId(settings, capabilities) : null;
  const device = capabilities ? effectiveDevice(settings, capabilities) : null;
  const cacheStatus = useModelCacheStatus(modelId, device, capabilities, engine.status);

  const loadModel = useCallback(
    (id: ModelId) => {
      if (!capabilities) return;
      getEngineManager()
        .ensure(id, settings.device, capabilities)
        .then((used) => announce(`Model ready on the ${used === 'webgpu' ? 'GPU' : 'CPU'}.`))
        .catch((error: unknown) => {
          announce(classifyInferenceError(error).message, 'assertive');
        });
    },
    [capabilities, settings.device],
  );

  useProbeQueue();

  useEffect(() => {
    let active = true;
    void detectCapabilities().then((detected) => {
      if (active) setCapabilities(detected);
    });
    return () => {
      active = false;
    };
  }, [setCapabilities]);

  const handleFiles = useCallback(
    (files: File[]) => {
      const { added, duplicates } = addFiles(files);
      announce(describeAdded(added.length, duplicates.length));
    },
    [addFiles],
  );

  const dragging = useWindowFileDrop(handleFiles);

  return (
    <>
      <a className="skip-link" href="#main">
        Skip to main content
      </a>
      <Header
        themePreference={preference}
        onThemeChange={setPreference}
        onOpenSettings={() => setSettingsOpen(true)}
      />
      <main id="main" className="page" tabIndex={-1}>
        <section className="intro" aria-labelledby="page-title">
          <h1 id="page-title" className="intro__title">
            Video to text, privately.
          </h1>
          <p className="intro__subtitle">
            Transcribe video and audio files directly on your device.
          </p>
          <PrivacyNote onShowDetails={() => setPrivacyOpen(true)} />
        </section>

        <RecoveryBanner
          items={recoverable}
          onResume={(item) => void resumeItem(item, 'resume')}
          onShow={(item) => selectItem(item.id)}
          onDiscard={(item) => {
            void persistence.remove(item.id);
            removeItem(item.id);
            announce('Saved progress discarded.');
          }}
        />

        <DropZone
          onFiles={handleFiles}
          dragging={dragging}
          compact={items.length > 0}
          {...(settings.rememberFileAccess && settings.persistHistory && supportsFileHandles()
            ? {
                onChooseFiles: () => {
                  void pickFilesWithHandles().then((picked) => {
                    if (!picked) return;
                    const { added } = addFiles(picked.map((entry) => entry.file));
                    for (const item of added) {
                      const match = picked.find((entry) => entry.file === item.file);
                      if (match) attachFile(item.id, match.file, match.handle);
                    }
                    announce(describeAdded(added.length, picked.length - added.length));
                  });
                },
              }
            : {})}
        />

        <QueueList
          items={items}
          onRemove={(id) => {
            removeItem(id);
            announce('File removed from the queue.');
          }}
          onClear={() => {
            if (busy) {
              setConfirmClear(true);
              return;
            }
            transcriptionController.clearQueue();
            announce('Queue cleared.');
          }}
          onSelectTrack={selectTrack}
          selectedItemId={shownItem?.id ?? null}
          onSelect={selectItem}
        />

        <TranscriptionOptions
          settings={settings}
          capabilities={capabilities}
          cacheStatus={cacheStatus}
          disabled={busy}
          onChange={updateSettings}
        >
          <ModelStatus
            engine={
              engine.status === 'ready' && engine.modelId !== modelId
                ? { ...engine, status: 'idle' }
                : engine
            }
            onRetry={engine.modelId ? () => loadModel(engine.modelId as ModelId) : undefined}
          />
          <div className="options__actions">
            <button
              type="button"
              className="button button--primary button--large"
              disabled={!capabilities || startable.length === 0}
              onClick={() => {
                transcriptionController.start();
                announce('Transcription started.');
              }}
            >
              {startable.length > 1 ? `Transcribe ${startable.length} files` : 'Transcribe'}
            </button>
            {items.length === 0 ? (
              <p className="field-hint">Add a video or audio file to start.</p>
            ) : startable.length === 0 && !busy ? (
              <p className="field-hint">Every file in the list has been processed.</p>
            ) : null}
          </div>
        </TranscriptionOptions>

        {shownItem ? (
          <>
            <JobProgress
              item={shownItem}
              filesRemaining={filesRemaining}
              actions={
                <JobControls
                  job={shownItem.job}
                  fileName={shownItem.name}
                  onPause={() => transcriptionController.pause(shownItem.id)}
                  onResume={() => void resumeItem(shownItem, 'resume')}
                  onCancel={() => {
                    transcriptionController.cancel(shownItem.id);
                    announce('Transcription cancelled.');
                  }}
                  onContinue={() => void resumeItem(shownItem, 'continue')}
                  onRetryFailed={() => transcriptionController.retryFailed(shownItem.id)}
                  onStartOver={() => {
                    transcriptionController.reset(shownItem.id);
                    announce('Transcript cleared. Select Transcribe to start again.');
                  }}
                />
              }
            />
            <section className="panel transcript" aria-labelledby="transcript-title">
              <div className="section-heading">
                <h2 id="transcript-title" className="section-heading__title">
                  Transcript
                </h2>
                <span className="section-heading__meta">
                  {shownItem.job.segments.length === 1
                    ? '1 segment'
                    : `${shownItem.job.segments.length} segments`}
                </span>
              </div>
              <TranscriptEditor key={shownItem.id} item={shownItem} />
            </section>
            {shownItem.job.status !== 'idle' ? (
              <ExportPanel
                key={`export-${shownItem.id}`}
                item={shownItem}
                completedItems={items.filter((item) => item.job.status === 'completed')}
              />
            ) : null}
          </>
        ) : null}
      </main>
      <Footer onShowPrivacy={() => setPrivacyOpen(true)} />

      <SettingsDialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        themePreference={preference}
        onThemeChange={setPreference}
      >
        <ProcessingSettings
          device={settings.device}
          capabilities={capabilities}
          onDeviceChange={(next) => updateSettings({ device: next })}
        />
        <ModelManager
          capabilities={capabilities}
          devicePreference={settings.device}
          busyModelId={
            engine.status === 'loading' || engine.status === 'warming-up' ? engine.modelId : null
          }
          onDownload={loadModel}
          refreshKey={engine.status}
        />
        <HistorySettings
          persistHistory={settings.persistHistory}
          rememberFileAccess={settings.rememberFileAccess}
          persistenceError={persistenceError}
          onChange={updateSettings}
          refreshKey={items.map((item) => item.job.status).join()}
          onOpen={async (record) => {
            const segments = await persistence.segments(record.id);
            const edits = await persistence.edits(record.id);
            restoreItems([recordToItem(record, segments, false, edits)]);
            selectItem(record.id);
            setSettingsOpen(false);
          }}
        />
      </SettingsDialog>
      <Dialog
        open={confirmClear}
        onClose={() => setConfirmClear(false)}
        title="Stop and clear the list?"
        description="Transcription is still running. Clearing the list stops it."
      >
        <div className="dialog__actions">
          <button type="button" className="button" onClick={() => setConfirmClear(false)}>
            Keep working
          </button>
          <button
            type="button"
            className="button button--danger"
            onClick={() => {
              transcriptionController.clearQueue();
              setConfirmClear(false);
              announce('Transcription stopped and queue cleared.');
            }}
          >
            Stop and clear
          </button>
        </div>
      </Dialog>
      <Dialog
        open={privacyOpen}
        onClose={() => setPrivacyOpen(false)}
        title="How Transcriber handles your files"
      >
        <PrivacyDetails />
      </Dialog>
      <Announcer />
    </>
  );
}
