# openwebui

| Item | Value |
| --- | --- |
| Host | app (8002) |
| Version (2026-11-26) | v0.13.5 |

## Notes

- Backend is [quartermaster](../quartermaster/README.md): `qwen4-35b-a3b` (chat, default, Q8_0, 512k context), `bge-m3` (embeddings), `moody-krea2-mix` (images), `moody-krea2-edit` (image edits), and `wan2.2-enhanced-i2v` (video). `OPENAI_API_CONFIGS` lists only chat models in the model picker.
- API keys are enabled for service clients (Sure, OpenCode, Continue, etc.) with `ENABLE_API_KEYS_ENDPOINT_RESTRICTIONS=true`. Every key (including admin keys) is limited to `/api/chat/completions`, `/api/v1/chat/completions`, `/api/models`, `/api/embeddings`, and `/api/v1/videos/config/update` (admin-only, used by `video-connection.py`); chats, files, users, and settings stay out of reach.
- Reset on 2026-11-15: the database was dropped and recreated (with the `vector` extension), and the data directory and the `open-webui` bucket were emptied. Accounts are created again on the first Authelia login.
- Models cannot create or save skills and memories on their own: `DEFAULT_MODEL_METADATA` sets `builtinTools.user_input`, `builtinTools.skills`, and `builtinTools.memory` to `false`, and `ENABLE_MEMORY_BACKGROUND_REVIEW=false`. Skills and memories added by the user still apply (attached skills are inlined into the system prompt, memories into the system context). Model presets created later need the same `builtinTools` values.
- Tool defaults and context: `image_generation` and `video_generation` are on by default in every chat with `function_calling: native`. Web search ([searxng](../searxng/README.md), 5 results, `WEB_FETCH_MAX_CONTENT_LENGTH=20000`) and the code interpreter stay available on demand. Context compaction (`CONTEXT_COMPACTION_TOKEN_THRESHOLD=40000`) keeps long chats inside the 64k context; background LLM tasks (title, tags, follow-up, autocomplete) and community sharing are disabled.
- Images leave `IMAGE_SIZE` empty so each model's defaults in [quartermaster](../quartermaster/README.md) (1024×1024) apply, and `ENABLE_IMAGE_EDIT=true` points OpenAI image editing at `moody-krea2-edit` (`/v1/images/edits`). `ansible/roles/containers/templates/openwebui/bootstrap/sync-functions.py` runs via `ExecStartPost` on every start to register the Ansible-managed Global Filters and remove retired ones; there is none since 2026-11-30, when the Qwen-Image-2.1 prompt guide (`qwen_image_2_1_guide`) was retired with that model. Video connects to Quartermaster's `/v1/videos` adapter (port 8013) via `ansible/roles/containers/templates/openwebui/bootstrap/video-connection.py` on start (`VIDEO_GENERATION_TIMEOUT=10800`).
- Files are stored in RustFS (`open-webui` bucket); vectors in PostgreSQL (`pgvector`, max vector length 1024, token chunking 350/50).
- Library (2026-11-23): `/library/` is a files gallery (`ansible/roles/containers/templates/openwebui/library/index.html`, mounted read-only into `/app/build/library`), so Open WebUI serves it under its own login; without a valid token it sends the browser to `/auth?redirect=/library/`. It has a left sidebar (search, folders, type filter, summary) and opens on the folder overview, not on the files; clicking a file opens a viewer with its details and actions. Folders are the page's own: they live in the user's settings under the top-level key `library` (`{"folders": [...], "map": {"<file id>": "<folder id>"}}`), which Open WebUI does not read; new files are in "Unsorted". Renames and deletes go through Open WebUI's file API, so the database and the bucket stay in step. `loader.js` replaces the empty `/static/loader.js` hook (mounted over `/app/build/static/loader.js`, copied to the static folder at start) and adds a Library row below Workspace in the sidebar's user menu. The deploy stops when the image's `loader.js` is no longer the empty hook (`releases.yaml` `openwebui.patches`, `ansible/roles/containers/tasks/check-patches.yaml`); check that `/library/` still loads after an Open WebUI upgrade.

## Login

`ENABLE_LOGIN_FORM=false`, `ENABLE_PASSWORD_AUTH=false`, `ENABLE_SIGNUP=false`, `OAUTH_AUTO_REDIRECT=false` (Authelia OIDC).

## MCP identity headers

The Quadlet keeps `ENABLE_FORWARD_USER_INFO_HEADERS=true` and sets `FORWARD_USER_INFO_HEADER_USER_NAME`, `_USER_ID`, `_USER_EMAIL` and `_USER_ROLE` to `X-Client-User-Name`, `X-Client-User-Id`, `X-Client-User-Email` and `X-Client-User-Role`. `FORWARD_USER_INFO_HEADER_JWT=X-Client-User-Jwt` pins that optional name without enabling JWT forwarding. These are supported v0.13.5 environment variables, so no Open WebUI source patch is needed.

MCP accepts only the new names, with no old-header compatibility. The existing stored bridge key authenticates Open WebUI and these headers identify the actual signed-in user. Restart the client and gateway together when applying this change. The file-transfer companion and CLI in the MCP source tree also use `X-Client-User-*`; update any separately installed copies before using them with this receiver.
