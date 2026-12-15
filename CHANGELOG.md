# Changelog

## 0.6.2 - 2026-12-15

- Default new Suno production plans to v6.1. Choose standard v6 or
  v6.1-wild for a different take on the same listening evidence. A new
  plan requires confirmation, uses text only when based on a saved review
  and preserves the old plans, including v6-mini.
- Keep bracketed section cues and optional MIDI guidance separate from
  lyrics and Styles in v6.1 plans. Include the selected model in the CLI,
  budget preview, confirmation, history, copy actions and Markdown export.
- Animate individual guitar and bass strings on the playback clock, with
  reduced motion support. Local MIDI pitch wheel events and bend range
  changes drive the fretboard and audio synthesis together.
- Check per-string motion and model switching in the browser and measure
  active tracks and playback drift from a single audio clock sample.

## 0.6.1 - 2026-12-15

- Update the CA bundle and affected test and optional transcription
  dependencies. Verify that the old emSign ECC Root CA - G3 is absent.
- Refresh the API server, CLI, test client, formatter, and pinned uv build
  tools. Group routine Python patch updates weekly, keeping security fixes
  separate.
- Add optional synchronized guitar and bass tablature with a fretboard,
  upcoming notes and step controls. Suggestions use standard tuning and
  preserve sustained notes. Turning the view on or off keeps the audio
  and selected loop running.

## 0.6.0 - 2026-12-14

- Follow the current score line in a collapsible timeline. Part names
  switch the mix, and the timeline retains the context of the other parts.
  It uses existing notes and adds level envelopes from decoded audio
  when available, without requesting more audio.
- Drag in either direction to loop a passage, fine-tune its boundaries
  with the keyboard, and keep the selection when switching between the
  recording, solo instruments, vocals and combinations.
- Add the original interval to its review queue directly from the score.
  Each review keeps a separate in-memory queue while the listening room
  stays open. Adding a selection does not submit a model request.
- Check loop boundaries and track continuity in offline playback tests
  on desktop and narrow screens. Keep the timeline out of blind reviews.

## 0.5.3 - 2026-12-13

- Adapt the start of multitrack playback to actual transfer speed and the
  size of upcoming passages. A slow link can take longer to start, with
  fewer interruptions once playback begins. All audio stays lossless.
- Give voices priority over background loading of the original recording
  when opening a saved score directly. Reuse the first audio block even
  when playback is requested while the player script is still loading.
- Let one temporary separation wait for the current saved score to finish
  rendering during startup. This keeps a single separation worker active.
- Keep recent saved scores available during a run of temporary separations
  without increasing the 48 MiB audio cache.
- Test slow connections, changes of selection during buffering, cancellation
  and loops across a partial final block. The browser benchmark now accepts
  a download rate on localhost and measures time spent stalled.

## 0.5.2 - 2026-12-13

- Opening an instrument score with remote prebuffering enabled now prepares
  every voice in the current excerpt. The player can start as the first
  samples arrive and shows when all tracks are ready.
- Switch solos, mix instruments and vocals, seek and loop from memory once
  ready. Changes follow the same playback clock with a short crossfade.
- Added a single lossless stream for saved and temporary parts. Interrupted
  streams can be retried, and the player retains on-demand WAV/FLAC playback.
- Added browser checks for offline switching, real output samples and
  synchronization, plus tests for stream boundaries and cancellation.

## 0.5.1 - 2026-12-13

- Reduced the wait before playback over a private network. The player prepares
  the current cue and nearby recordings, and skips speculative audio requests
  in background tabs, in data saver mode and on reported 2G connections.
- Added lossless FLAC playback for calibrated blind samples and synchronized
  two-second instrument blocks, with a WAV fallback. Original downloads are
  unchanged. Voices share one playback clock when the network stalls.
- Added optional startup warming for recent saved scores and documented the
  [remote playback settings](docs/deployment.md#remote-playback).
- Added repeatable checks for click-to-play latency, bytes transferred,
  prebuffer limits and synchronization when changing the active instruments.

## 0.5.0 - 2026-12-13

- Added a score and waveform player to the project overview with relative
  position switching, paired passage playback and links to saved parts.
  The listening room now has a chapter index and loads detailed notes on demand.
- Shared a bounded analysis pass across audio measurements, waveforms and
  feature extraction. Repeated runs reuse stable measurements while writing
  new reports. Identical blind WAV files share storage on the server.
- Reduced first-load traffic with compact page data, versioned interface
  assets and waveform summaries. Task polling pauses in hidden tabs.
- Added [repeatable local benchmarks](docs/performance.md) and regression
  checks for analysis, blind playback, page loading and long scores.
- Added opt-in GPT-6.3 Astra audio reviews to the project workspace, CLI and
  HTTP API. Independent listening precedes the creative brief and the final
  comparison. Multiple candidates, reference passages and abstention are supported.
- Added timestamped playback, excerpt questions, reversed-order listening,
  revision prompts and standalone Markdown production notes.
- Added standard Suno v6 Advanced plans for individual versions, section edits,
  single-variable experiments and a text-only follow-up for existing reviews.
  Existing v6-mini plans keep their original model label.
- Added a local two-register pitch display with synchronized keys, looping,
  note seeking and selection of the visible passage for follow-up.
- Added aligned instrument staves for browser-local MIDI and WAV stems, plus
  separately confirmed mix-based estimates with single or multi-track MIDI export.
- Added solo, backing-only and multi-part playback with independent levels.
  Imported WAV stems and synthesized MIDI share a browser audio clock.
  Saved scores can guide local audio separation for short mixed excerpts.
  An optional, checksum-verified Demucs engine separates six source groups
  in a local process. Adding a voice preserves the timing of the playing tracks.
  The overview can also create a temporary score for the current passage
  without a cloud review. Playback skips quiet lead-ins when soloing a part.
- Made saved parts and on-demand separation accessible during named review,
  comparison, reference listening and follow-up playback. The full-song player
  separates from the current position. Blind trials keep identities hidden.
- Added a Compose overlay for CPU-only ONNX separation with a read-only model
  mount. The model and recordings stay outside the release and container image.
- Listed voices and instruments above both scores, including explicit MIDI
  instrument names and General MIDI sounds in the selected passage.
- Updated blind listening with a round summary, Chinese calibration guidance,
  consecutive playback and a pale green interface. New rounds shuffle once,
  preserving existing trial order and drafts.
- Updated the navigation and primary controls to pale green on warm white.
  The home overture plays through native WAV audio and supports range requests.
- Added per-job consent, budget reservations, optional cumulative limits,
  interruption recovery and reuse of validated steps.
- Scoped newly generated intake IDs to the project so a revision can keep a
  copy of the original without changing existing manifests or listening history.
- Kept audio judgments separate from release policy and the text-only narrator.

## 0.4.0 - 2026-11-08

- Added explicit passwordless Tailscale Serve mode with an exact HTTPS origin,
  Host validation, and cross-site write protection.
- Added standalone `compose.tailnet.yaml`, publishing only to host loopback and
  retaining the existing project name and data volume. It does not mount a Web
  password. Existing authenticated Compose deployments remain supported.
- Kept Basic Auth as the default requirement for remote binding; passwordless
  mode requires explicit configuration and cannot be mixed with Basic Auth.

## 0.3.0 - 2026-07-31

- Added first-class Web intake for Suno public links, local audio uploads, saved
  Suno snapshots, and trusted manifests.
- Added persistent background jobs with progress, cancellation, retry, restart
  recovery, and bounded cleanup.
- Added byte-exact upload staging, actual audio validation, clip/file/duration
  quotas, same-origin write protection, and request-body limits.
- Made initial report materialization atomic and retryable without re-uploading
  audio or duplicating immutable project records.
- Added collision-resistant internal project keys, orphan-staging recovery, and
  an explicit two-step path for abandoning an imported but unanalyzed project.
- Added a Claude Design-guided responsive intake workspace for desktop and
  mobile while preserving the no-generation and no-fabricated-evidence rules.

## 0.2.1 - 2026-07-31

- Added a loopback-only Docker Compose overlay for Tailscale Serve.
- Added isolated Caddy smoke testing without public port exposure.
- Added Linux state preparation and credential-safe deployment verification.
- Expanded ignore rules for local audio, databases, environment files, and
  private key material.

## 0.2.0 - 2026-07-31

Initial public release.

- Evidence-first Suno candidate intake, analysis, lineage, and reporting.
- Restart-safe blind A/B sessions and named human review.
- Premium Minimalism project, waveform, review, and reference-planning UI.
- Capability-aware Suno Pro non-Studio Replace Section planning.
- Optional evidence-only OpenAI-compatible narration.
- Loopback-safe local mode and authenticated Docker Compose server deployment.
- Locked `uv` dependencies, FFmpeg-enabled image, CI, and security guidance.
