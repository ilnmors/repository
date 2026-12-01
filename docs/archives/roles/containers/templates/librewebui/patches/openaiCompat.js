/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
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
 * The public OpenAI-compatible API (API-01): `GET /v1/models` and
 * `POST /v1/chat/completions`, stateless by design. Callers authenticate
 * with a scoped API token (or an ordinary session) and are governed by the
 * per-token rate limits; conversations are the caller's to keep. Stateful
 * chats, tools, and replayable events remain on the native `/api/chat`
 * event API.
 */
import express from 'express';
import { randomUUID } from 'node:crypto';
import { authenticate } from '../middleware/auth.js';
import { budgetGuard } from '../middleware/index.js';
import chatGenerationService from '../services/chatGenerationService.js';
import ollamaService from '../services/ollamaService.js';
import pluginService from '../services/pluginService.js';
import { createLogger } from '../utils/logger.js';
const logger = createLogger('routes:openai-compat');
const router = express.Router();
router.use(authenticate);
const MAX_COMPLETION_MESSAGES = 200;
const MAX_MESSAGE_CONTENT_CHARS = 200000;
const sendError = (res, status, message, type = 'invalid_request_error') => {
    res.status(status).json({ error: { message, type, code: null } });
};
const userIdOf = (req) => req.user?.userId || 'default';
router.get('/models', async (req, res) => {
    try {
        const userId = userIdOf(req);
        const models = [];
        try {
            for (const model of await ollamaService.getModels()) {
                models.push({ id: model.name, owned_by: 'ollama' });
            }
        }
        catch {
            // A missing local Ollama simply contributes no models.
        }
        for (const plugin of await pluginService.getActivePlugins(userId)) {
            if (plugin.type !== 'chat' && plugin.type !== 'completion')
                continue;
            for (const model of plugin.model_map) {
                models.push({ id: model, owned_by: plugin.id });
            }
        }
        const created = Math.floor(Date.now() / 1000);
        res.json({
            object: 'list',
            data: models.map(model => ({
                id: model.id,
                object: 'model',
                created,
                owned_by: model.owned_by,
            })),
        });
    }
    catch (error) {
        logger.error('Model listing failed:', error);
        sendError(res, 500, 'Failed to list models', 'server_error');
    }
});
const MAX_TOOLS = 128;
const MAX_IMAGES_PER_MESSAGE = 16;
// Local patch (ilnmors): OpenAI tool calling and image parts on /v1, forwarded
// to provider plugins through the same tool wire state the native loop uses.
const readToolCalls = (value) => {
    if (value === undefined || value === null)
        return undefined;
    if (!Array.isArray(value))
        return 'tool_calls must be an array';
    const calls = [];
    for (const entry of value) {
        const call = entry;
        if (!call ||
            typeof call.id !== 'string' ||
            !call.function ||
            typeof call.function.name !== 'string') {
            return 'tool_calls entries need an id and a function name';
        }
        const args = call.function.arguments;
        calls.push({
            id: call.id,
            type: 'function',
            function: {
                name: call.function.name,
                arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
            },
        });
    }
    return calls.length > 0 ? calls : undefined;
};
const readTools = (body) => {
    const value = body.tools;
    if (value === undefined || value === null)
        return undefined;
    if (body.tool_choice === 'none')
        return undefined;
    if (!Array.isArray(value))
        return 'tools must be an array';
    if (value.length > MAX_TOOLS)
        return `tools may hold at most ${MAX_TOOLS}`;
    const tools = [];
    for (const entry of value) {
        const tool = entry;
        if (!tool ||
            tool.type !== 'function' ||
            !tool.function ||
            typeof tool.function.name !== 'string' ||
            !tool.function.name) {
            return 'tools entries must be {type: "function", function: {name, ...}}';
        }
        tools.push({
            name: tool.function.name,
            ...(typeof tool.function.description === 'string'
                ? { description: tool.function.description }
                : {}),
            ...(tool.function.parameters &&
                typeof tool.function.parameters === 'object'
                ? {
                    parameters: tool.function.parameters,
                }
                : {}),
        });
    }
    return tools.length > 0 ? tools : undefined;
};
const readMessages = (value) => {
    if (!Array.isArray(value) || value.length === 0) {
        return 'messages must be a non-empty array';
    }
    if (value.length > MAX_COMPLETION_MESSAGES) {
        return `messages may hold at most ${MAX_COMPLETION_MESSAGES} entries`;
    }
    const messages = [];
    for (const entry of value) {
        if (!entry || typeof entry !== 'object')
            return 'messages are invalid';
        const { role, content, tool_calls, tool_call_id } = entry;
        if (role !== 'system' &&
            role !== 'user' &&
            role !== 'assistant' &&
            role !== 'tool') {
            return 'message roles must be system, user, assistant, or tool';
        }
        // Multimodal content arrays: keep the text parts and data-URL images.
        let text;
        const images = [];
        if (typeof content === 'string')
            text = content;
        else if (content === null || content === undefined)
            text = '';
        else if (Array.isArray(content)) {
            const parts = [];
            for (const part of content) {
                if (!part || typeof part !== 'object')
                    continue;
                const typed = part;
                if (typed.type === 'text' && typeof typed.text === 'string') {
                    parts.push(typed.text);
                }
                else if (typed.type === 'image_url') {
                    const url = typeof typed.image_url === 'string'
                        ? typed.image_url
                        : typed.image_url?.url;
                    if (typeof url === 'string' && url.startsWith('data:image/')) {
                        if (images.length >= MAX_IMAGES_PER_MESSAGE) {
                            return `a message may hold at most ${MAX_IMAGES_PER_MESSAGE} images`;
                        }
                        images.push(url);
                    }
                    else {
                        return 'image_url parts must be data:image/... URLs';
                    }
                }
            }
            text = parts.join('');
        }
        else
            return 'message content must be a string';
        if (text.length > MAX_MESSAGE_CONTENT_CHARS) {
            return 'message content is too long';
        }
        const calls = readToolCalls(tool_calls);
        if (typeof calls === 'string')
            return calls;
        if (calls && role !== 'assistant') {
            return 'only assistant messages may carry tool_calls';
        }
        if (role === 'tool' && typeof tool_call_id !== 'string') {
            return 'tool messages need a tool_call_id';
        }
        messages.push({
            role,
            content: text,
            ...(images.length > 0 ? { images } : {}),
            ...(calls ? { tool_calls: calls } : {}),
            ...(role === 'tool' ? { tool_call_id: tool_call_id } : {}),
        });
    }
    return messages;
};
const readSamplingOptions = (body) => {
    const options = {};
    const numeric = (name, min, max) => {
        const value = body[name];
        if (value === undefined || value === null)
            return null;
        if (typeof value !== 'number' || value < min || value > max) {
            return `${name} must be a number between ${min} and ${max}`;
        }
        return null;
    };
    for (const [name, min, max, mapped] of [
        ['temperature', 0, 2, 'temperature'],
        ['top_p', 0, 1, 'top_p'],
        ['max_tokens', 1, 1000000, 'num_predict'],
        ['max_completion_tokens', 1, 1000000, 'num_predict'],
        ['seed', -2147483648, 2147483647, 'seed'],
    ]) {
        const problem = numeric(name, min, max);
        if (problem)
            return problem;
        if (body[name] !== undefined && body[name] !== null) {
            options[mapped] = body[name];
        }
    }
    const stop = body.stop;
    if (typeof stop === 'string')
        options.stop = [stop];
    else if (Array.isArray(stop)) {
        if (!stop.every(entry => typeof entry === 'string') || stop.length > 8) {
            return 'stop must be a string or up to 8 strings';
        }
        if (stop.length > 0)
            options.stop = stop;
    }
    else if (stop !== undefined && stop !== null) {
        return 'stop must be a string or an array of strings';
    }
    return options;
};
router.post('/chat/completions', budgetGuard, async (req, res) => {
    const controller = new AbortController();
    const abort = () => {
        if (!controller.signal.aborted) {
            controller.abort(new Error('The API client disconnected'));
        }
    };
    req.once('aborted', abort);
    res.once('close', () => {
        if (!res.writableEnded)
            abort();
    });
    try {
        const body = (req.body ?? {});
        const model = body.model;
        if (typeof model !== 'string' || !model.trim() || model.length > 200) {
            sendError(res, 400, 'model is required');
            return;
        }
        const messages = readMessages(body.messages);
        if (typeof messages === 'string') {
            sendError(res, 400, messages);
            return;
        }
        const options = readSamplingOptions(body);
        if (typeof options === 'string') {
            sendError(res, 400, options);
            return;
        }
        const tools = readTools(body);
        if (typeof tools === 'string') {
            sendError(res, 400, tools);
            return;
        }
        const stream = body.stream === true;
        const userId = userIdOf(req);
        const needsPlugin = !!tools ||
            messages.some(message => message.role === 'tool' ||
                !!message.tool_calls ||
                !!message.images);
        let target;
        try {
            target = await chatGenerationService.prepareGenerationTarget(model.trim(), userId, options, undefined, controller.signal);
        }
        catch (error) {
            sendError(res, 404, `The model "${model}" is not available: ${error instanceof Error ? error.message : 'unknown error'}`, 'invalid_request_error');
            return;
        }
        if (needsPlugin && !target.activePlugin) {
            sendError(res, 400, 'tools, tool messages and images are supported only for provider-plugin models');
            return;
        }
        const ollamaMessages = messages.map(message => ({
            role: message.role,
            content: message.content,
        }));
        const timestamp = Date.now();
        const pluginMessages = messages.map((message, index) => ({
            id: `v1-${index}`,
            role: message.role,
            content: message.content,
            timestamp,
            ...(message.images ? { images: message.images } : {}),
            ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
            ...(message.tool_call_id
                ? { tool_call_id: message.tool_call_id }
                : {}),
        }));
        const pluginOptions = {
            ...target.mergedOptions,
            ...(tools ? { tools } : {}),
        };
        const completionId = `chatcmpl-${randomUUID()}`;
        const created = Math.floor(timestamp / 1000);
        if (!stream && needsPlugin && target.activePlugin) {
            let content = '';
            const toolCalls = [];
            let usage = null;
            for await (const chunk of pluginService.executePluginStreamRequest(target.actualModelName, pluginMessages, pluginOptions, userId, target.activePlugin.id, controller.signal)) {
                if (chunk.type === 'content' && chunk.content) {
                    content += chunk.content;
                }
                else if (chunk.type === 'tool_call' && chunk.toolCall) {
                    toolCalls.push({
                        id: chunk.toolCall.id,
                        type: 'function',
                        function: {
                            name: chunk.toolCall.name,
                            arguments: chunk.toolCall.arguments,
                        },
                    });
                }
                else if (chunk.type === 'usage' && chunk.usage) {
                    usage = {
                        prompt_tokens: chunk.usage.promptTokens ?? 0,
                        completion_tokens: chunk.usage.completionTokens ?? 0,
                    };
                }
            }
            if (controller.signal.aborted)
                return;
            res.json({
                id: completionId,
                object: 'chat.completion',
                created,
                model: target.actualModelName,
                choices: [
                    {
                        index: 0,
                        message: {
                            role: 'assistant',
                            content: content || (toolCalls.length > 0 ? null : ''),
                            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
                        },
                        finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
                    },
                ],
                usage: {
                    prompt_tokens: usage?.prompt_tokens ?? 0,
                    completion_tokens: usage?.completion_tokens ?? 0,
                    total_tokens: (usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0),
                },
            });
            return;
        }
        if (!stream) {
            const result = await chatGenerationService.executeNonStreaming({
                target,
                ollamaMessages,
                pluginMessages,
                userId,
                signal: controller.signal,
            });
            if (controller.signal.aborted)
                return;
            const statistics = result.response;
            const promptTokens = statistics.prompt_eval_count ?? 0;
            const completionTokens = statistics.eval_count ?? 0;
            res.json({
                id: completionId,
                object: 'chat.completion',
                created,
                model: target.actualModelName,
                choices: [
                    {
                        index: 0,
                        message: {
                            role: 'assistant',
                            content: result.assistantContent,
                        },
                        finish_reason: 'stop',
                    },
                ],
                usage: {
                    prompt_tokens: promptTokens,
                    completion_tokens: completionTokens,
                    total_tokens: promptTokens + completionTokens,
                },
            });
            return;
        }
        // Streaming: OpenAI-style SSE chunk frames ending with [DONE].
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();
        const writeChunk = (delta, finish) => {
            if (res.writableEnded)
                return;
            res.write(`data: ${JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model: target.actualModelName,
                choices: [{ index: 0, delta, finish_reason: finish ?? null }],
            })}\n\n`);
        };
        writeChunk({ role: 'assistant' });
        let streamedToolCalls = 0;
        try {
            if (target.activePlugin) {
                for await (const chunk of pluginService.executePluginStreamRequest(target.actualModelName, pluginMessages, pluginOptions, userId, target.activePlugin.id, controller.signal)) {
                    if (chunk.type === 'content' && chunk.content) {
                        writeChunk({ content: chunk.content });
                    }
                    else if (chunk.type === 'tool_call' && chunk.toolCall) {
                        writeChunk({
                            tool_calls: [
                                {
                                    index: streamedToolCalls,
                                    id: chunk.toolCall.id,
                                    type: 'function',
                                    function: {
                                        name: chunk.toolCall.name,
                                        arguments: chunk.toolCall.arguments,
                                    },
                                },
                            ],
                        });
                        streamedToolCalls += 1;
                    }
                }
            }
            else {
                await ollamaService.generateChatStreamResponse({
                    model: target.actualModelName,
                    messages: ollamaMessages,
                    stream: true,
                    options: target.mergedOptions,
                }, chunk => {
                    if (chunk.message?.content) {
                        writeChunk({ content: chunk.message.content });
                    }
                }, error => {
                    throw error;
                }, () => undefined, controller.signal, { userId });
            }
            writeChunk({}, streamedToolCalls > 0 ? 'tool_calls' : 'stop');
            res.write('data: [DONE]\n\n');
            res.end();
        }
        catch (error) {
            if (controller.signal.aborted) {
                res.end();
                return;
            }
            logger.error('Streaming completion failed:', error);
            if (!res.writableEnded) {
                res.write(`data: ${JSON.stringify({
                    error: {
                        message: error instanceof Error ? error.message : 'generation failed',
                        type: 'server_error',
                        code: null,
                    },
                })}\n\n`);
                res.end();
            }
        }
    }
    catch (error) {
        if (controller.signal.aborted)
            return;
        logger.error('Chat completion failed:', error);
        if (!res.headersSent) {
            sendError(res, 500, error instanceof Error ? error.message : 'generation failed', 'server_error');
        }
    }
});
export default router;
//# sourceMappingURL=openaiCompat.js.map