import { useState } from 'react';
import { Announcer } from './components/Announcer';
import { Dialog } from './components/Dialog';
import { Footer } from './components/Footer';
import { Header } from './components/Header';
import { PrivacyDetails, PrivacyNote } from './components/PrivacyNote';
import { SettingsDialog } from './components/SettingsDialog';
import { useTheme } from './hooks/useTheme';

export function App() {
  const { preference, setPreference } = useTheme();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);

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
        </section>
        <PrivacyNote onShowDetails={() => setPrivacyOpen(true)} />
      </main>
      <Footer onShowPrivacy={() => setPrivacyOpen(true)} />

      <SettingsDialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        themePreference={preference}
        onThemeChange={setPreference}
      />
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
