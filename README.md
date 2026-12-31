<p align="center">
  <img src="public/lulu-original.jpg" alt="Original Lulu Chat portrait" width="112">
</p>

<h1 align="center">Lulu Chat</h1>

<p align="center"><strong>Your self-hosted AI chat workspace.</strong></p>
<p align="center">
  <a href="LICENSE">MIT-licensed source</a> ·
  <a href="https://github.com/TeslaDeathStar/Lulu-Chat/releases/tag/v0.1.0-beta.1">v0.1.0-beta.1</a> ·
  <a href="#isolated-local-installation">Installation</a>
</p>

Free, open-source self-hosted AI chat workspace by Frank Lee. This is the first source-only beta. Original software is MIT-licensed; separately licensed dependencies and original Lulu artwork have separate terms. The application connects to administrator-configured model providers. It does not include a model subscription, compute service, OAuth credentials, or a public relay.

## Screenshots

These are actual captures from the released **v0.1.0-beta.1** build in an isolated demo account. No personal photos or account data are included.

### Chat workspace

![Lulu Chat home screen with compact composer, profile selector, sidebar and real tool count](docs/screenshots/lulu-home.png)

A clean workspace with profile selection, history, and a compact composer. The displayed count of nine tools is the actual isolated demo inventory; available tools depend on the configured runtime and permissions.

### Tool execution and conversation history

![Lulu Chat normal conversation showing a completed file-read tool call](docs/screenshots/lulu-tool-chat.png)

A genuine file read in a disposable test workspace, using a deterministic local test-model transport. The completed receipt appears in the ordinary saved conversation; no live external model was called for the screenshot.

### Appearance and administrator settings

![Lulu Chat settings featuring surface mode, accent swatches and semantic status preview](docs/screenshots/lulu-appearance.png)

Choose the app's appearance and access administrator settings for profiles, MCP, and Shield. The semantic statuses in the Appearance panel are its built-in visual preview, not live execution events.

## What this beta contains

- Browser chat with persistent, per-account history, profile selection, and settings that restore on refresh.
- Password enrollment, administrator/member roles, owner-scoped records, and separate administrator settings.
- Gemini text and native Gemini Live support only on an eligible adult professional/business instance, explicitly enabled with a correctly configured supported model and API key; OpenAI-compatible chat with an approved endpoint. Gemini starts disabled for all accounts.
- Scoped MCP and native tools with approval and verified execution receipts, bounded recovery and alternate permitted tool attempts. The registry excludes unavailable strict process/SSH or PTY workers; ordinary members do not receive administrative tools.
- Optional local Whisper transcription and Edge speech services when separately installed and configured; this package does not provision speech servers.
- Per-account static companion artwork import, archive/restore and selection. Users must own or be authorized to use their artwork. The original owner-selected Lulu portrait is the sole bundled artwork. It is static; actual animated portrait is not included. See the original asset provenance record.

## Isolated local installation

Qualified build host: Linux x86_64, Node.js 24.24.0 and Bun 1.5.0. Other operating systems and worker installation are not certified. Use a non-root dedicated operating-system user.

1. Extract the source into a new directory. Confirm the SHA-256 manifest against the delivered archive.
2. Install the exact locked dependencies (including development dependencies needed by the source entry point):

   `bun install --frozen-lockfile --ignore-scripts`

3. Verify and build:

   `npm run lint`

   `npm run build`

4. Create protected state and a separate workspace; do not use the host root, app files, SSH keys, or existing data as the workspace. For a local pilot:

   ```sh
   umask 077
   mkdir -p "$HOME/lulu-state" "$HOME/lulu-workspace"
   chmod 700 "$HOME/lulu-state" "$HOME/lulu-workspace"
   cp .env.example .env
   chmod 600 .env
   openssl rand -hex 32
   openssl rand -hex 32
   ```

   Set the two independently generated values as `LULU_BOOTSTRAP_TOKEN` and `LULU_MCP_HEADER_KEY` in the private .env file; retain the encryption key securely for recovery. Set `LULU_DATA_DIR` and `SANDBOX_ROOT` to the absolute state/workspace paths. Leave listener and trusted-proxy defaults unchanged. Set `LULU_PUBLIC_ORIGIN=http://127.0.0.1:3000` for this local pilot. Never commit the populated file or its state directory.

5. Start via `NODE_ENV=production npm start`, visit http://127.0.0.1:3000 and use the one-time bootstrap token to enroll the administrator. Keep username/password private. The app only binds loopback by default. Add ordinary member accounts from administrator settings. Public signup is not enabled.
6. Configure only an authorized model and its supported API key/server endpoint. Gemini API/Google AI Studio use is subject to the provider’s current eligibility terms: professional/business use, minimum age 18, and restrictions on client applications directed to or likely accessed by under-18 users; regional billing conditions apply. Do not enable or advertise Gemini for minors or consumer use outside permitted terms. Keep LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED=false on a family/child-accessible instance. For a separate eligible adult professional/business deployment, the owner may explicitly set it to true and optionally provide exact immutable adult member account IDs in LULU_GEMINI_ELIGIBLE_MEMBER_IDS. Unlisted members cannot list or execute Gemini profiles; usernames/wildcards do not authorize. Configure credentials separately. This setting does not verify age or grant permission under provider terms. Existing ineligible-provider chats remain readable but cannot silently switch or dispatch; start a new chat with an eligible model. A separately configured local provider such as Ollama is an alternative, subject to its own terms. See https://ai.google.dev/gemini-api/terms. Add exact custom provider origins explicitly if required, and restart with the secret configuration stored outside version control. No external AI inference is required for enrollment or settings.
7. Stop with Ctrl-C for an interactive pilot. Back up the protected state and exact encryption key separately. Do not publish the pilot or expose it on a public IP.

For a network installation, independently qualify HTTPS/reverse proxy, exact browser origin, trusted proxy and firewall settings. Never enable wildcard origin or proxy trust. Worker-enabled operation requires an administrator-provisioned root-owned immutable Linux rootfs/runtime; the existing `scripts/provision-terminal-pty-runtime.py` augments an **existing verified** rootfs and is not a general OS installer. Do not weaken namespace or sandbox isolation to make tools appear available. Network/SSH tools additionally require approved destinations and actual scoped host credentials.

## Verification

Use the actual source server and isolated synthetic credentials. Run `npm run test:companion`, and `node --import tsx --test scripts/public-release-access-tests.ts scripts/store-ownership-tests.ts`. For bounded recovery and actual local port fallback, run the corresponding source tests in the release evidence document. The older strict legacy-worker test suite has a known unqualified runtime dependency and is not treated as passing.

Read `RELEASE-STATUS.md` for current verification and limitations. `provenance/` contains source hash manifests and the installed dependency license inventory. See `THIRD_PARTY_NOTICES.md` and `ARTWORK.md` for separate scopes. Original application source is licensed under MIT (see LICENSE). Artwork is separately scoped (ARTWORK.md), and third-party notices are listed separately. Binary installers, additional OS platforms, native worker provisioning and full platform-specific notices remain unqualified.
