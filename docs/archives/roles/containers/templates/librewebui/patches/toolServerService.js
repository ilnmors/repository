/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at:
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
/**
 * Registered external tool servers (TOOL-02/TOOL-03). Registration is
 * administrator-only; the server's OpenAPI specification or MCP tool list is
 * fetched once and pinned with a digest, so the executable surface cannot
 * drift without an explicit administrator refresh. Availability is scoped
 * per server: admins-only, all users, or grant-based through the common
 * resource-grant model. Per-user credentials are encrypted with additional
 * authenticated data binding them to the exact user and server identity.
 */
import { createHash, randomUUID } from 'node:crypto';
import { getPersistence } from '../persistence/index.js';
import { MAX_TOOL_SERVERS, MAX_TOOL_SERVER_DESCRIPTION_LENGTH, MAX_TOOL_SERVER_NAME_LENGTH, MAX_TOOL_SERVER_SECRET_LENGTH, MAX_TOOL_SERVER_SPEC_BYTES, MAX_TOOL_SERVER_TOOLS, ResourcePolicyError, } from '../utils/resourceLimits.js';
import { secureToolRequest, validateToolServerUrl, } from '../utils/toolEgress.js';
import { encryptionService } from './encryptionService.js';
import { authorize } from './authorizationService.js';
import { deleteGrantsForResource } from './resourceGrantService.js';
import { recordAuditEvent } from './securityAuditService.js';
import { isMcpAuthError, mcpInitialize, mcpListTools, } from './mcpClientService.js';
import { configureServerOAuth, deleteOAuthConfig, loadOAuthConfig, parseOAuthTokens, refreshAccessToken, serializeOAuthTokens, tokensAreFresh, } from './mcpOAuthService.js';
import { parseOpenApiSpec } from './openApiToolService.js';
const DEFAULT_TIMEOUT_MS = 30000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 120000;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES_CEILING = 4 * 1024 * 1024;
const SERVER_KINDS = ['openapi', 'mcp'];
const AUTH_MODES = [
    'none',
    'bearer',
    'header',
    'oauth',
];
const ACCESS_MODES = [
    'admins-only',
    'all-users',
    'granted',
];
const resources = () => getPersistence(encryptionService).repositories.resources;
const credentialAad = (serverId, userId) => Buffer.from(`tool-server-credential\0${serverId}\0${userId}`, 'utf-8');
/**
 * `auth_mode` carries a CHECK constraint written before interactive OAuth
 * existed, and the schema is owned by a migration in flight. An OAuth
 * server is therefore stored as a bearer server whose header column holds
 * this marker: the pair *is* the fourth mode. Nothing else ever writes it,
 * and it is translated away at both edges, so callers only ever see
 * `authMode: 'oauth'`.
 */
const OAUTH_AUTH_HEADER_MARKER = '__libre_mcp_oauth__';
const storedAuthMode = (mode) => mode === 'oauth' ? 'bearer' : mode;
const storedAuthHeader = (mode, header) => {
    if (mode === 'oauth')
        return OAUTH_AUTH_HEADER_MARKER;
    return mode === 'header' ? (header ?? null) : null;
};
const readAuthMode = (row) => row.auth_mode === 'bearer' && row.auth_header === OAUTH_AUTH_HEADER_MARKER
    ? 'oauth'
    : row.auth_mode;
export const mapToolServerRow = (row) => ({
    id: row.id,
    name: encryptionService.decrypt(row.name),
    ...(row.description
        ? { description: encryptionService.decrypt(row.description) }
        : {}),
    kind: row.kind,
    baseUrl: encryptionService.decrypt(row.base_url),
    ...(row.spec_digest ? { specDigest: row.spec_digest } : {}),
    specRevision: row.spec_revision,
    authMode: readAuthMode(row),
    ...(row.auth_header && row.auth_header !== OAUTH_AUTH_HEADER_MARKER
        ? { authHeader: row.auth_header }
        : {}),
    accessMode: row.access_mode,
    enabled: row.enabled === 1,
    timeoutMs: row.timeout_ms,
    maxResponseBytes: row.max_response_bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ownerUserId: row.user_id,
});
export const mapToolRow = (row) => ({
    name: row.name,
    ...(row.description
        ? { description: encryptionService.decrypt(row.description) }
        : {}),
    ...(row.params_schema
        ? {
            paramsSchema: JSON.parse(encryptionService.decrypt(row.params_schema)),
        }
        : {}),
    sideEffect: row.side_effect === 1,
    enabled: row.enabled === 1,
    ...(row.detail
        ? {
            detail: JSON.parse(encryptionService.decrypt(row.detail)),
        }
        : {}),
});
const validateInput = (input) => {
    if (!input.name?.trim() || input.name.length > MAX_TOOL_SERVER_NAME_LENGTH) {
        throw new ResourcePolicyError('Invalid tool server name', 400);
    }
    if (input.description !== undefined &&
        input.description.length > MAX_TOOL_SERVER_DESCRIPTION_LENGTH) {
        throw new ResourcePolicyError('Tool server description is too long', 400);
    }
    if (!SERVER_KINDS.includes(input.kind)) {
        throw new ResourcePolicyError('Invalid tool server kind', 400);
    }
    if (!AUTH_MODES.includes(input.authMode)) {
        throw new ResourcePolicyError('Invalid tool server auth mode', 400);
    }
    if (!ACCESS_MODES.includes(input.accessMode)) {
        throw new ResourcePolicyError('Invalid tool server access mode', 400);
    }
    if (input.authMode === 'header' &&
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(input.authHeader ?? '')) {
        throw new ResourcePolicyError('A header auth mode requires a valid header name', 400);
    }
    if (input.authMode === 'oauth' && input.kind !== 'mcp') {
        throw new ResourcePolicyError('Interactive OAuth is available for MCP servers only', 400);
    }
    validateToolServerUrl(input.baseUrl);
    if (input.specUrl !== undefined)
        validateToolServerUrl(input.specUrl);
};
/**
 * Raised when a server's own credential is missing or spent and only the
 * person can fix it, by connecting the server again.
 */
export class ToolReauthRequiredError extends ResourcePolicyError {
    constructor(message) {
        super(message, 400);
        this.name = 'ToolReauthRequiredError';
    }
}
const clampTimeout = (value) => Math.min(Math.max(Math.trunc(value ?? DEFAULT_TIMEOUT_MS), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
const clampResponseBytes = (value) => Math.min(Math.max(Math.trunc(value ?? DEFAULT_MAX_RESPONSE_BYTES), 1024), MAX_RESPONSE_BYTES_CEILING);
const specEnvelope = (sourceUrl, document) => JSON.stringify({ sourceUrl, document });
const readSpecEnvelope = (encrypted) => {
    if (!encrypted)
        return null;
    try {
        const parsed = JSON.parse(encryptionService.decrypt(encrypted));
        return typeof parsed?.sourceUrl === 'string' ? parsed : null;
    }
    catch {
        return null;
    }
};
/** Fetch and pin the server's tool inventory (OpenAPI spec or MCP list). */
const pinInventory = async (input, timeoutMs, headers = {}) => {
    if (input.kind === 'openapi') {
        const response = await secureToolRequest({
            url: input.specUrl ?? input.baseUrl,
            method: 'GET',
            headers: { Accept: 'application/json' },
            timeoutMs,
            maxResponseBytes: MAX_TOOL_SERVER_SPEC_BYTES,
        });
        if (response.status >= 400 || response.truncated) {
            throw new ResourcePolicyError('The OpenAPI specification could not be fetched', 400);
        }
        let parsed;
        try {
            parsed = JSON.parse(response.bodyText);
        }
        catch {
            throw new ResourcePolicyError('The OpenAPI specification is not valid JSON', 400);
        }
        const { tools } = parseOpenApiSpec(parsed, MAX_TOOL_SERVER_TOOLS);
        const specJson = JSON.stringify(parsed);
        return {
            specJson,
            digest: createHash('sha256').update(specJson).digest('hex'),
            tools,
        };
    }
    const endpoint = {
        url: input.baseUrl,
        headers,
        timeoutMs,
        maxResponseBytes: MAX_TOOL_SERVER_SPEC_BYTES,
    };
    let descriptors;
    try {
        const session = await mcpInitialize(endpoint);
        descriptors = await mcpListTools(endpoint, session);
    }
    catch (error) {
        // A server that gates its tool list behind a sign-in is still worth
        // registering: the inventory is pinned once the first person connects.
        if (!isMcpAuthError(error))
            throw error;
        return {
            specJson: '[]',
            digest: createHash('sha256').update('[]').digest('hex'),
            tools: [],
            needsAuth: true,
            ...(error.wwwAuthenticate
                ? { authChallenge: error.wwwAuthenticate }
                : {}),
        };
    }
    if (descriptors.length === 0) {
        throw new ResourcePolicyError('The MCP server exposes no tools', 400);
    }
    const tools = descriptors
        .slice(0, MAX_TOOL_SERVER_TOOLS)
        .map(descriptor => ({
        name: descriptor.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64),
        ...(descriptor.description
            ? { description: descriptor.description.slice(0, 1024) }
            : {}),
        ...(descriptor.inputSchema
            ? { paramsSchema: descriptor.inputSchema }
            : {}),
        sideEffect: descriptor.readOnlyHint !== true,
        enabled: true,
    }));
    const specJson = JSON.stringify(descriptors);
    return {
        specJson,
        digest: createHash('sha256').update(specJson).digest('hex'),
        tools,
    };
};
const toolRows = (serverId, tools, now) => tools.map(tool => ({
    id: randomUUID(),
    server_id: serverId,
    name: tool.name,
    description: tool.description
        ? encryptionService.encrypt(tool.description)
        : null,
    params_schema: tool.paramsSchema
        ? encryptionService.encrypt(JSON.stringify(tool.paramsSchema))
        : null,
    detail: tool.detail
        ? encryptionService.encrypt(JSON.stringify(tool.detail))
        : null,
    side_effect: tool.sideEffect ? 1 : 0,
    enabled: tool.enabled ? 1 : 0,
    created_at: now,
    updated_at: now,
}));
export async function registerToolServer(adminUserId, input) {
    validateInput(input);
    const timeoutMs = clampTimeout(input.timeoutMs);
    const inventory = await pinInventory(input, timeoutMs);
    const now = Date.now();
    const serverId = randomUUID();
    if (input.authMode === 'oauth') {
        // Discovery (and registration) must succeed before the server is
        // stored: a half-configured OAuth server has nothing to connect to.
        await configureServerOAuth({
            serverId,
            baseUrl: input.baseUrl,
            serverName: input.name.trim(),
            ...(inventory.authChallenge
                ? { challenge: inventory.authChallenge }
                : {}),
            ...(input.oauthClientId ? { clientId: input.oauthClientId } : {}),
            ...(input.oauthClientSecret
                ? { clientSecret: input.oauthClientSecret }
                : {}),
            timeoutMs,
        });
    }
    const record = {
        id: serverId,
        user_id: adminUserId,
        name: encryptionService.encrypt(input.name.trim()),
        description: input.description
            ? encryptionService.encrypt(input.description)
            : null,
        kind: input.kind,
        base_url: encryptionService.encrypt(input.baseUrl),
        spec: encryptionService.encrypt(specEnvelope(input.specUrl ?? input.baseUrl, inventory.specJson)),
        spec_digest: inventory.digest,
        spec_revision: 1,
        auth_mode: storedAuthMode(input.authMode),
        auth_header: storedAuthHeader(input.authMode, input.authHeader),
        access_mode: input.accessMode,
        enabled: input.enabled === false ? 0 : 1,
        timeout_ms: timeoutMs,
        max_response_bytes: clampResponseBytes(input.maxResponseBytes),
        created_at: now,
        updated_at: now,
    };
    try {
        await resources().toolServers.replaceWithLimit(record, MAX_TOOL_SERVERS);
    }
    catch (error) {
        if (error instanceof Error &&
            error.name === 'PersistenceResourceLimitError') {
            throw new ResourcePolicyError(`This instance may register at most ${MAX_TOOL_SERVERS} tool servers`, 409);
        }
        throw error;
    }
    await resources().toolServerTools.replaceAllForServer(record.id, toolRows(record.id, inventory.tools, now));
    recordAuditEvent({
        action: 'tool-server.register',
        result: 'success',
        actorUserId: adminUserId,
        targetType: 'tool-server',
        targetId: record.id,
        details: {
            kind: input.kind,
            digest: inventory.digest,
            ...(inventory.needsAuth ? { needsAuth: true } : {}),
        },
    });
    return mapToolServerRow(record);
}
/** Update mutable policy fields. The destination and pinned spec never change here. */
export async function updateToolServer(adminUserId, serverId, update) {
    const existing = await resources().toolServers.findById(serverId);
    if (!existing)
        return null;
    const merged = { ...existing };
    if (update.name !== undefined) {
        if (!update.name.trim() ||
            update.name.length > MAX_TOOL_SERVER_NAME_LENGTH) {
            throw new ResourcePolicyError('Invalid tool server name', 400);
        }
        merged.name = encryptionService.encrypt(update.name.trim());
    }
    if (update.description !== undefined) {
        if (update.description !== null &&
            update.description.length > MAX_TOOL_SERVER_DESCRIPTION_LENGTH) {
            throw new ResourcePolicyError('Tool server description is too long', 400);
        }
        merged.description = update.description
            ? encryptionService.encrypt(update.description)
            : null;
    }
    if (update.authMode !== undefined) {
        if (!AUTH_MODES.includes(update.authMode)) {
            throw new ResourcePolicyError('Invalid tool server auth mode', 400);
        }
        merged.auth_mode = storedAuthMode(update.authMode);
        merged.auth_header = storedAuthHeader(update.authMode, update.authHeader ?? existing.auth_header ?? undefined);
    }
    else if (update.authHeader !== undefined) {
        // Never let an update overwrite the OAuth marker with a header name.
        if (merged.auth_header !== OAUTH_AUTH_HEADER_MARKER) {
            merged.auth_header = update.authHeader;
        }
    }
    if (merged.auth_mode === 'header' &&
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(merged.auth_header ?? '')) {
        throw new ResourcePolicyError('A header auth mode requires a valid header name', 400);
    }
    if (update.accessMode !== undefined) {
        if (!ACCESS_MODES.includes(update.accessMode)) {
            throw new ResourcePolicyError('Invalid tool server access mode', 400);
        }
        merged.access_mode = update.accessMode;
    }
    if (update.enabled !== undefined)
        merged.enabled = update.enabled ? 1 : 0;
    if (update.timeoutMs !== undefined) {
        merged.timeout_ms = clampTimeout(update.timeoutMs);
    }
    if (update.maxResponseBytes !== undefined) {
        merged.max_response_bytes = clampResponseBytes(update.maxResponseBytes);
    }
    merged.updated_at = Date.now();
    await resources().toolServers.replaceWithLimit(merged, MAX_TOOL_SERVERS);
    recordAuditEvent({
        action: 'tool-server.update',
        result: 'success',
        actorUserId: adminUserId,
        targetType: 'tool-server',
        targetId: serverId,
    });
    return mapToolServerRow(merged);
}
/** Re-fetch the inventory; a changed digest advances the pinned revision. */
export async function refreshToolServer(adminUserId, serverId) {
    const existing = await resources().toolServers.findById(serverId);
    if (!existing)
        return null;
    const server = mapToolServerRow(existing);
    const storedEnvelope = readSpecEnvelope(existing.spec);
    const inventory = await pinInventory({
        kind: server.kind,
        baseUrl: server.baseUrl,
        ...(storedEnvelope ? { specUrl: storedEnvelope.sourceUrl } : {}),
    }, server.timeoutMs, await bestEffortAuthHeaders(adminUserId, server));
    const now = Date.now();
    const changed = inventory.digest !== existing.spec_digest;
    const merged = {
        ...existing,
        spec: encryptionService.encrypt(specEnvelope(storedEnvelope?.sourceUrl ?? server.baseUrl, inventory.specJson)),
        spec_digest: inventory.digest,
        spec_revision: changed
            ? existing.spec_revision + 1
            : existing.spec_revision,
        updated_at: now,
    };
    await resources().toolServers.replaceWithLimit(merged, MAX_TOOL_SERVERS);
    await resources().toolServerTools.replaceAllForServer(serverId, toolRows(serverId, inventory.tools, now));
    recordAuditEvent({
        action: 'tool-server.refresh',
        result: 'success',
        actorUserId: adminUserId,
        targetType: 'tool-server',
        targetId: serverId,
        details: { digest: inventory.digest, changed },
    });
    return mapToolServerRow(merged);
}
export async function deleteToolServer(adminUserId, serverId) {
    const deleted = await resources().toolServers.delete(serverId);
    if (deleted) {
        await deleteGrantsForResource('tool-server', serverId);
        await deleteOAuthConfig(serverId);
        recordAuditEvent({
            action: 'tool-server.delete',
            result: 'success',
            actorUserId: adminUserId,
            targetType: 'tool-server',
            targetId: serverId,
        });
    }
    return deleted;
}
export async function getToolServer(serverId) {
    const row = await resources().toolServers.findById(serverId);
    return row ? mapToolServerRow(row) : null;
}
export async function listToolServers() {
    const rows = await resources().toolServers.list(MAX_TOOL_SERVERS);
    return rows.map(mapToolServerRow);
}
export async function listServerTools(serverId) {
    const rows = await resources().toolServerTools.listByServer(serverId);
    return rows.map(mapToolRow);
}
export async function overrideServerTool(adminUserId, serverId, toolName, overrides) {
    const row = await resources().toolServerTools.updateOverrides(serverId, toolName, {
        ...(overrides.enabled !== undefined
            ? { enabled: overrides.enabled ? 1 : 0 }
            : {}),
        ...(overrides.sideEffect !== undefined
            ? { side_effect: overrides.sideEffect ? 1 : 0 }
            : {}),
    }, Date.now());
    if (row) {
        recordAuditEvent({
            action: 'tool-server.tool-override',
            result: 'success',
            actorUserId: adminUserId,
            targetType: 'tool-server',
            targetId: serverId,
            details: { tool: toolName, ...overrides },
        });
    }
    return row ? mapToolRow(row) : null;
}
/** Whether one server is usable by this actor (feature gate checked separately). */
export async function actorCanUseServer(actor, server) {
    if (!server.enabled)
        return false;
    if (actor.role === 'admin')
        return true;
    if (server.accessMode === 'admins-only')
        return false;
    if (server.accessMode === 'all-users')
        return true;
    const decision = await authorize(actor, 'use', {
        type: 'tool-server',
        id: server.id,
        ownerUserId: server.ownerUserId,
    });
    // The registering admin "owns" the row, but grant-scoped servers are
    // available to non-owners only through explicit grants.
    return decision.allowed;
}
export async function listVisibleToolServers(actor) {
    const servers = await listToolServers();
    const visible = [];
    for (const server of servers) {
        if (await actorCanUseServer(actor, server))
            visible.push(server);
    }
    return visible;
}
const NAMESPACE_PATTERN = /[^a-z0-9_]/g;
export const serverNamespace = (name) => {
    const base = name.toLowerCase().replace(NAMESPACE_PATTERN, '_').slice(0, 24);
    return base.replace(/^_+|_+$/g, '') || 'server';
};
/**
 * The effective server-tool catalog for one actor: enabled tools of every
 * visible enabled server, namespaced `<server>__<tool>` for the provider.
 */
export async function effectiveServerTools(actor, serverIds) {
    const servers = await listVisibleToolServers(actor);
    const selected = serverIds
        ? servers.filter(server => serverIds.includes(server.id))
        : servers;
    const catalog = [];
    const usedNamespaces = new Map();
    for (const server of selected) {
        let namespace = serverNamespace(server.name);
        const collisions = usedNamespaces.get(namespace) ?? 0;
        usedNamespaces.set(namespace, collisions + 1);
        if (collisions > 0)
            namespace = `${namespace}${collisions + 1}`;
        const tools = await listServerTools(server.id);
        for (const tool of tools) {
            if (!tool.enabled)
                continue;
            catalog.push({
                name: `${namespace}__${tool.name}`.slice(0, 64),
                ...(tool.description ? { description: tool.description } : {}),
                ...(tool.paramsSchema ? { paramsSchema: tool.paramsSchema } : {}),
                sideEffect: tool.sideEffect,
                source: server.kind,
                serverId: server.id,
                serverName: server.name,
                toolName: tool.name,
            });
        }
    }
    return catalog;
}
// === Per-user credentials ===
export async function setToolServerCredential(userId, serverId, secret) {
    if (!secret || secret.length > MAX_TOOL_SERVER_SECRET_LENGTH) {
        throw new ResourcePolicyError('Invalid tool server credential', 400);
    }
    const server = await resources().toolServers.findById(serverId);
    if (!server)
        throw new ResourcePolicyError('Unknown tool server', 400);
    if (readAuthMode(server) === 'oauth') {
        throw new ResourcePolicyError('This tool server signs in through OAuth; connect it instead of pasting a secret', 400);
    }
    const now = Date.now();
    await resources().toolServerCredentials.upsert({
        id: randomUUID(),
        server_id: serverId,
        user_id: userId,
        secret: encryptionService
            .encryptBuffer(Buffer.from(secret, 'utf-8'), credentialAad(serverId, userId))
            .toString('base64'),
        created_at: now,
        updated_at: now,
    });
    recordAuditEvent({
        action: 'tool-server.credential-set',
        result: 'success',
        actorUserId: userId,
        targetType: 'tool-server',
        targetId: serverId,
    });
}
export async function deleteToolServerCredential(userId, serverId) {
    const deleted = await resources().toolServerCredentials.delete(serverId, userId);
    if (deleted) {
        recordAuditEvent({
            action: 'tool-server.credential-delete',
            result: 'success',
            actorUserId: userId,
            targetType: 'tool-server',
            targetId: serverId,
        });
    }
    return deleted;
}
export async function hasToolServerCredential(userId, serverId) {
    if (await resources().toolServerCredentials.find(serverId, userId)) return true;
    const server = await getToolServer(serverId);
    return Boolean(server && sharedClientBridgeKey(server));
}
// === Interactive OAuth (MCP) ===
const decryptCredential = (secret, serverId, userId) => encryptionService
    .decryptBuffer(Buffer.from(secret, 'base64'), credentialAad(serverId, userId))
    .toString('utf-8');
const storeCredentialSecret = async (userId, serverId, secret) => {
    const now = Date.now();
    await resources().toolServerCredentials.upsert({
        id: randomUUID(),
        server_id: serverId,
        user_id: userId,
        secret: encryptionService
            .encryptBuffer(Buffer.from(secret, 'utf-8'), credentialAad(serverId, userId))
            .toString('base64'),
        created_at: now,
        updated_at: now,
    });
};
/** Store one user's OAuth tokens as the encrypted credential envelope. */
export async function setToolServerOAuthTokens(userId, serverId, tokens) {
    await storeCredentialSecret(userId, serverId, serializeOAuthTokens(tokens));
    recordAuditEvent({
        action: 'tool-server.oauth-connect',
        result: 'success',
        actorUserId: userId,
        targetType: 'tool-server',
        targetId: serverId,
    });
}
const readOAuthTokens = async (userId, serverId) => {
    const row = await resources().toolServerCredentials.find(serverId, userId);
    if (!row)
        return null;
    return parseOAuthTokens(decryptCredential(row.secret, serverId, userId));
};
export async function getToolServerOAuthStatus(userId, serverId) {
    const [config, tokens] = await Promise.all([
        loadOAuthConfig(serverId),
        readOAuthTokens(userId, serverId),
    ]);
    return {
        connected: Boolean(tokens),
        configured: Boolean(config),
        ...(tokens?.expiresAt ? { expiresAt: tokens.expiresAt } : {}),
        ...(tokens?.scope ? { scope: tokens.scope } : {}),
    };
}
export async function disconnectToolServerOAuth(userId, serverId) {
    const deleted = await resources().toolServerCredentials.delete(serverId, userId);
    if (deleted) {
        recordAuditEvent({
            action: 'tool-server.oauth-disconnect',
            result: 'success',
            actorUserId: userId,
            targetType: 'tool-server',
            targetId: serverId,
        });
    }
    return deleted;
}
// One refresh per server and user at a time: several tool calls in one turn
// would otherwise race to spend the same refresh token.
const refreshFlights = new Map();
const refreshOAuthTokens = async (userId, server, tokens) => {
    const key = `${server.id}:${userId}`;
    const inFlight = refreshFlights.get(key);
    if (inFlight)
        return inFlight;
    const flight = (async () => {
        const config = await loadOAuthConfig(server.id);
        if (!config) {
            throw new ToolReauthRequiredError('This tool server has no OAuth configuration; an administrator must register it again');
        }
        const refreshed = await refreshAccessToken(config, tokens, server.timeoutMs);
        await storeCredentialSecret(userId, server.id, serializeOAuthTokens(refreshed));
        return refreshed;
    })().finally(() => {
        refreshFlights.delete(key);
    });
    refreshFlights.set(key, flight);
    return flight;
};
/**
 * Pin the inventory of a server that could not be read unauthenticated,
 * using the credentials this user just obtained. Best effort: a failure
 * here never breaks the connection that just succeeded.
 */
export async function ensurePinnedInventory(userId, serverId) {
    const existing = await resources().toolServers.findById(serverId);
    if (!existing)
        return;
    const server = mapToolServerRow(existing);
    if (server.kind !== 'mcp')
        return;
    const pinned = await resources().toolServerTools.listByServer(serverId);
    if (pinned.length > 0)
        return;
    try {
        const inventory = await pinInventory({ kind: server.kind, baseUrl: server.baseUrl }, server.timeoutMs, await resolveAuthHeaders(userId, server));
        if (inventory.needsAuth || inventory.tools.length === 0)
            return;
        const now = Date.now();
        await resources().toolServers.replaceWithLimit({
            ...existing,
            spec: encryptionService.encrypt(specEnvelope(server.baseUrl, inventory.specJson)),
            spec_digest: inventory.digest,
            spec_revision: existing.spec_revision + 1,
            updated_at: now,
        }, MAX_TOOL_SERVERS);
        await resources().toolServerTools.replaceAllForServer(serverId, toolRows(serverId, inventory.tools, now));
        recordAuditEvent({
            action: 'tool-server.refresh',
            result: 'success',
            actorUserId: userId,
            targetType: 'tool-server',
            targetId: serverId,
            details: { digest: inventory.digest, changed: true },
        });
    }
    catch {
        // The administrator can still refresh the server by hand.
    }
}
/** Headers for an inventory read, when this user happens to have credentials. */
const bestEffortAuthHeaders = async (userId, server) => {
    if (server.authMode === 'none')
        return {};
    try {
        return await resolveAuthHeaders(userId, server);
    }
    catch {
        return {};
    }
};
// Local bridge integration: forward database-backed identity only to the pinned MCP origin.
const isClientIdentityTarget = (server) => {
    const configured = process.env.ILNMORS_MCP_USER_INFO_ORIGIN?.trim();
    if (!configured || server.kind !== 'mcp' || server.authMode !== 'bearer') return false;
    try {
        const origin = new URL(configured);
        const target = new URL(server.baseUrl);
        return origin.origin === configured && target.origin === origin.origin &&
            !target.username && !target.password && !target.search && !target.hash &&
            /^\/mcp\/(pim|knowledge|home|ops)\/?$/.test(target.pathname);
    } catch {
        return false;
    }
};
const sharedClientBridgeKey = (server) => isClientIdentityTarget(server)
    ? process.env.ILNMORS_MCP_BRIDGE_KEY?.trim() : undefined;
const clientIdentityHeaders = async (userId, server) => {
    if (!isClientIdentityTarget(server)) return {};
    const { userModel } = await import('../models/userModel.js');
    const user = await userModel.getUserById(userId);
    const email = user?.email?.trim().toLowerCase();
    if (!user || user.status !== 'active' || !email || !/^[^\s@]+@[^\s@]+$/.test(email)) {
        throw new ResourcePolicyError('An active account with an email is required for this MCP bridge', 403);
    }
    return {
        'X-Client-User-Email': email,
        'X-Client-User-Role': user.role,
        'X-Client-User-Id': user.id,
    };
};

/** Resolve the outbound auth headers for this user on this server. */
export async function resolveAuthHeaders(userId, server) {
    if (server.authMode === 'none')
        return {};
    const row = await resources().toolServerCredentials.find(server.id, userId);
    const sharedBridge = sharedClientBridgeKey(server);
    if (!row && sharedBridge) {
        return { Authorization: `Bearer ${sharedBridge}`, ...await clientIdentityHeaders(userId, server) };
    }
    if (!row) {
        if (server.authMode === 'oauth') {
            throw new ToolReauthRequiredError('This tool server is not connected yet; connect it under Settings, Tools');
        }
        throw new ResourcePolicyError('This tool server requires a personal credential; add one in Tools', 400);
    }
    const stored = decryptCredential(row.secret, server.id, userId);
    if (server.authMode === 'oauth') {
        const tokens = parseOAuthTokens(stored);
        if (!tokens) {
            throw new ToolReauthRequiredError('This tool server connection is no longer usable; connect it again');
        }
        const fresh = tokensAreFresh(tokens)
            ? tokens
            : await refreshOAuthTokens(userId, server, tokens);
        return { Authorization: `Bearer ${fresh.accessToken}` };
    }
    const secret = stored.replace(/[\r\n]/g, '');
    if (server.authMode === 'bearer') {
        return { Authorization: `Bearer ${secret}`, ...await clientIdentityHeaders(userId, server) };
    }
    return { [server.authHeader ?? 'X-Api-Key']: secret };
}
//# sourceMappingURL=toolServerService.js.map