import { useCallback, useEffect, useState } from 'react';
import { Announcer } from './components/Announcer';
import { Dialog } from './components/Dialog';
import { DropZone } from './components/DropZone';
import { Footer } from './components/Footer';
import { Header } from './components/Header';
import { ModelManager } from './components/ModelManager';
import { ModelStatus } from './components/ModelStatus';
import { PrivacyDetails, PrivacyNote } from './components/PrivacyNote';
import { ProcessingSettings } from './components/ProcessingSettings';
import { QueueList } from './components/QueueList';
import { SettingsDialog } from './components/SettingsDialog';
import { TranscriptionOptions } from './components/TranscriptionOptions';
import { useModelCacheStatus } from './hooks/useModelCache';
import { useProbeQueue } from './hooks/useProbeQueue';
import { useTheme } from './hooks/useTheme';
import { useWindowFileDrop } from './hooks/useWindowFileDrop';
import { announce } from './lib/announcer';
import { detectCapabilities } from './lib/gpu/capabilities';
import { classifyInferenceError } from './lib/gpu/errors';
import type { ModelId } from './lib/models/registry';
import { effectiveDevice, effectiveModelId, getEngineManager } from './services/engine';
import { useAppStore } from './state/store';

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
  const clearQueue = useAppStore((state) => state.clearQueue);
  const selectTrack = useAppStore((state) => state.selectTrack);
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const capabilities = useAppStore((state) => state.capabilities);
  const setCapabilities = useAppStore((state) => state.setCapabilities);
  const engine = useAppStore((state) => state.engine);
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

        <DropZone onFiles={handleFiles} dragging={dragging} compact={items.length > 0} />

        <QueueList
          items={items}
          onRemove={(id) => {
            removeItem(id);
            announce('File removed from the queue.');
          }}
          onClear={() => {
            clearQueue();
            announce('Queue cleared.');
          }}
          onSelectTrack={selectTrack}
        />

        <TranscriptionOptions
          settings={settings}
          capabilities={capabilities}
          cacheStatus={cacheStatus}
          disabled={false}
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
        </TranscriptionOptions>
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
      </SettingsDialog>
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
