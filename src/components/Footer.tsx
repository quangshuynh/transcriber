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
            {/* Served with the site, so it always matches the deployed code. */}
            <a href={`${import.meta.env.BASE_URL}third-party-notices.txt`}>Third-party notices</a>
          </li>
        </ul>
      </div>
    </footer>
  );
}
