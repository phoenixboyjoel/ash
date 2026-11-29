# ASH

Automated Studio Helper is a private, single-owner organizer and desktop assistant. The Mac mini serves the studio and shared memory. The Windows app connects over LAN and provides access to PC tools.

This source snapshot includes the web app, desktop app, scripts, tests, assets and build configuration. The desktop package is version 0.1.34. The root web package is version 0.1.0.

On the automatic-routing branch, a confirmed usage limit can switch a task once between the native Codex and Claude subscriptions. Chat records the switch and the scorecard attributes the work to the worker that performed it. Missing authentication, ambiguous transport failures and an unavailable local model stop the affected dispatch. Paid APIs, gateways and other providers are prohibited.

## Development

Install dependencies with `npm ci`. Copy `.env.example` to `.env.local` and supply your own local settings. Run `npm run dev` for the web app at http://127.0.0.1:3047. Use `npm run build`, `npm run check` and `npm test` to verify it. For desktop development, run `npm --prefix desktop ci` and `npm --prefix desktop test`. The Windows packaging command is `npm run desktop:package`.

Two test suites use separate self-signed certificates for a mock Mac gateway and a mock PC worker. On a fresh clone, create an empty `tests/fixtures/ash-lan-tls` directory and run these commands inside it with OpenSSL. The generated pairs are local test files.

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=ash-local-core" -addext "subjectAltName=DNS:ash-local-core" -addext "basicConstraints=critical,CA:TRUE" -keyout gateway.key -out gateway.crt
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=ash-pc-worker" -addext "subjectAltName=DNS:ash-pc-worker" -addext "basicConstraints=critical,CA:TRUE" -keyout worker.key -out worker.crt
```

## Scope of the backup

Git preserves the source revision. Funding notes, operational documents, account credentials, databases, shared memory and machine-specific settings stay on their respective systems. Recovering a running installation also requires its separate data backup and credentials. In Joel's existing workspace the full local setup notes are in `docs/local-workspace-readme.md`.
