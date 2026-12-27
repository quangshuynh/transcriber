# Agent task guide

Use the architecture section for the affected behavior, then read the nearest implementation and its test. The route IDs also appear in the optional `contextpilot.json`.

| Route                   | Start here                                                                                                                                         | Focused verification                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `inference`             | [Recognizing speech](architecture.md#recognizing-speech)                                                                                           | Whisper segment and inference worker tests                                             |
| `models`                | [Model and engine decisions](architecture.md#recognizing-speech)                                                                                   | Model registry, cache and engine manager tests                                         |
| `workers`               | [Worker boundaries](architecture.md#overview)                                                                                                      | Worker RPC, cancellation and queue-worker tests                                        |
| `queue`                 | [The queue](architecture.md#the-queue) and [recovery](architecture.md#persistence-and-recovery)                                                    | State-machine, recovery and job-lock tests                                             |
| `imports`               | [Reading media](architecture.md#reading-media), [link imports](architecture.md#importing-from-links) and [security](../SECURITY.md#security-model) | Import and media-validation fixtures                                                   |
| `transcript-editing`    | [Transcript and edits](architecture.md#transcript-edits-and-exports)                                                                               | Editor and transcript tests                                                            |
| `exports`               | [Export formats and behavior](architecture.md#transcript-edits-and-exports)                                                                        | Export and editor tests                                                                |
| `companion`             | [Companion design](companion.md) and [development](../companion/README.md#development)                                                             | Companion tests with local fixtures, plus the browser flow with the companion disabled |
| `browser-compatibility` | [Browser checks](../CONTRIBUTING.md#checks)                                                                                                        | Run the affected Playwright flow on the documented browser matrix                      |

See the [roadmap](roadmap.md) for milestone work. Keep model caches, generated builds and benchmark output outside commits.

## Progress and handoff

Aim for 75–150 words for routine reports and 150–300 words for complex reports. Keep subagent returns short. Expand when acceptance criteria, risk or the request calls for more detail.

Aim for a 300–600 token handoff. Record the goal, branch, worktree, changed files, constraints, commands and results, unfinished work and next check. Keep private inputs and logs local. When resuming, check the branch and diff and rerun checks whose inputs changed.
