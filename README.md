<p align="center"><img src="public/lulu-logo.png" alt="Lulu Chat portrait" width="112"></p>
<h1 align="center">Lulu Chat</h1>
<p align="center"><strong>Your self-hosted AI chat workspace.</strong></p>
<p align="center"><a href="LICENSE">MIT-licensed source</a> · v0.1.0-beta.8 · <a href="#isolated-local-installation">Installation</a></p>

Free, open-source self-hosted AI chat workspace by Frank Lee. This is a source-only beta. Original software is MIT-licensed; separately licensed dependencies and original Lulu artwork have separate terms. The application connects to administrator-configured model providers. It does not include a model subscription, compute service, OAuth credentials, or a public relay.

## Screenshots

Beta.8 settings captures and historical beta.5 welcome and beta.4 feature captures are shown below, all from isolated demo accounts. Beta.6 uses the same official professional Lulu portrait for default welcome and Classic Live. No personal images or account data.

### Workspace

![Lulu Chat desktop interface with circular Lulu portrait and compact composer](docs/screenshots/lulu-home.png)

<p align="center"><img src="docs/screenshots/lulu-home-mobile.png" width="320" alt="Lulu Chat responsive mobile workspace"></p>

The default circular portrait is shown on desktop and mobile. The isolated local-only runtime has nine available tools; inventory and Live availability depend on configuration and permissions.

<details><summary>Optional standing welcome artwork</summary>

![Standing Lulu welcome selected in Appearance](docs/screenshots/lulu-standing.png)

The standing example is an explicitly configured synthetic QA profile, not an enabled default Gemini account.
</details>

### Classic Live and Support Desk

Choose Classic or Support Desk from the Live view selector, or set the preference in Settings → Appearance → Lulu presentation. Both views use the existing authorized model session. Classic Live uses the same professional portrait as the default welcome; choose a personal image in Settings → Appearance → Companion → Use as Lulu portrait. The separate companion and optional Support Desk remain available. The Support Desk displays the real conversation and tool timeline in a floating transcript; select the corner, tint, opacity, font size and color. Preferences are stored per account in this browser. Artwork is static; there is no lip-sync rig or public task/pin bulletin.

![Lulu Support Desk with actual synthetic loopback transcript](docs/screenshots/lulu-support-desk.png)

<p align="center"><img src="docs/screenshots/lulu-support-desk-mobile.png" width="320" alt="Mobile Support Desk with live transcript and composer"></p>

<details><summary>Classic Live portrait</summary>


![Lulu Chat active Live face portrait, using an isolated synthetic loopback WebSocket](docs/screenshots/lulu-live.png)

This historical beta.4 image shows an actual native Live browser session connected to a disposable synthetic loopback WebSocket demo, not a real remote model/provider. Beta.6 now displays the professional default portrait (or the user’s own selected portrait), not the historical face crop. Artwork is static, not animated lip-sync. Both Live screenshots use an explicitly enabled synthetic local WebSocket fixture; no external provider or physical microphone was used.
</details>

### Tool execution and persistent history

![Lulu Chat completed real file read in a normal conversation](docs/screenshots/lulu-tool-chat.png)

The first file read failed, the alternative read succeeded, and the next turn continued the saved conversation. These real tool actions ran in a disposable local test workspace using a deterministic local test-model transport, not a remote model.

### Appearance and administrator settings

![Lulu Chat appearance settings and theme options](docs/screenshots/lulu-appearance.png)

![Administrator-only named provider connections with persistent settings navigation](docs/screenshots/lulu-settings-providers.png)

<p align="center"><img src="docs/screenshots/lulu-settings-split.png" width="420" alt="Persistent settings navigation in a split desktop window"> <img src="docs/screenshots/lulu-settings-mobile.png" width="260" alt="Mobile settings navigation"></p>

Beta.8 settings navigation remains open when switching sections on desktop, including split windows. Mobile uses a separate full-width navigation panel. Administrators manage provider connections; ordinary members see only their permitted settings. The screenshots use disposable demonstration accounts and local test metadata; no real account credentials are shown.

The status swatches in Appearance are a design preview. The default app includes a static Lulu branding portrait; optional user-added companions are separate and no pet is bundled.

## What this beta contains

- Browser chat with persistent, per-account history, profile selection, and settings that restore on refresh. Dedicated searchable settings navigation remains open on desktop and split windows; mobile has accessible separate panes. Provider credential errors remain in the current workspace rather than causing a false sign-out.
- Password enrollment, administrator/member roles, owner-scoped records, and separate administrator settings.
- Administrator-only Settings → Model Providers & Gateways provides named connections, individually stored API credentials, exact custom endpoint approval, metadata-only connection tests and model selection. Administrators can explicitly expose profiles to members; shared profiles use the exact named connection, never automatic fallback to another account. Up to two named official Gemini and two named official OpenAI connections per administrator; multiple Ollama and compatible gateways. No ChatGPT account OAuth integration is included.
- Gemini text and native Gemini Live support only on an eligible adult professional/business instance, explicitly enabled with a correctly configured supported model and API key; OpenAI-compatible chat with an approved endpoint. Gemini starts disabled for all accounts.
- Scoped MCP and native tools with approval and verified execution receipts, bounded recovery and alternate permitted tool attempts. The registry excludes unavailable strict process/SSH or PTY workers; ordinary members do not receive administrative tools.
- Optional local Whisper transcription and Edge speech services when separately installed and configured; this package does not provision speech servers.
- Optional Classic Live and Support Desk presentation with actual transcript and owner-scoped browser-local appearance settings; standing welcome remains optional.
- Per-account static companion artwork import, archive/restore and selection, including an independent welcome/Classic Live portrait setting and reset to default. Users must own or be authorized to use their artwork. The supplied Lulu welcome and optional Support Desk artwork and face crop are static branding; no companion or pet is bundled. It is static; actual animated portrait is not included. See the original asset provenance record.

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
6. Configure only an authorized model and its supported API key/server endpoint. Gemini API/Google AI Studio use is subject to the provider’s current eligibility terms: professional/business use, minimum age 18, and restrictions on client applications directed to or likely accessed by under-18 users; regional billing conditions apply. Do not enable or advertise Gemini for minors or consumer use outside permitted terms. Keep LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED=false on a family/child-accessible instance. For a separate eligible adult professional/business deployment, the owner may explicitly set it to true and optionally provide exact immutable adult member account IDs in LULU_GEMINI_ELIGIBLE_MEMBER_IDS. Unlisted members cannot list or execute Gemini profiles; usernames/wildcards do not authorize. Configure credentials separately. This setting does not verify age or grant permission under provider terms. Existing ineligible-provider chats remain readable but cannot silently switch or dispatch; start a new chat with an eligible model. A separately configured local provider such as Ollama is an alternative, subject to its own terms. See https://ai.google.dev/gemini-api/terms. For new connections, enter the endpoint and separately confirm its exact origin in the administrator wizard. Use HTTPS for any API key; unauthenticated private LAN HTTP provider endpoints are allowed only after explicit approval. New named connections reject loopback and metadata endpoints. The legacy environment origin/key settings remain available for existing authorized deployments. Credential-bearing configuration requires trusted HTTPS or direct local loopback access; configure a trusted reverse proxy when applicable. Back up the protected Lulu data directory (including its private credential master key) securely and do not upload it to a repository. No external AI inference is required for enrollment or settings.
7. Stop with Ctrl-C for an interactive pilot. Back up the protected state and exact encryption key separately. Do not publish the pilot or expose it on a public IP.

For a network installation, independently qualify HTTPS/reverse proxy, exact browser origin, trusted proxy and firewall settings. Never enable wildcard origin or proxy trust. Worker-enabled operation requires an administrator-provisioned root-owned immutable Linux rootfs/runtime; the existing `scripts/provision-terminal-pty-runtime.py` augments an **existing verified** rootfs and is not a general OS installer. Do not weaken namespace or sandbox isolation to make tools appear available. Network/SSH tools additionally require approved destinations and actual scoped host credentials.

## Verification

Use the actual source server and isolated synthetic credentials. Run `npm run test:companion`, and `node --import tsx --test scripts/public-release-access-tests.ts scripts/store-ownership-tests.ts`. For bounded recovery and actual local port fallback, run the corresponding source tests in the release evidence document. The older strict legacy-worker test suite has a known unqualified runtime dependency and is not treated as passing.

Read `RELEASE-STATUS.md` for current verification and limitations. `provenance/` contains source hash manifests and the installed dependency license inventory. See `THIRD_PARTY_NOTICES.md` and `ARTWORK.md` for separate scopes. Original application source is licensed under MIT (see LICENSE). Artwork is separately scoped (ARTWORK.md), and third-party notices are listed separately. Binary installers, additional OS platforms, native worker provisioning and full platform-specific notices remain unqualified.
