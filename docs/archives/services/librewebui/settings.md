# Libre WebUI configuration

The deployment pins supported environment variables in the web and worker Quadlets. Features without an environment variable remain in PostgreSQL (`librewebui_db`); restarting or redeploying does not reset them. Libre WebUI has no `ENABLE_PERSISTENT_CONFIG=false` equivalent. Open WebUI variable names do not configure Libre WebUI.

Checked against the running **0.46.1** image and the [v0.46.1 source](https://github.com/libre-webui/libre-webui/tree/v0.46.1). The [upstream environment reference](https://docs.librewebui.org/environment-variables) follows upstream development; check the pinned source before adding variables. UI paths below come from source, not browser acceptance tests.

## Environment configuration

Edit these repository files:

- `ansible/inventory/group_vars/repository/services.yaml`: `librewebui.units.main.ai.default_model` and service endpoints/ports.
- `docs/archives/roles/containers/templates/librewebui/librewebui-web.container.j2`.
- `docs/archives/roles/containers/templates/librewebui/librewebui-worker.container.j2`.
- Secrets stay encrypted in repository secrets and enter the containers as Podman secrets. Never put plaintext keys in templates, documentation or shell history.

The rendered units contain 46 ordinary environment variables for web and 33 for worker, plus secret-backed variables. Runtime paths and Work policies are explicit; the worker uses the same default model, search fallback and tools policy as web.

| Purpose | Variables and deployed values | Scope |
| --- | --- | --- |
| Runtime | `NODE_ENV=production`, `DATA_DIR=/app/backend/data`, `PLUGINS_DIR=/app/backend/data/plugins`, `TZ=Asia/Seoul`, `LOG_LEVEL=info`, `LOG_FORMAT=json` | both |
| HTTP/frontend | `PORT=3001`, `WEBUI_HOST=0.0.0.0`, `SERVE_FRONTEND=true`, `OPEN_BROWSER=false` | web |
| Public URL/proxy | `BASE_URL=https://librewebui.ilnmors.com`; `CORS_ORIGIN` is the same origin, `TRUST_PROXY=2` | URL both; CORS/proxy web |
| TLS | `NODE_EXTRA_CA_CERTS=/etc/ssl/librewebui/ilnmors_root_ca.crt` | both |
| Platform | `LIBRE_PLATFORM_MODE=team`, `JOB_WORKER_MODE=external` | both |
| PostgreSQL | `DATABASE_BACKEND=postgres`, `DATABASE_SSL_MODE=verify-full`, secret-backed `DATABASE_URL` | both |
| Vectors | `VECTOR_STORE_BACKEND=pgvector` | both |
| Valkey | `COORDINATION_BACKEND=redis`, `REDIS_URL=redis://host.containers.internal:6384` | both |
| S3 | `BLOB_STORE_BACKEND=s3`, `S3_ACCESS_KEY_ID=librewebui`, `S3_BUCKET=librewebui`, `S3_REGION=us-east-1`, `S3_ENDPOINT=https://rustfs.ilnmors.com`, `S3_FORCE_PATH_STYLE=true`; secret-backed `S3_SECRET_ACCESS_KEY` | both |
| Account secrets | Secret-backed `JWT_SECRET`, `ENCRYPTION_KEY` | both |
| Registration/SSO | `ENABLE_SIGNUP=false`, Authelia `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID=librewebui`, `OIDC_DISPLAY_NAME=Authelia`, `OIDC_SCOPES=openid profile email groups`, `OIDC_GROUP_CLAIM=groups`, `OIDC_ADMIN_GROUPS=admins`; secret-backed `OIDC_CLIENT_SECRET` | web |
| Default chat model | `DEFAULT_MODEL=qwen3.8-27b` | both |
| Full-document budget | `FULL_DOCUMENT_CONTEXT_MAX_TOKENS=32000` | both |
| Agent integrations | `AGENT_CLI_MODELS_ENABLED=false`, `CODEX_OAUTH_MODELS_ENABLED=false`, `LIBRE_STRANDS_ACCESS=disabled`, `LIBRE_WORK_AGENTS_ACCESS=disabled`, `WORK_AGENT_TOOLCHAIN_VOLUME=off` | both |
| Work status generation | `WORK_STATUS_BLURB_MODEL=0` | both |
| Chat tools | `TOOLS_ACCESS_MODE=all-users`, `TOOLS_PRIVATE_NETWORK_ALLOWLIST=host.containers.internal` | both |
| Local MCP bridge patch | `ILNMORS_MCP_USER_INFO_ORIGIN=http://host.containers.internal:8090`; secret-backed `ILNMORS_MCP_BRIDGE_KEY` | both |
| Search URL fallback | `SEARXNG_URL=http://host.containers.internal:8012` | both |

`DEFAULT_MODEL` fills an empty default-model preference; a saved choice takes precedence. It does not install or activate a provider. `SEARXNG_URL` supplies the URL only when no URL is saved in the database; it does not enable search. This instance already has the same URL saved, so changing the variable alone will not change that saved URL.

`FULL_DOCUMENT_CONTEXT_MAX_TOKENS` limits full-document mode, separately from chat compaction. `WORK_STATUS_BLURB_MODEL=0` disables a Work status-description request; chat title and follow-up generation still need the per-user settings below.

Deploy changed templates with the existing `librewebui` Ansible tag. When applying already rendered units directly as the app user, reload and restart both services:

```sh
systemctl --user daemon-reload
systemctl --user restart librewebui-worker.service librewebui-web.service
systemctl --user is-active librewebui-worker.service librewebui-web.service
```

The 2026-12-01 configuration update rendered repository templates locally and applied only these two units directly. It did not run the full dependency-registering Ansible playbook.

## Scope

- **Instance**: one value for everyone, admin only. Stored as system settings or plugin definitions.
- **Per user**: each account sets its own (preferences, plugin activation, credentials). A new account starts from the defaults, so every user repeats these.

## Order after a fresh database

1. Sign in with Authelia at `/api/auth/oauth/oidc` (the first-run screen offers only a local admin; see README "Accounts").
2. Instance settings below, as that admin.
3. Per-user settings below, for each account.

## Instance settings (admin)

| Open WebUI variable | Libre WebUI setting | Where | Value | Storage key |
| --- | --- | --- | --- | --- |
| `ENABLE_OLLAMA_API=false` | "Ollama provider" off | Settings → Administration → User Management → Access & policies | off | `ollama.enabled` |
| `OPENAI_API_BASE_URL`, `OPENAI_API_KEY=none` | Local server connection, preset "llama-swap" (Quartermaster is llama-swap style) | Chat page while no model is connected → "Local server" card (admin only): pick llama-swap, Server URL, Test connection, Enable provider. Managed afterwards in Settings → Connections → Plugins | Server URL `http://host.containers.internal:10000/v1`, API key empty; existing provider ID `quartermaster` | plugin definition `llama-swap` (endpoint `…/v1/chat/completions`, models from `/v1/models`, at most 50) |
| `ENABLE_WEB_SEARCH`, `SEARXNG_QUERY_URL`, `WEB_SEARCH_RESULT_COUNT=5` | Web search | Settings → Connections → Search | on; URL `http://host.containers.internal:8012` (or environment fallback); 5 results; access all users | `web_search_enabled`, `web_search_url`, `web_search_max_results`, `web_search_access` |
| `ENABLE_CONTEXT_COMPACTION`, `CONTEXT_COMPACTION_TOKEN_THRESHOLD=40000` | Chat compaction | Settings → Administration | on; threshold 40000 | `chat_compaction_enabled`, `chat_compaction_threshold_tokens` |
| `TOOL_SERVER_CONNECTIONS` (four MCP domains) | Tool servers, MCP (Streamable HTTP), bearer auth | Settings → Connections → Tools | `http://host.containers.internal:8090/mcp/pim`, `/knowledge`, `/home`, `/ops` | tool server records |
| `DEFAULT_MODELS` (only chat models in the picker) | Model visibility | Settings → Chat → Models | show only the chat models | `model_visibility` |

Pinned by the container, not set in the UI: tool access for all users (`TOOLS_ACCESS_MODE=all-users`), registration closed (`ENABLE_SIGNUP=false`), agent CLIs, Strands and Codex sign-in off.

## Per-user settings

| Open WebUI variable | Libre WebUI setting | Where | Value | Preference field |
| --- | --- | --- | --- | --- |
| (connection active for the user) | Activate "Quartermaster" | Settings → Connections → Plugins | active | plugin activation |
| `DEFAULT_MODELS` | Default model | Settings → Chat → Defaults | `DEFAULT_MODEL` fills an empty choice; existing account: `qwen3.8-27b` / Quartermaster | `defaultModel`, `defaultProviderType`, `defaultProviderId` |
| `RAG_EMBEDDING_*`, `CHUNK_SIZE`, `CHUNK_OVERLAP` | Embeddings | Settings → Chat → Documents | on; model `bge-m3`; chunk 350, overlap 50 (character lengths in Libre, unlike Open WebUI’s token splitter; not equivalent chunk sizes) | `embeddingSettings` |
| `IMAGE_GENERATION_*`, `IMAGE_EDIT_*` | Image generation and editing | Settings → Speech & images → Images | enable; plugin Quartermaster; default `moody-krea2-mix`, size `1024x1024`; select `moody-krea2-edit` for editing (no separate default-edit preference) | `imageGenSettings` |
| `ENABLE_TITLE_GENERATION=false` | Title generation | Settings → Chat → Generation | off | `titleSettings` |
| `ENABLE_FOLLOW_UP_GENERATION=false` | Follow-up suggestions | Settings → General → Appearance | off | `showFollowUpSuggestions` |
| MCP bearer key (bridge key forwarded with user headers) | Tool server credentials | Settings → Connections → Tools | shared bridge from Podman secret by default; an explicitly saved per-user credential takes precedence | tool server credentials |

## Quartermaster capability definition

Keep only `qwen3.8-27b` in the existing provider’s chat `model_map`. Embeddings and images are separate capabilities, so their models do not become chat choices. In the admin plugin definition editor, or with `PUT /api/plugins/quartermaster`, submit the complete existing definition with the following `capabilities` object merged in. Preserve its endpoint, authentication and other fields. Definition replacement requires admin approval; activate Quartermaster again for each account afterwards.

```json
{
  "embedding": {
    "endpoint": "http://host.containers.internal:10000/v1/embeddings",
    "model_map": [
      "bge-m3"
    ],
    "config": {
      "no_auth_required": true,
      "dimensions": {
        "bge-m3": 1024
      }
    }
  },
  "image": {
    "endpoint": "http://host.containers.internal:10000/v1/images/generations",
    "model_map": [
      "moody-krea2-mix",
      "moody-krea2-edit"
    ],
    "config": {
      "no_auth_required": true,
      "default_size": "1024x1024",
      "supports_n": false,
      "max_n": 1,
      "supports_response_format": true,
      "edit_endpoint": "http://host.containers.internal:10000/v1/images/edits",
      "supports_mask": false,
      "max_reference_images": 1,
      "edit_mime_types": [
        "image/png",
        "image/jpeg",
        "image/webp"
      ]
    }
  }
}
```

`no_auth_required` applies to these local capability routes. Do not add a cloud API key to make them appear. The endpoints call Quartermaster directly.

## MCP identity and endpoints

Use Settings → Connections → Tools, kind MCP (Streamable HTTP), bearer authentication:

| Connection | URL |
| --- | --- |
| `ilnmors-pim` | `http://host.containers.internal:8090/mcp/pim` |
| `ilnmors-knowledge` | `http://host.containers.internal:8090/mcp/knowledge` |
| `ilnmors-home` | `http://host.containers.internal:8090/mcp/home` |
| `ilnmors-ops` | `http://host.containers.internal:8090/mcp/ops` |

The root `http://host.containers.internal:8090` is not an MCP endpoint. The original root connection is retained but disabled; the four domain connections have been registered.

Authentication and identity are distinct:

- The bridge key authenticates the client. Both clients send `X-Client-User-Email`, `X-Client-User-Role` and `X-Client-User-Id` for the signed-in account. Open WebUI also sends `X-Client-User-Name`.
- The gateway accepts **only `X-Client-User-*`** for forwarded identity. There is no `X-OpenWebUI-User-*` alias or fallback. A bridge key with only the old headers is rejected (HTTP 401). Update clients together with the gateway.
- A personal access key (`ilak.…`) carries the owner, role and scopes in its stored record. It does not need identity headers, and they cannot change its identity. File-transfer endpoints retain the check that rejects a conflicting forwarded owner.
- Originally `auth_token` authenticated the shared client and headers supplied user identity. With a production key store, the existing token must be imported as a stored bridge record; an unregistered raw `auth_token` is not a production fallback. `require_user_header=true` remains configured here.

### Libre WebUI bridge integration

Upstream 0.46.1 has no dynamic signed-in-user identity header setting. The local [client-user-headers.patch](client-user-headers.patch) modifies `toolServerService` (the source delta and matching emitted JavaScript delta are both included). `toolServerService.js` is mounted into **both** web and worker; `releases.yaml` checks the pristine image file SHA-256 before deployment.

The two variables below are supplied by this **local patch**, not by upstream:

```text
ILNMORS_MCP_USER_INFO_ORIGIN=http://host.containers.internal:8090
ILNMORS_MCP_BRIDGE_KEY=<Podman secret, never plaintext in this file>
```

Only bearer-authenticated MCP connections with the exact configured origin and path `/mcp/pim`, `/mcp/knowledge`, `/mcp/home` or `/mcp/ops` (optional trailing slash) qualify. Credentials in a URL, query strings, fragments, other ports/hosts, OpenAPI connections and other paths do not qualify. Do not add a trailing slash or path to the origin variable.

For a qualifying connection, the backend loads the actual account by the authenticated user ID. The account must be active and have an email; headers come from that record, not a request body, model output or a fixed email in the environment. Missing email fails closed. The worker uses the task owner's account ID.

An explicitly stored per-user credential takes precedence. When absent, the server uses the shared Podman bridge secret; the connection is reported as credential-ready. Ordinary users therefore do not need to copy the shared bridge key into their accounts. The gateway applies the forwarded user's role and service credentials; `/mcp/ops` remains admin-only.

Ansible registers `LIBREWEBUI_MCP_BRIDGE_KEY` from the existing encrypted `secrets.mcp.openwebui_api_key` (falling back to the imported `secrets.mcp.auth_token`) when this host runs MCP. The Quadlets expose it as `ILNMORS_MCP_BRIDGE_KEY`. This is key reuse, not plaintext duplication in the repository. The direct deployment reused the already stored bridge credential through an in-memory pipe and did not print or write it to a workspace file.

After changing server connection or identity settings, refresh each inventory in Settings → Connections → Tools. On 2026-12-01 all four inventories were refreshed successfully and each listed four compact tools. A read-only `mcp_health_check` call passed. Readiness of an individual downstream service still depends on that user's service credentials.

### Open WebUI sender

Open WebUI 0.13.5 already supports configurable header names; a source patch is unnecessary. Its Quadlet sets:

```text
ENABLE_FORWARD_USER_INFO_HEADERS=true
FORWARD_USER_INFO_HEADER_USER_NAME=X-Client-User-Name
FORWARD_USER_INFO_HEADER_USER_ID=X-Client-User-Id
FORWARD_USER_INFO_HEADER_USER_EMAIL=X-Client-User-Email
FORWARD_USER_INFO_HEADER_USER_ROLE=X-Client-User-Role
FORWARD_USER_INFO_HEADER_JWT=X-Client-User-Jwt
```

The JWT header name is pinned for consistency; signed-JWT forwarding is not enabled. Existing bearer connections remain in use. The live header factory was checked with a fixture account and the configured environment, without reading account data.

## Remaining migration differences

- Video generation is not configured. Libre’s team worker requires a provider guarantee of idempotent video submission; the current Quartermaster adapter has no such guarantee. A `video` capability alone is insufficient. Do not declare `supports_idempotency=true` without implementing it in the adapter.
- Tag generation, autocomplete generation and memory background review have no matching operator setting identified in 0.46.1.
- Existing Open WebUI chats, accounts, client API keys and client URLs have not been migrated. The original service remains available.

## Applied state and verification

On 2026-12-01 the owner account was configured with BGE-M3 embeddings, image generation/editing capability, title generation off and follow-up suggestions off. Instance settings have Ollama off, search enabled for all users with 5 results, and compaction enabled at 40000 tokens, retaining 8 recent messages. Other personal preferences were preserved. New accounts must still activate Quartermaster and set their per-user embedding/image/title/follow-up preferences.

Verified after restarting both services:

- Web and worker active; `/health/live` and `/health/ready` return HTTP 200. Required database, schema, storage, coordination, plugin invalidation and durable-job checks pass.
- A request through Libre’s Quartermaster plugin returns a chat response.
- A request through Libre’s embedding plugin returns one finite 1024-dimensional BGE-M3 vector.
- A search through Libre returns 5 results.
- Both image models are advertised with an edit endpoint. A real generation request timed out after 300 seconds; the chained edit test was therefore skipped. Image generation/editing is configured but not accepted as working.
- MCP: all four domain inventories contain 4 tools, the forwarded email matches the signed-in account, a read-only health tool call passes, and old identity headers alone receive HTTP 401. Libre sender boundary checks pass (22 assertions); the MCP source suite passes (410 tests).

Readiness check from this console (no credentials):

```sh
ssh -F ~/.ssh/config app 'podman exec librewebui-web node --input-type=module -e '\''const r=await fetch("http://127.0.0.1:3001/health/ready");console.log(r.status,await r.text());if(!r.ok)process.exit(1)'\'''
```

The explicit SSH config avoids this console’s current system-wide SSH configuration permission error. Do not dump container environments or inspect Podman secrets when checking non-secret variables.
