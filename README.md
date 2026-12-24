![Codelexa: talk to Codex through Alexa](.github/cover.webp)

# Codelexa

A private Amazon Alexa skill for a persistent, read-only Codex daily chat.

[![CI](https://github.com/iaaan12/codelexa/actions/workflows/ci.yml/badge.svg)](https://github.com/iaaan12/codelexa/actions/workflows/ci.yml)

## What this project does

Codelexa receives a signed Alexa request and forwards the conversation to a local Codex runtime on the same Windows user/profile that authenticated Codex. In the recommended Desktop mode, it keeps one dedicated thread that is also indexed and visible in Codex Desktop.

The worker uses:

- local Codex OAuth, never an OAuth token sent by Alexa;
- the pinned Codex CLI/App Server protocol, plus the SDK as the independent-thread fallback mode;
- `read-only` sandbox, no approvals, disabled network access and disabled web search;
- strict Alexa skill-ID and user allowlist checks;
- raw-body signature/timestamp verification, replay protection and rate limiting;
- bounded voice output with XML escaping and credential redaction.

The skill intentionally contains only daily chat plus safe built-in Alexa intents. Arbitrary task execution, email automation, notifications and the old Dexter account-linking flow are not part of this build.

## Codex Desktop integration

Codelexa supports two transports:

- **Desktop-visible direct mode (recommended):** `npm run setup:alexa` creates a dedicated thread through the official local Codex App Server with Desktop-compatible metadata (`source: vscode`, `threadSource: user`, paginated history). Codelexa becomes the writer for voice turns, so it does not wait for Desktop's periodic queue polling. Restart Codex Desktop once after the first setup and the same thread appears in the sidebar as `Codelexa - Alexa Voice Chat`.
- **Desktop queue fallback:** if that dedicated thread is currently open and owned by Codex Desktop, Codelexa detects the active-writer conflict and falls back to `codex queue`. The queued turn continues even if Alexa's response window expires, and its answer can be retrieved later with “qué respondió Codex”.
- **SDK thread mode:** leave `CODELEXA_DESKTOP_THREAD_ID` empty. Codelexa creates and resumes its own persistent SDK thread per allowed Alexa user.

Codelexa never scrapes the Codex UI and never exposes App Server or OAuth files to the internet. The App Server process is local-only and short-lived for each direct turn. The default voice profile uses `gpt-5.6-luna`, low reasoning effort and the `priority` service tier because it produced the most stable Alexa latency in real tests. Sol/Terra remain configurable.

If Codex takes longer than Alexa's response window, the turn is not discarded. Alexa says that Codex is still thinking and keeps the result in a short-lived local pending-response store. Say **“qué respondió Codex”** a few seconds later to hear the completed answer without repeating the original request.

## Requirements

- Windows 10/11 for the intended worker deployment;
- Node.js 18 or newer and npm;
- the Codex SDK/CLI installed by `npm ci`;
- Codex Desktop for same-visible-thread mode (optional in SDK-only mode);
- a completed local Codex login;
- Amazon Developer account authorized for ASK CLI;
- Cloudflare `cloudflared` for the default automatic HTTPS quick-tunnel launcher.

Alexa cannot call `localhost`. The worker listens on `127.0.0.1:4090` by default, so a public relay must terminate TLS on port `443` and explicitly forward to port `4090` on the Windows machine.

## First setup on Windows

1. Install dependencies:

   ```powershell
   cd C:\path\to\codelexa
   npm ci
   ```

2. Confirm that Codex Desktop/CLI is authenticated with ChatGPT:

   ```powershell
   npx --no-install codex login status
   ```

   Expected: `Logged in using ChatGPT`. If not, run `npx --no-install codex login` as the same Windows user that will run Codelexa.

3. Install Cloudflare Tunnel if it is not already installed:

   ```powershell
   winget install --id Cloudflare.cloudflared --exact --accept-package-agreements --accept-source-agreements
   ```

4. Authorize the pinned ASK CLI once with the Amazon account used by Alexa:

   ```powershell
   npx --yes ask-cli@2.30.7 configure
   ```

5. Run the automatic setup. It discovers the real Alexa `userId` through an ASK simulation, writes the allowlist to the ignored local `.env`, and creates/reuses the Desktop-visible thread:

   ```powershell
   npm run setup:alexa
   ```

   If it created a new chat, restart Codex Desktop once so the sidebar reindexes it. For the lowest voice latency, do not leave `Codelexa - Alexa Voice Chat` selected while Codelexa is running; viewing it is still safe because the queue fallback handles an active Desktop writer.

6. Start everything with one command:

   ```powershell
   npm run start:alexa
   ```

   This starts the local worker, creates a Cloudflare HTTPS tunnel, rejects unusable tunnel candidates, waits for the public health endpoint, updates the development skill manifest in Amazon, waits for the asynchronous manifest update to finish, and then prints `Ready. Say: "Alexa, abre Codex".` Keep that terminal open while using the skill.

See **`INSTALL_ALEXA.md`** for the complete Alexa-app/device instructions and voice phrases.

## ASK CLI deployment

For manual deployment/debugging, configure the pinned ASK CLI once:

```powershell
npx --yes ask-cli@2.30.7 configure
```

Set a public endpoint ending in `/alexa`, then deploy:

```powershell
$env:CODELEXA_PUBLIC_ENDPOINT = "https://your-relay.example.com/alexa"
npm run deploy
```

The normal daily workflow does **not** require manual deployment: `npm run start:alexa` updates only the endpoint automatically when a quick-tunnel URL changes. `npm run deploy` remains available when the manifest or interaction models themselves change.

The checked-in manifest intentionally contains a placeholder endpoint. Never deploy it without setting `CODELEXA_PUBLIC_ENDPOINT`.

## Local tests

```powershell
npm test
npm audit --omit=dev
```

The suite covers:

- Alexa signature/raw-body boundaries;
- skill ID, user allowlist, timestamp, replay and rate limiting;
- persistent thread creation/resume and invalid-thread cleanup;
- global Codex concurrency limits and cancellation;
- OAuth environment isolation;
- voice fallback and SSML/XML safety;
- interaction-model constraints;
- local HTTP → Alexa skill → Codex thread → response E2E.

Run the ASK dialog helper after configuring a skill ID and ASK CLI:

```powershell
$env:ALEXA_SKILL_ID = "amzn1.ask.skill.your-skill-id"
$env:ALEXA_LOCALE = "es-MX"
npm run alexa -- "habla conmigo sobre mi proyecto"
```

The helper is implemented in Node and selects `ask.cmd` on Windows. `scripts/run-dialog.sh` remains available for Bash environments.

## Architecture

```text
Alexa device
    │ signed HTTPS request
    ▼
Trusted HTTPS relay
    │
    ▼
Codelexa gateway
  signature + skill ID + user allowlist
  timestamp + replay + rate limit
    │
    ▼
DailyChatService
  per-user lock + global concurrency limit
    │
    ▼
  Desktop mode: Codex App Server → Codelexa-owned Desktop-visible thread
                ↳ active-writer only: codex queue fallback
  SDK mode:     Codex SDK → local Codex CLI → local OAuth/config/workspace
```

The gateway runs as one local worker process. A startup lock rejects a second copy, which prevents two workers from sending turns to the same persistent Codex thread. The lock is recoverable after a crashed process.

## Security boundaries

- Only the configured Alexa skill ID is accepted.
- Only configured Alexa user IDs are accepted.
- Alexa request signatures and timestamps are verified against the raw body.
- Replayed request IDs are rejected for the process-local TTL.
- Requests are rate-limited per Alexa user.
- Codex receives a small allowlist of process variables; Alexa credentials and common cloud/API tokens are excluded.
- SDK daily chat uses `read-only`, `approvalPolicy: never`, network disabled and web search disabled.
- Desktop direct turns use `read-only`, `approvalPolicy: never` and disabled web search.
- Desktop queue fallback also forces `read-only`, `approval_policy="never"` and disabled web search.
- Voice output caps length, escapes XML-sensitive text and redacts common credentials/private keys.
- The local session store contains user/thread mappings, not OAuth credentials.
- Only one worker process should run for a given `CODEX_HOME`; the startup lock enforces this.

Read-only still permits Codex to inspect files within the configured working directory. Use a repository/workspace that does not contain secrets and keep MCP servers with external side effects disabled for this worker profile.

## Project layout

```text
server/index.js              Alexa skill and local worker entrypoint
server/app.js                Express gateway and request guards
server/signatureVerifier.js  Alexa certificate/signature verification
server/codexClient.js        SDK loading and OAuth environment isolation
server/desktopDirectChat.js  Direct Desktop-visible App Server transport
server/desktopChat.js        Active-writer queue/read fallback
server/dailyChat.js          Persistent threads, locks and concurrency
server/dailyChatHandler.js   Alexa daily-chat/fallback behavior
server/security.js            Metadata, replay and rate-limit guards
scripts/deploy.js             HTTPS validation and ASK deployment
scripts/run-dialog.js         Cross-platform ASK dialog helper
scripts/setup-alexa.js        Alexa user discovery + local configuration
scripts/setup-desktop.js      Desktop-visible thread creation/reuse
scripts/start-alexa.js        Worker + tunnel + automatic Amazon endpoint update
skill-package/                Alexa manifest and interaction models
test/                         Unit, integration and local E2E tests
```

## Troubleshooting

- **`daily_chat.status` is `misconfigured`:** set `ALEXA_SKILL_ID` and `CODELEXA_ALLOWED_ALEXA_USERS`; if `CODELEXA_WORKING_DIRECTORY` is set, confirm that directory exists.
- **`auth_status` is `unverified`:** this is expected with keyring-backed OAuth. Run `npx --no-install codex login status` as the same Windows user that starts the worker.
- **Codex returns `401 Unauthorized`:** run `npx --no-install codex login` again under the same Windows user and `CODEX_HOME` used by the worker.
- **Alexa returns a generic invalid request:** verify the trusted relay preserves the exact request body and both Alexa signature headers.
- **Alexa cannot reach the service:** verify the public HTTPS relay, TLS certificate and forwarding target `127.0.0.1:4090`.
- **`npm run start:alexa` cannot authorize Amazon:** run `npx --yes ask-cli@2.30.7 configure` again.
- **A Cloudflare quick tunnel never becomes reachable:** the launcher automatically tries up to five candidates. If all fail, check firewall/network and run the command again.
- **Desktop reports an active writer conflict:** normally this only means the dedicated chat is open in Codex Desktop. Codelexa automatically switches to the queue fallback; switch Desktop to another chat for faster direct replies.
- **Alexa says Codex is still thinking:** wait a few seconds and say “qué respondió Codex”. The original turn continues in the same thread.
- **A follow-up falls back:** Alexa did not classify the phrase as `DailyChatIntent`; repeat it using a carrier such as “chat about …” or “continue our conversation about …”. Fallback does not invent a transcript because Alexa does not guarantee one in the official request envelope.

## Scope roadmap

- optional named Cloudflare Tunnel/custom hostname for guaranteed long-lived infrastructure instead of auto-rotating quick tunnels;
- physical Echo regression tests in additional locales/devices;
- durable remote jobs only after a separate approval and permissions design.

## License

MIT, see [LICENSE](LICENSE). Codelexa started from an earlier MIT-licensed codebase (copyright 2025 Branch Manager), whose notice is preserved. It is not affiliated with Amazon or OpenAI.
