# MCP gateway

The gateway source is maintained in `ilnmors/mcp`. Ansible builds the source tag selected in `ansible/inventory/group_vars/repository/releases.yaml`; changing the inventory version does not publish that tag. The selected release is 0.4.1 (source tag `v0.4.1`); the tag must be published before a normal deployment.

## Agent access keys

The OIDC self-service UI issues personal access keys with domain and read/write scopes. The full key is shown once; the gateway stores a digest and supports revocation and expiry. The internal MCP listener remains on port 8090. The public UI listener on 8091 does not expose MCP routes.

Open WebUI must use an admin-issued **bridge** key, which permits forwarded user identity, rather than a personal key. Set the issued bridge key as encrypted `secrets.mcp.openwebui_api_key`; Ansible prefers it for all four Open WebUI MCP connections. When it is absent, the legacy `secrets.mcp.auth_token` bridge remains the migration fallback. Keep the two values different. Do not replace `auth_token` with the issued key: doing so would defeat revocation and scope checks through the legacy authentication path. Do not put a key in public docs or Git plaintext.

A successful gateway update does not by itself issue or install the bridge key. Issue it through the authenticated UI and store it through the existing encrypted secrets workflow. Role changes require revoking/reissuing personal keys because role is captured at issuance.

## Monitoring tools

Prometheus snapshot/delete/clean tools require a separately enabled `--web.enable-admin-api` backend and an MCP write scope. The gateway update does not enable that backend flag. Loki log queries, including free LogQL, always add exclusions for private AI streams. The VM remains the internal service trust boundary.

## Verification and delivery

The 0.3.0 work has local protocol/mock checks, wheel packaging, JavaScript syntax validation and app playbook syntax validation. These are not live service acceptance checks. Publish the source tag, deploy through the existing Ansible MCP path, then verify key issuance/revocation and read discovery against the deployed services. Do not use real finance entries, posts, photos or metrics as disposable write-test data.

ChatGPT's future external MCP connection requires a separate OAuth/public-routing design. Issuing a static agent key does not establish that connection.

## Direct-build trial

The user authorized running uncommitted local source on app without publishing a tag. The initial direct trial used `ilnmors.internal/app/mcp:0.3.0-local-0774fb58fb5b`; the published-tag Ansible path remains unreconciled. The new image includes `ilnmors-mcp-healthcheck`, and the live Quadlet plus template use that quote-free command. The original 0.2.3 image and exact Quadlet are retained on app; task reports record the current rollback location and verification evidence. No production service data was used for mutation tests.

## Compact model catalog

The live direct build uses compact discovery (ILNMORS_MCP_COMPACT_TOOLS=1) so the four endpoints advertise sixteen initial tools instead of189. Existing service capabilities are discovered on demand; scoped read/write routers preserve target permissions. The initial compact rollout reduced installed OpenWebUI MCP client function JSON from98577 to7234characters; later versions also carry bootstrap instructions and search metadata. The model context setting was not increased. Current image and rollback evidence are in the compact-catalog task report.

## Connection probes

BookStack uses GET /api/books?count=1 for credential checks; its search endpoint requires query and is not a query-free ping. The current direct trial runs0.3.0-local-4b6b70f89fe6. OxiCloud uses read-only PROPFIND Depth0;207Multi-Status is normal, and the current inner resource/property status was200. The task health report records authenticated before/after results without response data or credentials.

## File transfers and model guidance

The0.3.0 source provides authenticated raw-byte OxiCloud transfers, a streaming CLI and an Open WebUI Workspace Tool for real chat attachments. The Workspace Tool is installed/configured separately and reuses an accessible PIM connection; selecting PIM alone does not select that tool. Setup: [file transfer](https://github.com/ilnmors/mcp/blob/v0.3.0/docs/file-transfer.md).

MCP initialize supplies model-facing usage instructions; Open WebUI forwards them to system context. Discovery supports bilingual service/resource/action terms, singular/plural and compatible canonical aliases. Search returns scope-visible service counts and read/write filters independently of partial results. Auth/permission errors carry terminal stop guidance. See [agent usage](https://github.com/ilnmors/mcp/blob/v0.3.0/docs/agent-usage.md).

Latest source verification:272tests passed. Direct app verification includes actual2MiB OxiCloud/CLI/OpenWebUI roundtrips, scoped-key checks and metadata-only discovery queries. This does not claim every production mutation was executed. Other services' media/attachment coverage remains limited as documented in the source.

## 0.4.0

0.4.0 renames tools to `<service>_<resource>[_<qualifier>]_<action>` with no aliases (clients rediscover through `tools_search`), adds generic raw-byte transfer routes `/mcp/<domain>/transfer/<service>/<kind>` for attachments, images, media and exports across services, and adds Readur (knowledge domain, per-user personal API key `readur_pat_…` stored in the self-service UI). The template points Readur at its app host port. Compact discovery is unchanged: four initial tools per endpoint. See [release notes](https://github.com/ilnmors/mcp/blob/v0.4.0/docs/release-v0.4.0.md) and the [developer guide](https://github.com/ilnmors/mcp/blob/v0.4.0/docs/developer-guide.md).

## 0.4.1: stored keys only

From 0.4.1, with the database configured the gateway accepts only stored access-key records; `secrets.mcp.auth_token` alone no longer authenticates. The value Open WebUI already uses (`secrets.mcp.auth_token`, as `openwebui_api_key` is unset) was imported on 2026-12-01 as a bridge record (`imported-…`, owner il, all four domains, read and write), so Open WebUI needs no change. To move Open WebUI to a newly issued bridge key, issue it in the UI, store it as `secrets.mcp.openwebui_api_key`, re-run the Open WebUI play and revoke the imported record. Other existing values are imported in the container with `ilnmors-mcp-import-key` (key on stdin).

## Client identity header change (local source delta)

Forwarded identity uses only `X-Client-User-Email`, `X-Client-User-Role`, `X-Client-User-Name` and `X-Client-User-Id`. Old Open WebUI header names are not accepted. Bridge keys authenticate the trusted client; the client must supply its signed-in user's identity. Personal access keys continue using their stored owner and role. Open WebUI sends the new names through supported environment variables (`docs/services/openwebui/README.md`). The Libre WebUI trial sent them through a local patch; it is archived in `docs/archives/services/librewebui/`.

The source tree now contains this change in commit `0f04d1b` (created by a concurrent session during this work); the selected source tag remains `v0.4.1` and does not include it. `build/client-user-headers.py` applies the exact header-name delta to the pinned v0.4.1 package during an Ansible build and stops if the expected old source locations change. The five modified runtime modules were compared byte-for-byte with the tested source tree. Update/remove that build transform when explicitly publishing and selecting a source release that includes the change.

The direct 2026-12-01 deployment uses `localhost/mcp:0.4.1-client-user-headers`, built without network from the existing `ilnmors.internal/app/mcp:0.4.1` image plus this transform. The live Quadlet selects that local candidate. Ansible's normal build path remains `ilnmors.internal/app/mcp:0.4.1` with the same transform; running the full role will restore that configured image name. This deployment session performed no source commit, tag, push or image publication.
