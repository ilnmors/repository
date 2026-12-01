# Libre WebUI

Archived on 2026-12-01 after a one-day trial; see `docs/archives/README.md` ("Tried and stopped on 2026-12-01"). The paths below point into `docs/archives/`.

Trial beside Open WebUI since 2026-12-01 (team profile): `librewebui.ilnmors.com` (public, through the edge Caddy) and `librewebui.app.ilnmors.internal`. Role: `docs/archives/roles/containers/tasks/librewebui.yaml`, tag `librewebui`.

## Patch

The release image runs unchanged except for the files mounted over it, as with Open WebUI's `loader.js`: `docs/archives/roles/containers/templates/librewebui/patches/openaiCompat.js` over `/app/backend/dist/routes/openaiCompat.js` (`releases.yaml` `patches`, checked by `check-patches.yaml`). Upstream's public `/v1/chat/completions` is text-only by design (it rejects `tool` messages and drops images). The patch lets it accept `tools`, assistant `tool_calls`, `tool` messages and data-URL `image_url` parts, hands them to the provider plugin through the tool wire state the native chat loop already uses, and returns `tool_calls` (non-streaming `message.tool_calls`; streaming `delta.tool_calls`; `finish_reason: "tool_calls"`). Models without a provider plugin (Ollama) answer 400 for these.

The mounted file is the `v0.46.1` source with `v1-tools.patch` (this folder) applied and compiled with the release's lockfile; the unpatched source compiled the same way matches the image's file byte for byte (`c5e5fa87…`). Upstream's `/v1` test suite plus the patch's three added tests pass (9/9). A second patch, `work-recovery.patch` (mounted `workRuntimeService.js`), fixes an upstream start failure: the external worker's startup Work recovery reports one failure whenever the Work runtime is unreachable, even with no Work task on record, so a team deployment without a Docker socket (as upstream's base team profile documents) never starts its worker. With the patch it finishes when there is no task and no runtime. Upstream's `test-work-recovery.mjs` passes with it.

A third patch, `oidc-username.patch` (mounted `simpleOidcOAuth.js`), names new OIDC accounts after `preferred_username` as is; upstream adds an `oidc_` prefix. Collisions still get a numeric suffix, and accounts stay linked by `sub`. Upstream's `test-oidc-provider.mjs` (prefix assertions updated) and `test-oauth-security.mjs` pass (19/19).

When the tag changes: apply the patches to the new tag, run `node --test scripts/test-openai-compat.mjs`, compile the backend, replace the mounted file and update `upstream_sha256`.

A fourth local patch, [client-user-headers.patch](client-user-headers.patch), mounts `toolServerService.js` in web and worker. It forwards the authenticated account's `X-Client-User-Email`, role and ID only to the explicitly pinned internal MCP origin and four domain paths. A Podman bridge secret supplies credentials when the user has not saved a personal connection credential. See [MCP identity setup](settings.md#mcp-identity-and-endpoints) for environment variables, destination restrictions and upgrade checks. This patch includes both TypeScript and exact emitted-JavaScript deltas; it is applied to the pinned image's JS without reformatting the rest of that file.

## Accounts

Sign-in with Authelia only (OIDC, PKCE). The first account on an empty database becomes an active admin, so the owner signs in right after the first deploy. `ENABLE_SIGNUP=false` then blocks new accounts (local or OIDC); linked OIDC accounts keep signing in, and members of Authelia's `admins` group get the admin role on every login (`OIDC_ADMIN_GROUPS`). A new OIDC account later needs registration opened for the moment, or an admin-created account, and starts pending until approved; the group mapping applies after approval.

## Configuration

See [configuration and settings](settings.md) for supported environment variables, deployed values, DB-only settings, Quartermaster capability JSON, fresh-account steps and verification. Environment variables pin infrastructure and policies; feature settings and personal preferences persist in PostgreSQL.

### Connections

- Settings → Connections: Quartermaster as an OpenAI-compatible connection, `http://host.containers.internal:10000/v1/chat/completions`.
- Settings → Tools: the MCP gateway endpoints (`http://host.containers.internal:8090/mcp/<domain>`), bearer auth; the configured shared bridge forwards each signed-in account’s identity, or a saved per-user credential takes precedence. `TOOLS_PRIVATE_NETWORK_ALLOWLIST=host.containers.internal` lets the egress policy reach them.

## Storage

Team profile (Libre WebUI rejects mixed profiles): PostgreSQL `librewebui_db` with pgvector, RustFS bucket `librewebui` (S3, path style), its own Valkey (`valkey_librewebui`, port 6384) for coordination, and the external durable worker `librewebui-worker` (same image, `node ./backend/dist/worker.js`; `librewebui-web` serves the UI). The containers check RustFS, Authelia, Valkey and PostgreSQL with `nc` before they start. `~/containers/librewebui/data` holds only local state such as installed plugin definitions (uid 1001 in the container).
