# Contributing

Thank you for helping improve Transcriber. This guide covers setting up the project, the checks
every change goes through, and the principles the project holds to.

## Principles

- **Private by design.** Nothing a user selects may leave their device. Do not add analytics,
  telemetry, error reporting services, external fonts, or CDN scripts, nor any network request other
  than model downloads, the imports a user asks for, and those to the user's own companion.
- **No way around restrictions.** Imports use no cookies or accounts and do not work around copy
  protection, payments, regional limits, or a website's terms. The companion supports sources by
  name: each one is checked for its terms and tested before it is added.
- **Honest output.** Never present an incomplete transcript as complete, never invent progress or
  estimates, and never drop audio silently. If something is missing, say what and where.
- **Accessible.** Everything works from the keyboard and with screen readers, in light and dark
  themes, on phones, and with reduced motion or high contrast.

## Setup

Requires Node.js 24 (see `.nvmrc`).

```sh
npm ci
npm run dev
```

Open <http://localhost:5173/transcriber/>. A GPU with WebGPU support makes transcription much
faster, but the CPU path works everywhere.

Working on the [companion](companion/README.md#development) takes Python 3.11 or newer and FFmpeg as
well. To use it with the development server, start it with
`./start.sh --origin http://localhost:5173`.

## Checks

Run these before opening a pull request; CI runs the same commands.

| Command                   | What it does                                                 |
| ------------------------- | ------------------------------------------------------------ |
| `npm run format:check`    | Prettier formatting (`npm run format` fixes it)              |
| `npm run lint`            | ESLint                                                       |
| `npm run typecheck`       | TypeScript in strict mode                                    |
| `npm test`                | Unit and integration tests (Vitest)                          |
| `npm run build`           | Production build into `dist/`                                |
| `npm run test:real-model` | Real Whisper inference in Node (downloads Whisper Tiny once) |
| `npm run test:e2e`        | Playwright tests against the production build with the model |
| `npm run bench:long`      | Multi-hour recording benchmark (see `docs/benchmarks.md`)    |

If you change the companion, also run its checks
([how to set them up](companion/README.md#development)) in the `companion` folder:

| Command                 | What it does                                                          |
| ----------------------- | --------------------------------------------------------------------- |
| `ruff check .`          | Linting, including common security mistakes                           |
| `ruff format --check .` | Formatting (`ruff format .` fixes it)                                 |
| `mypy`                  | Types in strict mode                                                  |
| `pytest`                | Unit and integration tests with real processes and a local web server |
| `pytest -m live`        | The supported websites, over the internet; not part of CI             |

The first end-to-end run needs Playwright's browser (`npm run test:e2e:install`) and downloads
the Whisper Tiny files (about 40 MB) into `.cache/e2e-models`. The URL import tests use a local
media server (`tests/e2e/support/media-server.mjs`, on port 4321 or `MEDIA_SERVER_PORT`), which
Playwright starts; it serves the committed fixtures and can misbehave on request (slow, broken
off, without CORS, expired, redirected). Set `E2E_BROWSERS=all` to also
run the tests in Firefox and WebKit (after `npx playwright install firefox webkit`).

The end-to-end tests with the real companion also run on request, because they need Python and FFmpeg:

```sh
./companion/start.sh check   # installs the companion once (Windows: companion\start.cmd check)
E2E_COMPANION=1 npx playwright test --project=companion
```

They show the production build at its real address, `https://quangshuynh.github.io/transcriber/`, start
a companion on port 28790 (or `E2E_COMPANION_PORT`), and retrieve, transcribe, and export a recording
from the local media server. `COMPANION_PYTHON` names another Python with the companion installed. With
`E2E_BROWSERS=all`, `--project=companion-firefox` runs them in Firefox.

More runs are available for what CI cannot do:

- `E2E_LONG_MEDIA="first.mp4;second.mp4;…"` queues long recordings of your choice, transcribes them
  with the real model after a single click, and logs how long each took and how soon the next one
  started (`npx playwright test queue-long`). `node scripts/make-long-fixture.mjs` and
  `node bench/make-speech-recording.mjs` generate long test recordings.
- `E2E_IMPORT_SECONDS=14400` makes the URL import memory test import a longer generated recording
  (up to six hours) instead of one hour.
- `E2E_GPU=1` runs the queue tests on the GPU in the installed Chrome with WebGPU, downloading the
  GPU variant of Whisper Tiny (about 62 MB) once.

## Project layout

```text
companion/      The optional companion: a Python package with its own tests and guide
src/
  components/   React components
  engine/       Whisper decoding with Transformers.js and ONNX Runtime Web
  lib/          Framework-free logic: media, audio, jobs, transcript, export, storage, ...
  services/     Glue between the interface, workers, and storage
  state/        Zustand store and job state
  workers/      Media and inference workers
  styles/       Design tokens and styles
tests/
  integration/  Real decoding and the job pipeline (Node)
  smoke/        Real-model engine test (Node)
  e2e/          Playwright tests (production build)
  browser/      Browser-only module tests (dev server)
  fixtures/     Small media files derived from a public-domain clip
bench/          Long-recording benchmarks
docs/           Architecture, companion, and benchmark documentation
```

See [docs/architecture.md](docs/architecture.md) for how the pieces fit together, and
[docs/companion.md](docs/companion.md) for the companion and its protocol.

## Making changes

- Keep logic in `src/lib` free of React and browser globals where possible, and test it there.
- Bugs get a regression test that fails without the fix.
- User-facing text is plain, specific, and in sentence case. Errors say what happened and what to
  do next.
- Colors, spacing, and type come from `src/styles/tokens.css`; the cobalt accent is reserved for
  the main action and focus.
- After changing dependencies, regenerate the notices with
  `node scripts/third-party-licenses.mjs --write`.
- The protocol between the website and the companion is written down three times: in
  `src/lib/companion/protocol.ts`, in `companion/src/transcriber_companion/protocol.py`, and as
  examples in `companion/tests/contract.json`, which both sides are tested against. Change them
  together, and read [when it needs a new version](docs/companion.md#versions-and-updates).
- To change a model, update its pinned revision in `src/lib/models/registry.ts` and refresh the
  file sizes with `node scripts/model-manifest.mjs`.
- Test media is generated by `node scripts/make-fixtures.mjs` (requires ffmpeg).

## Commits and pull requests

Commits follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`,
`test:`, `docs:`, `ci:`, `perf:`, `build:`, `refactor:`). Keep each commit focused and the history
readable. Pull requests describe what changed, why, and how it was tested.
