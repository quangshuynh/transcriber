import { ShieldCheck } from 'lucide-react';

interface PrivacyNoteProps {
  onShowDetails: () => void;
}

/** Small, persistent reminder of where processing happens, with a link to the full explanation. */
export function PrivacyNote({ onShowDetails }: PrivacyNoteProps) {
  return (
    <p className="privacy-note">
      <ShieldCheck size={16} aria-hidden="true" />
      <span>Runs entirely on this device. Nothing is uploaded.</span>
      <button type="button" className="link-button" onClick={onShowDetails}>
        How it works
      </button>
    </p>
  );
}

export function PrivacyDetails() {
  return (
    <div className="prose">
      <p>
        Transcriber reads your video or audio file inside this browser tab, extracts the sound, and
        runs a Whisper speech recognition model on your own CPU or GPU. Nothing you select is
        uploaded.
      </p>
      <h3>What leaves your device</h3>
      <ul>
        <li>
          The speech recognition model is downloaded once from Hugging Face (huggingface.co) the
          first time you use it, then kept in your browser cache.
        </li>
        <li>
          When you import from a link, your browser downloads the file directly from that website,
          which sees the request and your IP address like any other download. No cookies or saved
          sign-ins are sent with it, and it does not pass through any other server.
        </li>
        <li>
          No media, audio, file names, or transcript text is sent anywhere. There is no server, no
          account, no analytics, and no tracking cookies.
        </li>
      </ul>
      <h3>What is stored on this device</h3>
      <ul>
        <li>Downloaded models, in the browser cache, until you remove them in Settings.</li>
        <li>
          If transcript history is on, finished and in-progress transcripts in this browser&apos;s
          storage, so you can recover work after a crash. You can turn history off or delete it at
          any time.
        </li>
        <li>
          Media imported from a link, in this site&apos;s private browser storage while it is in the
          queue. It is deleted when you remove it or cancel its import, and once its transcript is
          finished it is deleted the next time the page opens. With history on, the links themselves
          are kept so an interrupted import can continue, except links with access tokens or
          signatures, which are never stored.
        </li>
        <li>Your settings, such as theme and preferred model.</li>
      </ul>
      <p>
        Browsers can clear site storage when a device runs low on space. Download transcripts you
        want to keep.
      </p>
    </div>
  );
}
