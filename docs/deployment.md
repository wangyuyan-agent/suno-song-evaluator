# Deployment and security

Suno Song Evaluator is local-only by default. A server deployment is an
explicit mode with four required controls:

1. a non-loopback bind must opt in with `--allow-remote`;
2. every accepted Host must be exact, through `--allowed-host` or the dedicated
   `--tailscale-origin` setting;
3. one administrator username and a password file are required unless the
   dedicated `--tailscale-origin` mode is explicitly selected;
4. the public endpoint must terminate HTTPS before traffic reaches the app.

The provided Compose stack implements those controls with application-level
HTTP Basic authentication and Caddy automatic HTTPS. The app container has no
published port, so Caddy is the only public entry point.

For a private tailnet deployment, `compose.tailscale.yaml` instead publishes the
app only on host loopback, disables Caddy by profile, and relies on Tailscale
Serve for tailnet-only HTTPS. Application Basic Auth remains enabled.

Version 0.6.1 also provides standalone `compose.tailnet.yaml` for trusted-device
access without a Web password. It must not be combined with the base Compose
file. See the passwordless procedure below; the default remote mode is unchanged.

## Account model

Version 0.6.1 supports one trusted administrator account. It does not provide
registration, password recovery, per-project roles, multi-tenant isolation, or
an audit log. Do not expose one deployment to mutually untrusted users. For
teams, put an identity-aware proxy in front and keep the application Basic Auth
enabled as defense in depth.

The password is mounted as a Docker secret file and never passed as a command
argument or environment variable. `/health` is intentionally unauthenticated
for container health checks; it returns only status and version.

## Deployment matrix

The same locked application can be started four ways. These are separate
operational paths, not different feature editions:

| Path | Best fit | HTTPS owner | Persistent state |
| --- | --- | --- | --- |
| native `uv` | local development, host service managers | caller | host paths |
| direct `docker run` | container smoke/integration | caller | named volume |
| Compose + Tailscale | private VPS; recommended here | Tailscale Serve | named volume |
| Compose + Caddy | public DNS endpoint | Caddy/ACME | named volumes |

Native and direct-Docker examples below intentionally bind only to loopback.
They are not public deployment recipes. The verification helper retries startup
health because first-time imports on a small server can take several seconds:

```bash
deploy/verify-deployment.sh BASE_URL USERNAME PASSWORD_FILE
```

It expects `/health` to return 200, `/` without credentials to return 401, and
`/` with credentials to return 200. It does not put the password in a command
argument or environment variable. This helper checks Basic Auth deployments;
do not use its expected 401 result to verify passwordless mode.

## Native `uv`

Native mode requires Python 3.11 or newer and `uv`. Install host audio
libraries first. On Debian/Ubuntu:

```bash
sudo apt-get update
sudo apt-get install --yes ffmpeg libsndfile1
```

Then create a locked environment and a local, authenticated loopback service:

```bash
uv sync --locked --no-dev
install -d -m 0700 runtime runtime/review-media
umask 077
openssl rand -base64 36 | tr -d '\n' > runtime/admin_password.txt

uv run song-eval serve \
  --db runtime/song-eval.sqlite \
  --host 127.0.0.1 \
  --port 8765 \
  --auth-username admin \
  --auth-password-file runtime/admin_password.txt \
  --media-dir runtime/review-media \
  --library-root audio
```

In another shell:

```bash
deploy/verify-deployment.sh \
  http://127.0.0.1:8765 admin runtime/admin_password.txt
```

`runtime/`, audio, databases, and secrets are ignored by Git. For a persistent
native service, use the host's service manager, a dedicated unprivileged user,
an absolute database path, and an HTTPS/VPN proxy; Compose remains the provided
server lifecycle.

## Direct `docker run`

This route exercises the image without Compose. The example remains local-only
and preserves data in an explicit named volume:

```bash
sudo ./deploy/prepare-linux.sh
docker build --tag suno-song-evaluator:0.6.1 .
docker volume create song-eval-docker-run-data

docker run --detach --name song-eval-docker-run \
  --restart unless-stopped \
  --publish 127.0.0.1:8765:8765 \
  --env TMPDIR=/data/song-eval-uploads \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=256m \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --mount type=volume,source=song-eval-docker-run-data,target=/data \
  --mount type=bind,source="$(pwd)/audio",target=/library,readonly \
  --mount type=bind,source="$(pwd)/secrets/admin_password.txt",target=/run/secrets/song_eval_admin_password,readonly \
  suno-song-evaluator:0.6.1 serve \
  --db /data/song-eval.sqlite \
  --host 0.0.0.0 --port 8765 --allow-remote \
  --allowed-host localhost \
  --auth-username admin \
  --auth-password-file /run/secrets/song_eval_admin_password \
  --media-dir /data/review-media \
  --library-root /library

sudo deploy/verify-deployment.sh \
  http://127.0.0.1:8765 admin secrets/admin_password.txt
```

Remove the container with `docker rm --force song-eval-docker-run`. Removing
the named volume is a separate, destructive action and deletes its database and
review media.

## Server deployment with Docker Compose

Before either Compose topology, prepare default bind mounts:

```bash
cp .env.example .env
# Edit APP_DOMAIN and SONG_EVAL_USERNAME first.
sudo ./deploy/prepare-linux.sh
```

The script refuses symbolic-link deployment paths, preserves an existing
password, generates a random one only when absent, sets the secret to numeric
UID/GID 10001 with mode `0400`, and makes existing regular files under `audio/`
group-readable by GID 10001. It never prints the password.

### Tailscale-only server

#### Passwordless trusted-device mode

Use this only after verifying the Serve port is restricted to trusted devices,
Funnel is disabled, and no public or LAN application port is published. Everyone
who can reach this service has the same administrator privileges.

For a new installation, create `.env` with the exact HTTPS origin, for example
`SONG_EVAL_TAILSCALE_ORIGIN=https://server-name.tailnet.ts.net:8444` (no trailing
slash). Create the library directory with `sudo install -d -o 10001 -g 10001
-m 0750 audio`; add only intentionally shared audio with permissions readable
by UID/GID 10001. The image initializes the named `/data` volume. Existing
installations retain their current audio permissions and named volume.

```bash
docker compose -p suno-song-evaluator -f compose.tailnet.yaml config --quiet
docker compose -p suno-song-evaluator -f compose.tailnet.yaml up --build -d
sudo tailscale serve --bg --https=8444 http://127.0.0.1:8765
ss -lnt | grep ':8765'
tailscale serve status
curl --fail http://127.0.0.1:8765/health
curl --fail https://server-name.tailnet.ts.net:8444/projects
```

Verify a fresh browser context reaches the UI without cookies, a saved key,
or HTTP credentials. A hostile Origin and a cross-site write must return 403;
an unrecognized Host must be rejected. Loopback `/health` is the only Host
exception; normal local requests need the configured external Host including
its port. The application keeps its Host/Origin and write guards but cannot
detect whether Serve or Funnel supplied a request: network policy remains a
deployment responsibility.

When migrating, stop the app and back up its data volume, existing Compose
files and `.env` before recreating it with the same project name. The standalone
file retains `suno-song-evaluator_song_eval_data` and the library mount. It does
not mount the old Web password; retain that protected file for rollback.
Upstream credentials and optional LLM credentials are separate. To roll back,
preserve current data, restore the old configuration and image, then recreate
using `compose.yaml` plus `compose.tailscale.yaml`; never delete the data volume
or reset unrelated Serve listeners.

#### Basic Auth plus Tailscale

Requirements:

- a Linux server with current Docker Engine and Docker Compose;
- the server and client joined to the same tailnet;
- Tailscale HTTPS enabled for the tailnet;
- no inbound public application port.

Set `APP_DOMAIN` in `.env` to the server's exact MagicDNS name without the
trailing dot. Start only the private topology:

```bash
docker compose -f compose.yaml -f compose.tailscale.yaml config --quiet
docker compose -f compose.yaml -f compose.tailscale.yaml up --build -d

# Use 443 when it is free. This example preserves an existing service on 443.
sudo tailscale serve --bg --https=8444 http://127.0.0.1:8765
tailscale serve status
```

Verify that the host listener is loopback-only and that Serve says `tailnet
only`:

```bash
ss -lnt | grep ':8765'
curl --fail -H "Host: server-name.tailnet.ts.net" \
  http://127.0.0.1:8765/health
curl --fail "https://server-name.tailnet.ts.net:8444/health"
sudo env SONG_EVAL_VERIFY_HOST=server-name.tailnet.ts.net \
  deploy/verify-deployment.sh \
  http://127.0.0.1:8765 admin secrets/admin_password.txt
```

The expected host listener is `127.0.0.1:8765`, never `0.0.0.0:8765` or
`[::]:8765`. Do not use Tailscale Funnel, and do not run `tailscale serve
reset` on a node that serves other applications.

To remove only this listener while preserving the existing Serve configuration:

```bash
sudo tailscale serve --https=8444 off
```

### Internet-facing server

Requirements:

- a Linux server with current Docker Engine and Docker Compose;
- a DNS A/AAAA record for the server;
- inbound TCP 80/443 and UDP 443;
- an outbound path for Caddy certificate issuance and, if enabled, the LLM
  provider.

Start the deployment after running the shared preparation step:

```bash
docker compose config --quiet
docker compose up --build -d
docker compose ps
```

Use a unique random password of at least 16 characters. For an Internet-facing
service, also restrict source IPs at the firewall or place the stack behind a
VPN/identity-aware proxy. Basic Auth does not provide registration, MFA, or
brute-force rate limiting.

The application state lives in the `song_eval_data` named volume. It includes
the SQLite database, byte-exact Web-intake media, retained staging files for
failed/retryable uploads, generated reports, and blind-review media. The host
`audio/` directory remains a read-only optional library at `/library`; files
there must be group-readable by GID 10001 (for example mode `0640`). Original
files are read byte-for-byte and are never normalized in place.

Inspect health and logs:

```bash
curl --fail https://evaluator.example.com/health
docker compose logs --tail=100 app caddy
sudo deploy/verify-deployment.sh \
  https://evaluator.example.com admin secrets/admin_password.txt
```

Stop or upgrade:

```bash
docker compose down
git pull --ff-only
docker compose up --build -d
```

`docker compose down` preserves named volumes. Do not add `--volumes` unless
you intend to delete the database and review media.

### Isolated Caddy smoke test

`compose.smoke.yaml` replaces public mappings with high, loopback-only ports.
It is for validating the Caddy reverse proxy and headers without opening the
firewall or requesting a public certificate. Docker Compose 2.24.4 or newer is
required for the `!override` port reset.

```bash
APP_DOMAIN=localhost docker compose \
  --project-name song-eval-caddy-smoke \
  --file compose.yaml --file compose.smoke.yaml \
  up --build --detach

sudo env SONG_EVAL_VERIFY_INSECURE=1 \
  deploy/verify-deployment.sh \
  https://localhost:18443 admin secrets/admin_password.txt

curl --insecure --dump-header - --output /dev/null \
  https://localhost:18443/health
ss -lnt | grep -E '127\.0\.0\.1:(18080|18443)'

APP_DOMAIN=localhost docker compose \
  --project-name song-eval-caddy-smoke \
  --file compose.yaml --file compose.smoke.yaml \
  down --volumes
```

The local-CA smoke can log that Caddy could not install its root certificate
inside the read-only container. That is expected for this isolated test. A
successful smoke does not prove public DNS reachability or ACME issuance; those
must be verified on the real domain without `--insecure`.

## Optional ONNX separation

Use this overlay to separate a mixed recording on the same host as the app.
It adds the CPU runtime to a separate image. The default image remains usable
without the model. The app never downloads weights or sends audio to a model
service for this operation.

1. Obtain `htdemucs_6s_fp16weights.onnx` from the
   [pinned model revision](https://huggingface.co/StemSplitio/htdemucs-6s-onnx/tree/49df9b6989cf2150840ea65b0bef77a2e471b678).
   Place it in `runtime/models/` outside the Docker build context's included
   files, or set `SONG_EVAL_DEMUCS_MODEL_HOST` to its absolute host path.
   The file must be readable by UID/GID 10001. Keep the mount read-only.
2. Verify the 136,428,532-byte file, build and test the image. This example
   uses the standalone trusted-device configuration above. For an authenticated
   deployment, retain your existing Compose file list and append
   `-f compose.separation.yaml` instead.

```sh
set -eu
model=${SONG_EVAL_DEMUCS_MODEL_HOST:-"$PWD/runtime/models/htdemucs_6s_fp16weights.onnx"}
printf '%s  %s\n' 7ce55792e2231c93fbf92de95f5fd5b3a5e6c89f7db690dfd693e8f1dce56869 "$model" | sha256sum -c -
docker compose -f compose.tailnet.yaml -f compose.separation.yaml config --quiet
docker compose -f compose.tailnet.yaml -f compose.separation.yaml build app
docker run --rm -i --network none --read-only --cpus 2 \
  --tmpfs /data:rw,noexec,nosuid,size=110m,uid=10001,gid=10001 \
  --tmpfs /tmp:rw,noexec,nosuid,size=48m \
  --mount "type=bind,source=$model,target=/models/song.onnx,readonly" \
  -e TMPDIR=/data -e OPENBLAS_NUM_THREADS=1 -e SONG_EVAL_DEMUCS_MODEL=/models/song.onnx \
  --entrypoint /app/.venv/bin/python suno-song-evaluator:0.6.1-onnx \
  -I - --seconds 30 < benchmarks/verify_onnx_service.py
```

The test imports a synthetic stereo mix into a temporary database, requests
the same passage twice and checks the method, notes, distinct WAV files,
and original recording. It never mounts the production volume. Measure
headroom on the target machine and allow for other requests and the audio
cache. A healthy HTTP endpoint alone does not prove model inference works.

3. Follow the [backup procedure](#backup-boundary) before switching releases.
   Run `docker compose -f compose.tailnet.yaml -f compose.separation.yaml up -d --no-deps --wait app`
   using the same project name, volume paths and environment as before.
   Keep the overlay on future updates. To disable it, recreate the app using
   the original Compose configuration and image. Keep the data volume.

The player reports the method used for each selection. Existing scores can
fall back to score-guided separation when the model is unavailable. Generating
new temporary parts directly from a mix requires a working model. Model
output is an estimate and may contain bleed. The optional paid listening
workflow has separate prerequisites.

## Remote playback

The standalone Tailnet service prepares a small amount of audio for the current
screen. Loopback sessions stay on demand by default. Set `SONG_EVAL_PREBUFFER`
in the app container environment to `1` to opt in or `0` to opt out. Background
tabs, data saver and reported 2G connections skip speculative reads. Normal
playback still works. Browser storage retains no application-managed audio cache.

A player may fetch the current recording, up to two neighbors on the overview
or both samples in the current blind comparison. Focusing either blind sample
allows the browser to buffer that short sample (up to 12 seconds).
Only a playback gesture starts sound. Preparing a saved part can run local
separation on the server. It never submits a new listening job or contacts Suno.

The blind player can request lossless FLAC from the calibrated PCM16 sample.
Source tracks, complete WAV downloads and score exports are unchanged. The
server bounds the in-memory blind sample cache to 8 MiB and the separated
track cache to 48 MiB.

Opening a saved or locally separated score requests **all voices in that
excerpt** in one stream. Two-second lossless blocks arrive in playback order,
starting near the cursor. FLAC decoding can fall back to WAV. The progress
indicator counts decoded blocks. **已就绪** means every voice is available in
page memory. The player can now change solos, add and remove instruments,
adjust levels, seek and loop without fetching more stem audio. Leave the
score to release the buffers. Returning to the original recording uses its
own media player and may still need the network.

On a direct link to a saved score, the player gives the stems priority over
speculative loading of the original recording. You can still choose the
recording at any time. On fast connections the first instrument can start
with its first block. On slower connections the player estimates how much
audio it needs before starting. It measures completed rounds of voices
against the relative block sizes in `X-Block-Weights`. This hint affects
timing only. FLAC and WAV carry the same PCM samples. If the connection
slows down abruptly during playback, the voices can pause together to
rebuild the buffer. For uninterrupted listening, wait for **已就绪**.

Preparing all parts uses more bandwidth than listening to just one opening
note. One score holds at most six 30-second tracks (about 22 MiB of stereo
PCM16 before compression, 44 MiB of decoded samples at 32 kHz, plus transient
decoding overhead). Older browsers and interrupted streams can still play on
demand. **重试缓冲** restarts an interrupted transfer. Imported MIDI and WAV
files continue to use the local player. No audio is placed in persistent
browser storage by the application.

The server caches up to ten separated excerpts within a 48 MiB audio
budget. During a run of temporary separations, recent saved scores can
keep up to half the space and slots. Either kind can use the entire
cache when the other is absent. The cache is in memory and resets on restart.
One temporary separation can wait up to 15 seconds for the active render
to finish. Identical requests share the result. Additional distinct
requests receive a busy response while the temporary slot is occupied.

Optionally set `SONG_EVAL_WARM_PARTS` to a number from 1 through 6 to render
the most recent saved scores sequentially on startup. The default is off.
Enable this only if the separation engine is configured and the service has
room for inference. It uses the same bounded in-memory cache and can briefly
raise CPU and memory usage. This example can be added to a Compose override.

```yaml
services:
  app:
    environment:
      SONG_EVAL_PREBUFFER: "1"
      SONG_EVAL_WARM_PARTS: "4"
```

## Optional GPT-6.3 Astra listening

The base service does not mount an audio-review key. To enable listening, put
a single-line dedicated project key in a file readable by UID 10001, outside
the library and build context. Set `SONG_EVAL_ASTRA_API_KEY_FILE_HOST` to its
host path. Add `-f compose.astra.yaml` to the selected Compose configuration.
The overlay also works with the standalone `compose.tailnet.yaml`. It adds no
port or authentication exception. Validate the merged configuration first.

```bash
docker compose -f compose.yaml -f compose.astra.yaml config --quiet
```

Set `SONG_EVAL_ASTRA_LIMIT_USD` for a cumulative reservation cap on this
database. A confirmed job needs outbound HTTPS to `api.openai.com`. All trusted
administrators can spend the configured key's quota. Keep one application
service per local SQLite volume and retain its jobs, cache and usage history
when upgrading. See [the listening guide](astra.md) for data handling.

## Optional LLM narration

The deterministic narrator requires no network or key. To enable an
OpenAI-compatible provider:

```bash
read -r -s SONG_EVAL_LLM_API_KEY
printf '%s' "$SONG_EVAL_LLM_API_KEY" > secrets/llm_api_key.txt
unset SONG_EVAL_LLM_API_KEY
sudo chown 10001:10001 secrets/llm_api_key.txt
sudo chmod 0400 secrets/llm_api_key.txt

# Configure SONG_EVAL_LLM_BASE_URL and SONG_EVAL_LLM_MODEL in .env.
docker compose -f compose.yaml -f compose.llm.yaml up --build -d
```

For the private topology, include both overlays:

```bash
docker compose \
  -f compose.yaml -f compose.tailscale.yaml -f compose.llm.yaml \
  config --quiet
docker compose \
  -f compose.yaml -f compose.tailscale.yaml -f compose.llm.yaml \
  up --build -d
```

Only structured evidence is sent. The provider URL is fixed by server
configuration; an API request cannot redirect the configured key to another
URL. LLM output cannot create measurements or alter the stored recommendation.

## Audio tooling in the image

The image installs FFmpeg (including ffprobe) and libsndfile during `docker
build`. Python dependencies are reproduced from `uv.lock` with `uv sync
--locked`. Analysis uses:

- SoundFile/libsndfile for decoding;
- NumPy and SciPy for feature extraction and comparisons;
- pyloudnorm for loudness measurements and listening-match gain;
- FFmpeg/ffprobe as the compressed-format inspection and decoding fallback.

No speech model is downloaded at runtime. MLX Whisper is an optional
Apple-Silicon-only host extra; a Linux container should ingest an existing
Whisper-compatible JSON transcript instead.

## Backup boundary

The SQLite database, intake media, retryable upload staging, generated reports,
and review media are durable state. Back up the complete `song_eval_data` volume
while the app is stopped, or use a filesystem snapshot with equivalent
consistency guarantees. The optional original `/library` bind mount is outside
that volume and must be backed up separately.

Never:

- publish port 8765 directly;
- use `--allowed-host '*'`;
- commit `.env`, `secrets/`, databases, or audio;
- store an LLM key in Compose YAML;
- treat Basic Auth without HTTPS as secure.
