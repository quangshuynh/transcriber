import { useCallback, useEffect, useMemo, useState } from 'react';
import { TriangleExclamationPoint } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { AddMedia, type AddMode } from './components/AddMedia';
import { Announcer } from './components/Announcer';
import { CompanionPanel } from './components/CompanionPanel';
import { ConfirmDialog, type Confirmation } from './components/ConfirmDialog';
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
import { QueuePanel, type QueueActions } from './components/QueuePanel';
import { ImportSettings } from './components/ImportSettings';
import { SettingsDialog } from './components/SettingsDialog';
import { TranscriptionOptions } from './components/TranscriptionOptions';
import { TranscriptEditor } from './components/TranscriptEditor';
import { UrlImport } from './components/UrlImport';
import { useCompanionDetection } from './hooks/useCompanionDetection';
import { useModelCacheStatus } from './hooks/useModelCache';
import { useProbeQueue } from './hooks/useProbeQueue';
import { useTheme } from './hooks/useTheme';
import { useWindowFileDrop } from './hooks/useWindowFileDrop';
import { announce } from './lib/announcer';
import { companionSupport } from './lib/companion/permission';
import {
  addFilesButton,
  firstButton,
  focusAfterRender,
  mainLandmark,
  primaryAction,
} from './lib/focus';
import { sanitizeDisplayName } from './lib/text/sanitize';
import { detectCapabilities } from './lib/gpu/capabilities';
import { classifyInferenceError } from './lib/gpu/errors';
import type { ModelId } from './lib/models/registry';
import { effectiveDevice, effectiveModelId, getEngineManager } from './services/engine';
import { isConnected, useCompanion } from './state/companion';
import { ACTIVE_STATUSES } from './state/job';
import { awaitingMedia, isImporting, isItemReady, needsImport } from './state/selectors';
import { useAppStore } from './state/store';
import { companion } from './services/companion';
import { importManager } from './services/import-manager';
import { transcriptionController } from './services/transcription-controller';
import { claimJob, syncJobClaims } from './services/job-locks';
import { persistence, recordToItem } from './services/persistence';
import { ensureFile, reattachFiles } from './services/recovery';
import { pickFilesWithHandles, supportsFileHandles } from './services/file-access';
import type { QueueItem } from './state/types';

function describeAdded(added: number, duplicates: number, reattached = 0, mismatched = 0) {
  const parts: string[] = [];
  if (added > 0) parts.push(added === 1 ? 'Added 1 file.' : `Added ${added} files.`);
  if (reattached > 0) {
    parts.push(
      reattached === 1
        ? 'Selected the original file of 1 saved transcription again.'
        : `Selected the original files of ${reattached} saved transcriptions again.`,
    );
  }
  if (mismatched > 0) {
    parts.push(
      mismatched === 1
        ? '1 file has the name of a saved transcription but different contents, so it was not added.'
        : `${mismatched} files have the names of saved transcriptions but different contents, so they were not added.`,
    );
  }
  if (duplicates > 0) {
    parts.push(
      duplicates === 1
        ? '1 file was already in the queue.'
        : `${duplicates} files were already in the queue.`,
    );
  }
  return parts.join(' ');
}

/** A control in a queue row, found by its data attribute. */
function rowControl(itemId: string, selector: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `[data-testid="queue-row"][data-item-id="${itemId}"] ${selector}:not([disabled])`,
  );
}

export function App() {
  const { preference, setPreference } = useTheme();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [addMode, setAddMode] = useState<AddMode>('files');
  const [support] = useState(companionSupport);
  const companionState = useCompanion();
  // Only people who import from links ever hear about the companion.
  useCompanionDetection(addMode === 'url' && support === 'supported');

  /** Connects the companion where its progress can be followed: in the panel of the URL tab. */
  const connectCompanion = useCallback(() => {
    setAddMode('url');
    void companion.connect();
    // Once the tab is shown. Focusing the panel's button also scrolls it into view.
    setTimeout(() => document.querySelector<HTMLElement>('[data-companion] button')?.focus(), 0);
  }, []);

  const items = useAppStore((state) => state.items);
  const addFiles = useAppStore((state) => state.addFiles);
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
  const queueStatus = useAppStore((state) => state.queue.status);
  const recoverable = items.filter(
    (item) => item.recovered && (item.job.status === 'paused' || item.job.status === 'interrupted'),
  );

  // The queue starts each waiting file as soon as it can while it runs (files added or
  // inspected later included), for as long as this page is open.
  useEffect(() => transcriptionController.connect(), []);
  useEffect(() => importManager.connect(), []);

  // The jobs in this tab's list belong to it, so other tabs leave them alone (see job-locks).
  const itemIds = items.map((item) => item.id).join('\n');
  useEffect(() => {
    syncJobClaims(itemIds === '' ? [] : itemIds.split('\n'));
  }, [itemIds]);

  // The queue as it was when the page was last closed; from then on, its order and contents are
  // stored as they change (only after restoring, so restored jobs are not taken for removed ones).
  useEffect(() => {
    let active = true;
    let disconnect: (() => void) | null = null;
    void persistence.restoreQueue().then((restored) => {
      if (!active) return;
      if (restored.length > 0) restoreItems(restored);
      // Media imported from links: attached again where it is still stored, cleaned up where
      // nothing needs it.
      void importManager.recover();
      if (restored.length > 0) {
        const unfinished = restored.filter(
          (item) => item.job.status === 'interrupted' || item.job.status === 'paused',
        ).length;
        // Downloads from links do not continue on their own after a reload.
        const stopped = restored.filter(
          (item) => item.source?.import.status === 'interrupted',
        ).length;
        announce(
          [
            unfinished === 0
              ? 'Your queue was restored.'
              : unfinished === 1
                ? 'Your queue was restored, with 1 unfinished transcription.'
                : `Your queue was restored, with ${unfinished} unfinished transcriptions.`,
            stopped === 0
              ? ''
              : stopped === 1
                ? '1 download from a link stopped when the page closed; resume it from the queue.'
                : `${stopped} downloads from links stopped when the page closed; resume them from the queue.`,
          ]
            .filter(Boolean)
            .join(' '),
        );
      }
      disconnect = persistence.connectQueue();
    });
    return () => {
      active = false;
      disconnect?.();
    };
  }, [restoreItems]);

  // Every way of restarting work first makes sure the original file is available and verified
  // (jobs recovered or reopened from history have none until it is selected again).
  const resumeItem = useCallback(async (item: QueueItem, mode: 'resume' | 'retry') => {
    // Media from a link is downloaded again instead (continuing where the download stopped).
    if (needsImport(item)) {
      if (!importManager.retry(item.id)) {
        announce('This link is not saved in the browser. Paste the link again to import it.');
      }
      return;
    }
    if (!(await ensureFile(item))) return;
    if (mode === 'resume') transcriptionController.resumeJob(item.id);
    else transcriptionController.retryJob(item.id);
  }, []);
  const busy =
    queueStatus !== 'idle' || items.some((item) => ACTIVE_STATUSES.includes(item.job.status));
  // Media still downloading from a link counts: the queue waits for it.
  const startable = items.filter(
    (item) =>
      item.job.status === 'waiting' &&
      ((item.file !== null && isItemReady(item)) || isImporting(item)),
  );
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  // A link whose media never arrived has no transcript to show; its queue row explains it.
  const shownItem =
    items.find((item) => item.id === selectedItemId && !awaitingMedia(item)) ??
    items.find((item) => item.job.status !== 'waiting' && !awaitingMedia(item)) ??
    null;
  const filesRemaining = items.filter(
    (item) => item.job.status === 'waiting' || ACTIVE_STATUSES.includes(item.job.status),
  ).length;
  const modelId = capabilities ? effectiveModelId(settings, capabilities) : null;
  const device = capabilities ? effectiveDevice(settings, capabilities) : null;
  const cacheStatus = useModelCacheStatus(modelId, device, capabilities, engine.status);
  const queue = useAppStore((state) => state.queue);
  // The same array until a file completes or leaves, so the export panel is not re-rendered.
  const completedItems = useAppStore(
    useShallow((state) => state.items.filter((item) => item.job.status === 'completed')),
  );

  // Read the latest state when used, so these stay the same object and unchanged queue rows
  // do not re-render on every update.
  const queueActions = useMemo<QueueActions>(() => {
    const find = (id: string) => useAppStore.getState().items.find((item) => item.id === id);
    /** A transcript that exists only in this page: removing it loses it. */
    const unsaved = (item: QueueItem) =>
      item.job.segments.length > 0 &&
      (!useAppStore.getState().settings.persistHistory || item.job.saveError !== null);
    return {
      onStart: () => transcriptionController.startQueue(),
      onPause: () => transcriptionController.pauseQueue(),
      onResume: () => {
        transcriptionController.resumeQueue();
        announce('Queue resumed.');
      },
      onStopAfterCurrent: () => transcriptionController.stopAfterCurrent(),
      onCancelQueue: () => {
        const waiting = useAppStore
          .getState()
          .items.filter((item) => item.job.status === 'waiting').length;
        setConfirmation({
          title: 'Cancel the queue?',
          description: `The file being transcribed stops and keeps the text so far${
            waiting > 0
              ? `, and ${waiting === 1 ? '1 waiting file is' : `${waiting} waiting files are`} cancelled`
              : ''
          }. Completed transcripts are kept.`,
          confirmLabel: 'Cancel queue',
          cancelLabel: 'Keep transcribing',
          onConfirm: () => transcriptionController.cancelQueue(),
        });
      },
      onRemoveCompleted: () => {
        const completed = useAppStore
          .getState()
          .items.filter((item) => item.job.status === 'completed');
        const remove = () => {
          const count = transcriptionController.removeCompleted();
          announce(
            `Removed ${count === 1 ? '1 completed file' : `${count} completed files`} from the queue.`,
          );
          focusAfterRender(addFilesButton, mainLandmark);
        };
        const lost = completed.filter(unsaved).length;
        if (lost === 0) {
          remove();
          return;
        }
        setConfirmation({
          title: `Remove ${completed.length === 1 ? '1 completed file' : `${completed.length} completed files`}?`,
          description: `${
            lost === 1 ? '1 of these transcripts is' : `${lost} of these transcripts are`
          } not saved in this browser and will be lost unless you download ${lost === 1 ? 'it' : 'them'} first.`,
          confirmLabel: 'Remove',
          cancelLabel: 'Keep files',
          onConfirm: remove,
        });
      },
      onClear: () => {
        const state = useAppStore.getState();
        const clear = (message: string) => {
          transcriptionController.clearQueue();
          announce(message);
          focusAfterRender(addFilesButton, mainLandmark);
        };
        const running =
          state.queue.status !== 'idle' ||
          state.items.some((item) => ACTIVE_STATUSES.includes(item.job.status));
        if (running) {
          setConfirmation({
            title: 'Stop and clear the queue?',
            description: 'Transcription is still running. Clearing the queue stops it.',
            confirmLabel: 'Stop and clear',
            cancelLabel: 'Keep working',
            onConfirm: () => clear('Transcription stopped and queue cleared.'),
          });
          return;
        }
        if (state.items.some(unsaved)) {
          setConfirmation({
            title: 'Clear the queue?',
            description:
              'Some transcripts are not saved in this browser, so any you have not downloaded will be lost.',
            confirmLabel: 'Clear queue',
            cancelLabel: 'Keep files',
            onConfirm: () => clear('Queue cleared.'),
          });
          return;
        }
        clear('Queue cleared.');
      },
      onView: (id) => {
        useAppStore.getState().selectItem(id);
        // The View button of the shown file disappears; continue at its title.
        focusAfterRender(() => document.getElementById('job-title'), mainLandmark);
      },
      onRetry: (id) => {
        const item = find(id);
        if (item) void resumeItem(item, 'retry');
      },
      onSelectFile: (id) => {
        const item = find(id);
        if (!item) return;
        if (item.job.status === 'paused' || item.job.status === 'interrupted') {
          void resumeItem(item, 'resume');
        } else {
          void ensureFile(item);
        }
      },
      onRemove: (id) => {
        const item = find(id);
        const remove = () => {
          transcriptionController.removeJob(id);
          announce('File removed from the queue.');
        };
        if (item && unsaved(item)) {
          setConfirmation({
            title: `Remove ${sanitizeDisplayName(item.name)}?`,
            description:
              'Its transcript is not saved in this browser and will be lost unless you download it first.',
            confirmLabel: 'Remove',
            cancelLabel: 'Keep file',
            onConfirm: () => {
              remove();
              focusAfterRender(
                () => document.querySelector<HTMLElement>('[data-remove]:not([disabled])'),
                addFilesButton,
                mainLandmark,
              );
            },
          });
          return;
        }
        remove();
      },
      onSelectTrack: (id, trackId) => useAppStore.getState().selectTrack(id, trackId),
      onCancelImport: (id) => {
        const item = find(id);
        importManager.cancel(id);
        if (item) announce(`Import of ${sanitizeDisplayName(item.name)} cancelled.`);
        // The Cancel button is replaced by Retry in the same row.
        focusAfterRender(
          () => rowControl(id, '[data-retry-import]'),
          () => rowControl(id, '[data-remove]'),
          mainLandmark,
        );
      },
      onRetryImport: (id) => {
        const item = find(id);
        if (!importManager.retry(id)) {
          announce('This link is not saved in the browser. Paste the link again to import it.');
          return;
        }
        if (item) announce(`Importing ${sanitizeDisplayName(item.name)} again.`);
        focusAfterRender(
          () => rowControl(id, '[data-cancel-import]'),
          () => rowControl(id, '[data-remove]'),
          mainLandmark,
        );
      },
      onUseCompanion: (id) => {
        const item = find(id);
        void importManager.importWithCompanion(id).then((outcome) => {
          if (outcome === 'waiting') {
            connectCompanion();
          } else if (outcome === 'started') {
            if (item) announce(`Importing ${sanitizeDisplayName(item.name)} with the companion.`);
            focusAfterRender(
              () => rowControl(id, '[data-cancel-import]'),
              () => rowControl(id, '[data-remove]'),
              mainLandmark,
            );
          }
        });
      },
      onReplaceLink: async (id, descriptor) => {
        const replaced = await importManager.replaceUrl(id, descriptor);
        if (replaced) {
          focusAfterRender(
            () => rowControl(id, '[data-cancel-import]'),
            () => rowControl(id, '[data-remove]'),
            mainLandmark,
          );
        }
        return replaced;
      },
      onCancelImports: () => {
        const count = importManager.cancelAll();
        announce(count === 1 ? '1 import cancelled.' : `${count} imports cancelled.`);
      },
      onRetryImports: () => {
        const count = importManager.retryAll();
        announce(count === 1 ? 'Importing 1 link again.' : `Importing ${count} links again.`);
      },
    };
  }, [resumeItem, connectCompanion]);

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

  // Files added again after a reload go back to their saved transcriptions (once verified)
  // instead of being queued twice.
  const handleFiles = useCallback(
    (files: File[], handles?: ReadonlyMap<File, FileSystemFileHandle>) => {
      const add = (rest: File[], reattached = 0, mismatched = 0) => {
        const { added, duplicates } = addFiles(rest);
        for (const item of added) {
          const handle = item.file ? handles?.get(item.file) : undefined;
          if (item.file && handle) attachFile(item.id, item.file, handle);
        }
        announce(describeAdded(added.length, duplicates.length, reattached, mismatched));
      };
      if (!useAppStore.getState().items.some((item) => item.file === null)) {
        add(files);
        return;
      }
      void reattachFiles(files, handles).then((result) =>
        add(result.unmatched, result.attached.length, result.mismatched.length),
      );
    },
    [addFiles, attachFile],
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
            transcriptionController.removeJob(item.id);
            announce('Saved progress discarded.');
            focusAfterRender(
              () => document.querySelector<HTMLElement>('.recovery button'),
              addFilesButton,
              mainLandmark,
            );
          }}
        />

        <AddMedia
          mode={addMode}
          onModeChange={setAddMode}
          dragging={dragging}
          compact={items.length > 0}
          files={
            <DropZone
              onFiles={handleFiles}
              dragging={dragging}
              compact={items.length > 0}
              {...(settings.rememberFileAccess && settings.persistHistory && supportsFileHandles()
                ? {
                    onChooseFiles: () => {
                      void pickFilesWithHandles().then((picked) => {
                        if (!picked) return;
                        handleFiles(
                          picked.map((entry) => entry.file),
                          new Map(picked.map((entry) => [entry.file, entry.handle])),
                        );
                      });
                    },
                  }
                : {})}
            />
          }
          url={
            <UrlImport
              onImport={(descriptors, autoTranscribe) =>
                importManager.importUrls(descriptors, autoTranscribe)
              }
              allowPrivateNetwork={settings.allowLocalNetworkImports}
              compact={items.length > 0}
              companion={{
                connected: isConnected(companionState),
                support,
                onConnect: connectCompanion,
                panel: (
                  <CompanionPanel
                    {...companionState}
                    support={support}
                    port={settings.companionPort}
                    onConnect={connectCompanion}
                    onConfirm={(code) => void companion.confirm(code)}
                    onCancel={() => companion.cancel()}
                    onDisconnect={() => void companion.disconnect()}
                    onPortChange={(companionPort) => updateSettings({ companionPort })}
                  />
                ),
              }}
            />
          }
        />

        {persistenceError ? (
          <p className="notice notice--warning" role="alert" data-testid="storage-warning">
            <TriangleExclamationPoint size={16} aria-hidden="true" />
            <span>{persistenceError}</span>
          </p>
        ) : null}

        <QueuePanel
          items={items}
          queue={queue}
          selectedItemId={shownItem?.id ?? null}
          companion={
            support !== 'supported'
              ? 'unsupported'
              : isConnected(companionState)
                ? 'connected'
                : 'disconnected'
          }
          actions={queueActions}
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
              data-primary-action
              disabled={!capabilities || startable.length === 0 || queueStatus !== 'idle'}
              onClick={() => {
                transcriptionController.startQueue();
                announce('Transcription started.');
                // This button is disabled once every file has started; continue from the
                // job's controls rather than losing focus.
                focusAfterRender(
                  () => firstButton(document.querySelector('[aria-label^="Controls for"]')),
                  mainLandmark,
                );
              }}
            >
              {startable.length > 1 ? `Transcribe ${startable.length} files` : 'Transcribe'}
            </button>
            {items.length === 0 ? (
              <p className="field-hint">
                Add a video or audio file, or import one from a link, to start.
              </p>
            ) : queueStatus !== 'idle' ? (
              <p className="field-hint">Files you add now are transcribed after the others.</p>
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
                  onPause={() => transcriptionController.pauseQueue()}
                  onResume={() => void resumeItem(shownItem, 'resume')}
                  onCancel={() => {
                    const id = shownItem.id;
                    const cancel = () => {
                      transcriptionController.cancelJob(id);
                      announce('Transcription cancelled.');
                    };
                    // Stopping work in progress is confirmed; a paused file only changes status.
                    if (!ACTIVE_STATUSES.includes(shownItem.job.status)) {
                      cancel();
                      return;
                    }
                    setConfirmation({
                      title: 'Cancel this transcription?',
                      description: `${sanitizeDisplayName(shownItem.name)} stops now and keeps the text transcribed so far; the next file in the queue starts. You can continue this file later.`,
                      confirmLabel: 'Cancel transcription',
                      cancelLabel: 'Keep transcribing',
                      onConfirm: cancel,
                    });
                  }}
                  onRetry={() => void resumeItem(shownItem, 'retry')}
                  onRetryFailed={() => void resumeItem(shownItem, 'retry')}
                  onStartOver={() => {
                    const id = shownItem.id;
                    const startOver = () => {
                      transcriptionController.resetJob(id);
                      announce(
                        useAppStore.getState().queue.status === 'idle'
                          ? 'Transcript cleared. Select Transcribe to start again.'
                          : 'Transcript cleared. The file is transcribed again when its turn comes.',
                      );
                      focusAfterRender(primaryAction, mainLandmark);
                    };
                    if (shownItem.job.segments.length === 0) {
                      startOver();
                      return;
                    }
                    const edited = Object.keys(shownItem.job.edits).length > 0;
                    setConfirmation({
                      title: 'Start over?',
                      description: `This deletes the transcript of ${sanitizeDisplayName(shownItem.name)}${edited ? ', including your edits,' : ''} so the file can be transcribed again. Download it first if you want to keep it.`,
                      confirmLabel: 'Delete transcript',
                      cancelLabel: 'Keep transcript',
                      onConfirm: startOver,
                    });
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
            {shownItem.job.status !== 'waiting' ? (
              <ExportPanel
                key={`export-${shownItem.id}`}
                item={shownItem}
                completedItems={completedItems}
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
          locked={busy}
          onDownload={loadModel}
          refreshKey={engine.status}
        />
        <ImportSettings
          concurrency={settings.importConcurrency}
          allowLocalNetwork={settings.allowLocalNetworkImports}
          onChange={updateSettings}
        />
        <HistorySettings
          persistHistory={settings.persistHistory}
          rememberFileAccess={settings.rememberFileAccess}
          persistenceError={persistenceError}
          onChange={updateSettings}
          openHere={new Set(items.map((item) => item.id))}
          refreshKey={`${settingsOpen}:${items.map((item) => item.job.status).join()}`}
          onOpen={async (record) => {
            // A job open in another tab stays there: two tabs writing it would corrupt it.
            if (!(await claimJob(record.id))) {
              announce('This transcription is open in another tab.', 'assertive');
              return;
            }
            const segments = await persistence.segments(record.id);
            const edits = await persistence.edits(record.id);
            restoreItems([recordToItem(record, segments, false, edits)]);
            selectItem(record.id);
            setSettingsOpen(false);
          }}
        />
      </SettingsDialog>
      <ConfirmDialog confirmation={confirmation} onClose={() => setConfirmation(null)} />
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
