import { REPOSITORY_URL } from './Header';

interface FooterProps {
  onShowPrivacy: () => void;
}

export function Footer({ onShowPrivacy }: FooterProps) {
  return (
    <footer className="site-footer">
      <div className="site-footer__inner">
        <p>
          Transcriber is free and open source under the MIT license. Speech recognition uses
          OpenAI&apos;s Whisper models through Transformers.js and ONNX Runtime.
        </p>
        <ul className="site-footer__links" role="list">
          <li>
            <button type="button" className="link-button" onClick={onShowPrivacy}>
              Privacy
            </button>
          </li>
          <li>
            <a href={REPOSITORY_URL} target="_blank" rel="noreferrer noopener">
              Source code
            </a>
          </li>
          <li>
            <a
              href={`${REPOSITORY_URL}/blob/main/THIRD_PARTY_NOTICES.md`}
              target="_blank"
              rel="noreferrer noopener"
            >
              Third-party notices
            </a>
          </li>
        </ul>
      </div>
    </footer>
  );
}
