# Security policy

## Supported version

Security fixes target the latest supported release, currently 0.6.1.

## Reporting a vulnerability

Please use the private security-advisory flow at:

<https://github.com/wangyuyan-agent/suno-song-evaluator/security/advisories/new>

Do not include real songs, API keys, passwords, local filesystem paths, or
private Suno metadata in a public issue.

## Security model

- Local service mode binds to loopback and trusts only loopback Host headers.
- Remote binding is rejected unless it is explicitly enabled with an exact
  allowed Host and a password-file-backed administrator account, or the
  separately selected `--tailscale-origin` mode.
- The base Compose deployment publishes only Caddy; the app port remains
  internal. Caddy provides HTTPS and security headers.
- The private Compose overlay publishes the app only on host loopback and
  relies on Tailscale Serve for tailnet-only HTTPS. It must not use Funnel.
- The standalone `compose.tailnet.yaml` additionally removes Web Basic Auth.
  It requires an exact HTTPS `.ts.net` origin, rejects other Host/Origin values
  and cross-site writes, and cannot be combined with Basic Auth. Its Docker
  port must remain bound to host loopback; the application cannot attest that
  a forwarded request actually passed through Tailscale. Restrict the Serve
  port to trusted devices in the tailnet policy and keep Funnel disabled.
- The application applies no-store, frame isolation, MIME-sniffing, referrer,
  permissions, and Content Security Policy headers even when Caddy is absent;
  Caddy additionally owns HSTS for public HTTPS.
- Linux deployment secrets are root-managed files readable only by the
  non-root container identity (numeric UID/GID 10001).
- Artifact, source, reference, and listening-media paths must resolve under
  configured trusted roots. Symlink escapes and historical out-of-root paths
  are rejected.
- Shared evidence exports redact local filesystem paths.
- Web intake accepts only server-generated staging paths, validates actual audio
  before queuing, limits request/file/count/duration/pending bytes, and rejects
  cross-site state-changing requests. Suno downloads remain restricted to
  Suno-controlled hosts.
- The optional LLM API key is read from process configuration or a secret file.
  Requests cannot substitute another provider URL.
- Native audio review is off until a dedicated Astra key is configured. The
  server accepts no provider URL or API key from the review request. Confirmed
  jobs send metadata-stripped MP3 copies, plus the reviewed text scope, to
  `https://api.openai.com/v1/responses`. The audio itself can identify people
  or contain private material. Use only recordings you may disclose.
- An optional composition step sends text excerpts, the selected brief and
  available historical slider values. The overview uses the same trusted audio
  paths as replay. Imported MIDI and WAV parts stay in the browser. Clicking
  a note, copying text or selecting a range never submits an API job.
- Separately confirmed instrument analysis sends only the selected listening
  copy and the measured candidate note table with relative times and pitches.
  Validated assignments are stored locally. MIDI exports include part names,
  note pitches and timing relative to the excerpt. They contain no audio.
- Optional Demucs separation uses a fixed, checksum-verified ONNX model.
  Keep the model outside the build context and mount it read-only. Separation
  runs on the machine serving the recording and needs no provider credentials.
  Browser-imported WAV and MIDI stems stay on the viewing device.
- Model output is untrusted. Validate structured outputs, time ranges,
  candidate IDs and evidence references before accepting a step. No model
  output executes an action in Suno or substitutes for human release evidence.
- Treat the SQLite database and exported listening notes as private. They may
  contain lyrics, prompts, questions and quoted passages. No request audio or
  service key is written to the Astra cache. `store=false` does not guarantee
  zero retention by OpenAI. See the [listening guide](docs/astra.md).
- Every trusted user of an enabled service can start billable jobs. Use the
  optional database reservation cap and independent controls on the API project.

This release is single-administrator software, not a multi-tenant service. It
does not provide RBAC, self-service accounts, or isolation between mutually
untrusted users. Use a unique random password of at least 16 characters and
prefer a firewall allowlist, VPN, or identity-aware proxy for an Internet-facing
deployment; the built-in Basic Auth layer does not provide MFA or brute-force
rate limiting.
