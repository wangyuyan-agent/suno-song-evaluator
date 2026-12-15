# Suno Song Evaluator

[![CI](https://github.com/wangyuyan-agent/suno-song-evaluator/actions/workflows/ci.yml/badge.svg)](https://github.com/wangyuyan-agent/suno-song-evaluator/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A local workspace for choosing among Suno song candidates. The optional
[GPT-6.3 Astra listening room](docs/astra.md) can hear each recording before
seeing the brief, listen again against the lyrics and a reference, and explain
a choice with replayable excerpts. It can reject the entire batch, abstain or
suggest a focused revision. You can replay a phrase from the notes on a
synchronized staff and copy a version-specific composition plan into Suno.
No prior human review is required.

Local measurements, model opinions, human blind listening and release decisions
have separate records. There is no aggregate score. The tool does not infer
hidden Suno settings, generate music, publish songs or modify the originals.

## Current scope

- native audio reviews through the OpenAI Responses API, with an explicit
  scope preview, budget checks, cancellation and reuse of verified steps;
- matched reference passages, excerpt questions, reversed-order comparisons,
  a revision workflow and separate Markdown listening notes;
- immutable, versioned Briefs and raw platform payloads;
- Source → GenerationEvent → Take → ReleaseArtifact data model;
- typed Artifact DAG with deterministic Crop verification;
- WAV/MP3/M4A/FLAC probing and content hashes;
- technical diagnostics, explicit active-audio ending checks, and
  loudness-matching inputs;
- structure boundaries, repeat groups, and timestamped pairwise hotspots;
- independent pitch/harmony, rhythm/onset, and energy/structure features;
- reference preflight and preservation directives;
- restart-safe blind A/B sessions with A-vs-A, loudness, and position-order
  probes;
- a functional local review page that records warmth/fullness, catchiness,
  vocal identity, arrangement/harmony development, lyric delivery, ending
  completeness, timestamps, and listener notes;
- a production local workspace with project overview, real decoded waveforms,
  blind A/B listening, named review, evidence export, and reference-to-plan
  screens;
- a Web intake workspace for public Suno links, direct audio uploads, saved
  snapshots, and trusted manifests, with restart-safe job progress, cancellation,
  retry, and cleanup;
- optional local MLX-Whisper transcription or existing Whisper JSON ingestion;
- separate Compliance, Craft, Release Readiness, and Distinctiveness views;
- T1/T2/T3 and common-mode failure handling;
- user-declared, lexical release recommendation with explicit abstention;
- CLI, FastAPI, SQLite, deterministic reports, and optional
  OpenAI-compatible LLM narration;
- an authenticated Docker Compose server deployment with exact Host validation,
  Caddy automatic HTTPS, secret files, and an unexposed application port;
- a Tailscale-only Compose overlay that binds the app to host loopback and uses
  Tailscale Serve for tailnet-scoped HTTPS without starting Caddy;
- a capability-aware Suno Pro, non-Studio structural-gesture plan that keeps
  the selected target as the edit parent and never silently reattaches the
  reference as a Sample.

The accepted Claude Design prototype is preserved as design evidence, while
the production UI is now wired to the FastAPI runtime and local SQLite data.
See [`docs/visual-design-v0.3.md`](docs/visual-design-v0.3.md) for the design
contract, fidelity ledger, and implementation boundary.

## Development

Use `uv` 0.13.15 to match the CI and container builds. The project locks
Python dependencies in `uv.lock`. `ffmpeg` and `ffprobe` are
also required when SoundFile cannot decode or inspect a compressed input such
as M4A. On macOS, install them with `brew install ffmpeg`.

```bash
uv sync --locked --extra dev
uv run ruff format --check src tests benchmarks
uv run ruff check src tests benchmarks
uv run pytest
node --test tests/*.test.cjs
uv run song-eval --help
```

See the [local performance report](docs/performance.md) for measured first
and repeat requests, browser traffic, media storage, and regression checks.
The [verification matrix](docs/requirements-matrix.md#v06-playback-and-production-plans)
maps each playback and production feature to its tests and manual checks.
Analysis benchmarks use a temporary database copy. Playback benchmarks
measure the selected local or remote project in an isolated browser context.

Local analysis and manual review work without an API key. The optional
text-only narrator reads a structured evidence packet. Native audio listening
uses a separate, dedicated key and the fixed OpenAI Responses endpoint.

## Web workflow: upload or paste a Suno link

```bash
uv run song-eval serve --db runtime/song-eval.sqlite
```

Open <http://127.0.0.1:8765/>. The first screen supports three explicit paths:

1. paste a public `suno.com` song or playlist link, preview the captured clips,
   select the versions to compare, then create the task;
2. upload one or more WAV, MP3, M4A, FLAC, OGG, or AAC files already on your
   device;
3. paste a saved `fetch-suno` JSON array or a complete trusted manifest.

The browser shows queued/running/completed/failed state and supports cancel,
retry, and bounded cleanup. It never signs in to Suno, uploads to Suno, generates
music, publishes, or spends Suno credits. Intake keeps the original recording
byte-for-byte on your private service. A separate, confirmed Astra request
sends selected listening copies and the previewed material to OpenAI and can
incur API charges.

## GPT-6.3 Astra listening room

Use a private, single-line key file outside the checkout. On macOS or Linux,
start the service with the path and an optional cumulative reservation cap.

```bash
export SONG_EVAL_ASTRA_API_KEY_FILE="$HOME/.config/suno-song-evaluator/astra_api_key"
export SONG_EVAL_ASTRA_LIMIT_USD=10
uv run song-eval serve --db runtime/song-eval.sqlite
```

Open a project after local analysis, choose **Astra 听评**, select candidates
and optionally a reference, then review the material and budget before sending.
**Suno 作曲方案** defaults to standard **v6.1**. Choose **v6.0** (Suno v6)
to refine a previous take or **v6.1-wild** to explore one change. The target
affects only production advice. New v6.1 plans can include a separate bracketed
production cue and optional MIDI guidance. Switch between saved plans for the
same review for free, including read-only v6-mini history. A missing plan
requires a separately confirmed text-only request. It uses the existing
listening notes and leaves the recording and ranking untouched.

In **项目总览**, choose a take to follow its score. Turn on **切换时跟随进度**
to move between versions by relative position. In **听听差异**, the two time
ranges come from the measured differences and may cover different lyrics.
Select a saved passage in **乐器分谱** to open it in the listening room.

The standalone Tailnet service can [buffer audio ahead of playback](docs/deployment.md#remote-playback).
Opening an instrument score prepares all voices in that excerpt, including
vocals. Select an instrument while the score loads. On a slow connection, the
player waits for enough lossless audio to keep all voices together. Once
**已就绪** appears, switch, mix, seek and loop without further requests for
those tracks. The original recording streams separately. Preparing a saved
score may run separation on the server. This never starts a paid review.

**总谱** follows the recording using approximate pitches calculated locally.
In **乐器分谱**, load matching MIDI or independent WAV stems in your browser
to view separate staves. Neither action calls a model or affects the verdict.
For a mix, you can separately preview and confirm a 0.5–30 second excerpt
for Astra to assign measured notes to likely voices and instruments. These
estimates can be exported as MIDI, including a selection of several parts.

Choose an instrument or singer to hear that part and follow its staff.
Use **组合** to mix several parts, **声部音量** to adjust their levels,
**只听伴奏** to select the listed instruments, or **原曲** to return to the recording.
Independent WAV stems play directly in the browser. MIDI uses synthesized sounds.
For a mix, the local service uses the saved score to estimate short parts.
The [optional offline Demucs engine](docs/astra.md#本机分离引擎) can separate
vocals, guitar, bass, drums, piano and other sounds first. Overlapping parts
can bleed into each other. Replaying a saved score makes no external requests.
With the engine enabled, use **总览 → 乐器分谱 → 本机分离** to hear a
new excerpt without an Astra review. Long recordings open at the cursor
in 20-second sections. The listening room's full-song player uses the same
cursor. Named review, references and comparison excerpts also offer parts
without revealing recording identities in blind trials. Closing the local
score stops playback. For a server, see [ONNX in Compose](docs/deployment.md#optional-onnx-separation).
An uncertain string part stays labeled by playing technique until the
instrument can be identified.

Open **声部时间轴** in a part score to see the whole excerpt while following
one staff at a time. Each row shows the part's notes. Once all tracks are
buffered, a faint envelope shows their recorded levels before fader changes.
Gaps in the notes can still contain sound. The green marker follows the
current line of the score.

Click a name to change the mix. Click the timeline to play from a point,
or drag across it to loop a shorter passage. Drag either handle to adjust it.
With the keyboard, choose **循环 3 秒** and focus a handle. Arrow keys move
it by 0.1 seconds, or by one second with Shift. **取消选段** resumes the
normal playback range. In the listening room, **原曲选段加入复听** keeps
the time range of the original recording in that review's queue. It stays
in memory until you leave the room or reload. This action sends no audio
and does not start a model request.

For a part explicitly labeled guitar or bass, choose **吉他跟奏** or
**贝斯跟奏**. The numbered staff follows the same playhead. Click a fret
number to hear it, or use **上一音** and **下一音** to step between attacks
within the active loop. Solid markers indicate the current notes and rings
preview the next ones. The strings move at the mapped note onsets. For local
MIDI, channel pitch bends also drive the fretboard and synthesized audio.
Motion follows playback, pauses with the player and respects reduced motion.
Selecting a different view keeps the current mix.

These are suggested positions derived from sounding pitches, assuming a
standard six-string guitar or four-string bass with no capo. They do not
identify the performer's fingering or techniques. Unmapped notes stay on
the staff. A generic plucked part does not automatically get a guitar label.

For a local CLI preview, run `song-eval astra PROJECT --db runtime/song-eval.sqlite`.
Append `--suno-plan` to preview production and optionally
`--suno-model v6.1-wild` to change the target (`v6.1`, `v6` or `v6.1-wild`).
See the [Chinese workflow guide](docs/astra.md) for consent, prompt scope,
limits, follow-ups, cost tracking and how to compare an edit with the original.

## CLI workflow: no hand-written manifest

```bash
# This downloads the captured public audio byte-for-byte, builds the project,
# and writes the initial JSON and Markdown analysis.
uv run song-eval intake seventeen \
  --title "《十七》候选评估" \
  --suno-url "https://suno.com/playlist/..." \
  --db seventeen.sqlite

# Offline/reproducible intake can use fetch-suno JSON and an existing media dir.
uv run song-eval intake seventeen-replay \
  --snapshot playlist-snapshot.json \
  --media-dir /path/to/cached/public-audio \
  --db seventeen-replay.sqlite

# Start the local workspace. The root page can create another project; completed
# projects expose blind review, named review, evidence export, and planning.
uv run song-eval serve --db seventeen.sqlite

# If an imported manifest points to audio outside the default song-eval-media
# cache, explicitly trust only that audio library root (repeat as needed).
uv run song-eval serve --db seventeen.sqlite \
  --library-root /path/to/audio-library

# Open:
# http://127.0.0.1:8765/
```

`serve` is local-only by default and accepts only `127.0.0.1`, `localhost`, or
`::1`. Remote binding is rejected unless the operator explicitly enables it,
declares exact allowed Host values, and supplies a password-file-backed
administrator account. Artifact and reference paths must resolve inside the
review-media cache, the default `song-eval-media` library, or an explicit
`--library-root`; symlink escapes are rejected. Evidence export redacts
filesystem paths while preserving hashes, provenance, and measured metadata.

In **盲听**, A and B identify clips within the current comparison. The app
matches loudness for the candidate clips and swaps sides for a second listen.
Choose **平手** when the music is the same, only the volume differs, or you
have no preference. Choose **无法判断** when the excerpts do not line up well
enough to compare. When calibration is enabled, both same-recording checks
must be ties before the round contributes to review. New rounds are shuffled
once. Refreshing the same tab preserves the order and its draft responses.

`blind-session RUN_ID` remains available for a CLI-first workflow. It exports a
complete offline package to `--output-dir` while persisting the database-backed
copy under the default trusted review-media root. Both UI- and CLI-created
blind-review URLs therefore survive a service restart without widening the
trusted library roots. If `serve` uses a custom `--media-dir`, pass that same
value to `blind-session`:

```bash
uv run song-eval blind-session RUN_ID \
  --db project.sqlite \
  --output-dir blind-export \
  --media-dir /path/to/review-media

uv run song-eval serve \
  --db project.sqlite \
  --media-dir /path/to/review-media
```

`intake` also accepts repeated `--audio` options for local candidates. Audio is
copied byte-for-byte into a stable cache and never normalized or post-processed.
For a Crop whose full parent is absent from the playlist, repeat
`--parent CHILD_CLIP_ID=PARENT_CLIP_ID_OR_PATH_OR_URL`. The relationship remains
unknown unless captured by the platform or explicitly declared.

## Deployment

The repository supports four execution paths:

| Path | Intended use | Network boundary |
| --- | --- | --- |
| native `uv` | local development or a host-managed service | loopback by default |
| direct `docker run` | low-level container integration | loopback-only example |
| Compose + Tailscale Serve | recommended private VPS deployment | tailnet-only HTTPS |
| Compose + Caddy | Internet-facing server with real DNS | public HTTPS on 80/443 |

For a private Linux server already joined to your tailnet, choose one of two
explicit modes. To let Tailscale own access without a separate Web password,
use the standalone `compose.tailnet.yaml` (do not combine it with `compose.yaml`):

```bash
# In .env set SONG_EVAL_TAILSCALE_ORIGIN=https://server.example.ts.net:8444
# Prepare ./audio and the writable data paths as described in docs/deployment.md.
docker compose -f compose.tailnet.yaml config --quiet
docker compose -f compose.tailnet.yaml up --build -d
sudo tailscale serve --bg --https=8444 http://127.0.0.1:8765
```

Limit the Serve port to your trusted devices in the tailnet policy, keep Funnel
disabled, and retain the loopback-only port mapping. The app still validates
the exact Host, Origin, and cross-site writes. Everyone allowed to reach this
service can use its single-administrator features. Upstream and optional LLM
credentials remain independent of Web authentication.

For a second password layer, the existing authenticated deployment remains:

```bash
cp .env.example .env
# Set APP_DOMAIN and SONG_EVAL_USERNAME in .env. The helper prepares the
# default ./audio and ./secrets paths.
sudo ./deploy/prepare-linux.sh
docker compose -f compose.yaml -f compose.tailscale.yaml config --quiet
docker compose -f compose.yaml -f compose.tailscale.yaml up --build -d
sudo tailscale serve --bg --https=8444 http://127.0.0.1:8765
```

The application is published only on `127.0.0.1`; Tailscale Serve provides
tailnet-only HTTPS. Use a different Serve HTTPS port when the server already
uses 443, and never enable Funnel for this topology. The base Compose stack is
the supported Caddy/Internet topology; it keeps the app port internal and
publishes only Caddy.

The Linux preparation script creates a random administrator password when one
does not exist, never prints it, and sets the numeric UID/GID permissions needed
by the non-root container. `deploy/verify-deployment.sh` checks health, the
unauthenticated boundary, and authenticated access without placing the password
in process arguments or environment variables.

The image downloads FFmpeg/ffprobe and libsndfile during build, then reproduces
Python dependencies from `uv.lock`. Authentication is deliberately a single
administrator account—there is no registration, RBAC, password recovery, MFA,
brute-force rate limiting, or multi-tenant isolation in v0.6.2. The `/data`
volume persists SQLite state, intake media, upload retries, generated reports,
and blind-review media.

See [`docs/deployment.md`](docs/deployment.md) for commands for all four paths,
Caddy isolation smoke tests, DNS, secrets, LLM, backup, upgrade, and threat
boundaries. See [`SECURITY.md`](SECURITY.md) before placing the service on a
network.

## Audio analysis stack

- SoundFile/libsndfile decodes supported containers;
- NumPy and SciPy calculate independent pitch/harmony, onset/rhythm, energy,
  structure, and correlation evidence;
- pyloudnorm measures loudness and calculates listening-match gain without
  modifying source files;
- FFmpeg/ffprobe inspect and decode compressed formats when SoundFile cannot.

The container downloads these system and Python dependencies at image-build
time. It does not download an ASR model at startup. Optional MLX Whisper is
Apple-Silicon-only; Linux deployments can ingest existing Whisper-compatible
JSON instead.

## Text-only narration

Deterministic evidence narration is always available without a network or API
key. An optional OpenAI-compatible endpoint can be configured with
`SONG_EVAL_LLM_BASE_URL`, `SONG_EVAL_LLM_MODEL`, and either
`SONG_EVAL_LLM_API_KEY` or the safer `SONG_EVAL_LLM_API_KEY_FILE`.

For Compose, use the secret-file overlay:

```bash
docker compose -f compose.yaml -f compose.llm.yaml up --build -d
```

This narrator sends only the structured evidence packet. The configured key can be used
only with the server-configured base URL; callers cannot redirect it. The LLM
does not receive raw audio, cannot claim it listened, cannot create
measurements, and cannot overwrite the deterministic recommendation.

## Lyrics locator

```bash
# Reuse an existing Whisper-compatible JSON:
uv run song-eval locate-lyrics PROJECT ARTIFACT \
  --db project.sqlite \
  --transcript transcript.json

# Or install the optional local Apple Silicon backend:
uv sync --extra asr
uv run song-eval locate-lyrics PROJECT ARTIFACT \
  --db project.sqlite \
  --provider mlx-whisper \
  --language zh
```

ASR only locates lines and always requires human confirmation before a
burden-bearing lyric defect can be created:

```bash
uv run song-eval confirm-lyric-defect PROJECT ARTIFACT \
  --db project.sqlite \
  --line-index 0 \
  --description "human heard the burden-bearing lyric change" \
  --confirm
```

## Reference segment to Suno action

```bash
uv run song-eval register-reference PROJECT TARGET_ARTIFACT reference-16s.wav \
  --db project.sqlite \
  --intent structural_gesture

uv run song-eval plan-suno PROJECT \
  --db project.sqlite \
  --directive-id DIRECTIVE_ID \
  --target-artifact-id TARGET_ARTIFACT \
  --prompt "restrained bridge close, one-beat breath, immediate chorus" \
  --subscription-tier pro \
  --no-studio
```

For structural gesture intent, the Pro plan uses Song Editor → Replace Section,
keeps the target as the edit parent, generates two takes per batch, and stops
after two batches. For exact-audio or melody-rhythm intent without sufficient
retention evidence, the planner abstains instead of promising that a Sample can
be placed at an exact location. The tool never opens Suno, spends credits, or
publishes.

## Final human choice

The policy result and the user's release choice remain separate. The web
overview can record a final choice, or the CLI can persist one explicitly:

```bash
uv run song-eval record-final-choice PROJECT ARTIFACT \
  --db project.sqlite \
  --reason "preferred warmth and completed harmony ending" \
  --confirm
```

This record never rewrites the original recommendation or its evidence gaps.

## Legacy manifest and real-audio acceptance

The frozen Spring manifest is still supported. Local paths may contain
environment variables such as `${SPRING_AUDIO_DIR}`. Missing required audio
fails before records are written; `--allow-missing-audio` is only for an
intentionally incomplete lineage import.

Private/lossless audio remains outside Git. The real suite can use explicit
environment paths; a cached public-CDN Spring replay and the local Seventeen
playlist replay are detected automatically:

```bash
uv run pytest -m real_audio
```

Set `SPRING_AUDIO_DIR`, `SPRING_REFERENCE_AUDIO`, `SEVENTEEN_SNAPSHOT`, and
`SEVENTEEN_AUDIO_DIR` to run the corresponding private/local acceptance cases.

## Recommendation policy

The engine will analyze without a policy, but it will not emit a formal
recommendation until the user has declared:

- the lexical axis priority;
- the concrete Compliance floor;
- the N/A ceiling and abstention rule;
- the evidence source for axis noise thresholds.

T1 gates first. The remaining axes are compared lexically, not added.
Distinctiveness stays descriptive because “more different” is not inherently
better. Cross-Brief comparison requires both `compliance_as_generated` and
`compliance_vs_target`.

## Narration boundary

The deterministic report needs no model. Optional OpenAI-compatible narration
receives only a structured evidence packet. Configure it through the HTTP API
with:

```bash
export SONG_EVAL_LLM_API_KEY="..."
export SONG_EVAL_LLM_BASE_URL="https://provider.example/v1"
export SONG_EVAL_LLM_MODEL="model-name"
```

The model is instructed to withhold claims when evidence is absent; its prose
is never treated as an audio measurement or a hidden score.

## Interpretation boundary

Automatic analysis locates differences and checks explicit, testable
conditions. Active audio at the decoded file boundary is reported as requiring
listening, not automatically called a hard cut. Craft and burden-bearing lyric
decisions require valid human evidence. Low ASR confidence never becomes an
automatic wrong-lyric verdict.
