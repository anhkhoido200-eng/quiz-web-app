/**
 * Vercel Serverless Function: /api/gemini
 * Proxies AI requests server-side, prioritizing XAI247 (OpenAI-compatible)
 * with fallback to Google Gemini and custom AI_FALLBACK_* endpoints.
 */
const STABLE_MODEL_PRIORITY = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-flash-latest'];
const DEFAULT_MODELS = [
    'gemini-2.5-flash',
    'gemini-2.0-flash',
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
];
const DEFAULT_XAI247_BASE_URL = 'https://xai247.xyz/v1';
const XAI247_DEFAULT_MODELS = [
    'gpt-6-luna',
    'deepseek-v4.1-flash-1017',
    'gpt-6.1-sol',
    'gpt-6.1-terra',
];
const MODEL_TIMEOUT_MS = 6000;
const XAI247_TIMEOUT_MS = 25000;
const MAX_MODEL_ATTEMPTS = 2;
const MAX_BODY_BYTES = 262144;
const MAX_CONTENTS_ITEMS = 20;
const MAX_PARTS_PER_ITEM = 8;
const MAX_TOTAL_PARTS = 40;
const MAX_CONTENTS_TEXT_LENGTH = 48000;
const MAX_SYSTEM_INSTRUCTION_LENGTH = 64000;
const MAX_BUCKETS = 1000;
const RATE_WINDOW_MS = 60000;
const RATE_LIMIT_MAX = 30;
const rateBuckets = new Map();
let lastPruneAt = 0;
const SYSTEM_ERROR = 'Lỗi máy chủ khi gọi AI API.';
const OVERLOAD_ERROR = 'Các model AI hiện đang quá tải hoặc đã hết quota. Vui lòng thử lại sau ít phút.';

function normalizeOpenAiBaseUrl(value) {
    return String(value || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/chat\/completions$/i, '');
}

function normalizeXai247Model(value) {
    return String(value || '').trim().replace(/^xai247\//i, '').trim();
}

function parseModelList(rawValue, defaults, normalizer = (value) => String(value || '').trim()) {
    const configured = String(rawValue || '')
        .split(',')
        .map((model) => normalizer(model))
        .filter(Boolean);
    const source = configured.length ? configured : defaults.map((model) => normalizer(model)).filter(Boolean);
    return [...new Set(source)];
}

function sortGeminiModels(models) {
    return [...new Set(models)].sort((a, b) => {
        const aPriority = STABLE_MODEL_PRIORITY.indexOf(a);
        const bPriority = STABLE_MODEL_PRIORITY.indexOf(b);
        const aRank = aPriority < 0 ? STABLE_MODEL_PRIORITY.length : aPriority;
        const bRank = bPriority < 0 ? STABLE_MODEL_PRIORITY.length : bPriority;
        return aRank - bRank;
    });
}

function buildOpenAiMessages(payload) {
    const messages = [];
    if (payload.systemInstruction?.parts?.length) {
        messages.push({
            role: 'system',
            content: payload.systemInstruction.parts.map((part) => part.text).join('\n'),
        });
    }
    for (const item of payload.contents) {
        const role = item.role === 'model' || item.role === 'assistant' ? 'assistant' : 'user';
        messages.push({ role, content: item.parts.map((part) => part.text).join('\n') });
    }
    return messages;
}

function extractOpenAiText(data) {
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => (typeof part === 'string' ? part : part?.text || ''))
            .join('');
    }
    return '';
}

function buildOpenAiSuccessResult(model, data) {
    const text = extractOpenAiText(data);
    return {
        ok: true,
        model,
        text,
        candidates: [{ content: { parts: [{ text }] } }],
        usageMetadata: data?.usage ? {
            promptTokenCount: data.usage.prompt_tokens,
            candidatesTokenCount: data.usage.completion_tokens,
            totalTokenCount: data.usage.total_tokens,
        } : null,
    };
}

async function callOpenAiCompatible({ baseUrl, apiKey, model, payload, timeoutMs = XAI247_TIMEOUT_MS }) {
    const requestPayload = {
        model,
        messages: buildOpenAiMessages(payload),
    };
    if (payload.generationConfig?.maxOutputTokens) {
        requestPayload.max_tokens = payload.generationConfig.maxOutputTokens;
    }
    const temperature = Number(payload.generationConfig?.temperature);
    if (Number.isFinite(temperature)) {
        requestPayload.temperature = Math.min(2, Math.max(0, temperature));
    }

    const resp = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(requestPayload),
        signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await resp.json().catch(() => ({}));
    return { resp, data };
}

function clientError(res, status, error) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(status).json({ error });
}

function allowedOrigin(req, environment = process.env) {
    const configured = String(environment.ALLOWED_ORIGINS || '')
        .split(',').map((value) => value.trim()).filter(Boolean);
    const { origin, host } = req.headers;
    if (origin !== undefined) return Boolean(origin && origin !== '*' && origin !== 'null' && configured.includes(origin));
    if (req.headers['sec-fetch-site'] !== 'same-origin' || !host) return false;
    return configured.some((value) => {
        try {
            return new URL(value).host === host.toLowerCase();
        } catch {
            return false;
        }
    });
}

function firstAddress(value) {
    return String(value || '').split(',')[0].trim();
}

function rateLimited(req) {
    const ip = firstAddress(req.headers['cf-connecting-ip'])
        || firstAddress(req.headers['x-vercel-forwarded-for'])
        || firstAddress(req.headers['x-forwarded-for'])
        || firstAddress(req.headers['x-real-ip']) || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const cutoff = now - RATE_WINDOW_MS;
    if (now - lastPruneAt >= RATE_WINDOW_MS || rateBuckets.size >= MAX_BUCKETS) {
        for (const [key, timestamps] of rateBuckets) {
            if (timestamps[timestamps.length - 1] <= cutoff) rateBuckets.delete(key);
        }
        lastPruneAt = now;
    }

    const existing = rateBuckets.get(ip);
    if (!existing && rateBuckets.size >= MAX_BUCKETS) {
        rateBuckets.delete(rateBuckets.keys().next().value);
    }
    const recent = (existing || []).filter((time) => time > cutoff);
    const limited = recent.length >= RATE_LIMIT_MAX;
    if (!limited) recent.push(now);
    rateBuckets.delete(ip);
    rateBuckets.set(ip, recent);
    return limited;
}

function isPlainObject(value) {
    if (!value || typeof value !== 'object') return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function isTextPart(part) {
    return isPlainObject(part) && typeof part.text === 'string'
        && Object.keys(part).every((key) => key === 'text');
}

function validatePayload(body) {
    if (!isPlainObject(body)) return { status: 400, error: 'Body must be a JSON object.' };
    if (body.prompt !== undefined && typeof body.prompt !== 'string') {
        return { status: 400, error: 'Prompt must be a string.' };
    }

    const promptLength = body.prompt?.length || 0;
    if (promptLength > MAX_CONTENTS_TEXT_LENGTH) {
        return { status: 413, error: 'Contents text is too long.' };
    }

    let textLength = 0;
    let contents = body.contents;
    if (contents === undefined && body.prompt?.trim()) {
        contents = [{ role: 'user', parts: [{ text: body.prompt.trim() }] }];
    }
    if (!Array.isArray(contents) || !contents.length) {
        return { status: 400, error: 'Contents must be a non-empty array or supplied via prompt.' };
    }
    if (contents.length > MAX_CONTENTS_ITEMS) {
        return { status: 413, error: 'Too many contents items.' };
    }

    const payload = { contents: [] };
    let totalParts = 0;
    for (const item of contents) {
        if (!isPlainObject(item) || !Array.isArray(item.parts) || !item.parts.length
            || (item.role !== undefined && typeof item.role !== 'string')) {
            return { status: 400, error: 'Each contents item must have a non-empty parts array and an optional string role.' };
        }
        totalParts += item.parts.length;
        if (item.parts.length > MAX_PARTS_PER_ITEM || totalParts > MAX_TOTAL_PARTS) {
            return { status: 413, error: 'Too many contents parts.' };
        }

        const normalizedItem = { parts: [] };
        if (item.role !== undefined) normalizedItem.role = item.role;
        for (const part of item.parts) {
            if (!isTextPart(part)) return { status: 400, error: 'Only text parts are supported.' };
            textLength += part.text.length;
            if (textLength > MAX_CONTENTS_TEXT_LENGTH) {
                return { status: 413, error: 'Contents text is too long.' };
            }
            normalizedItem.parts.push({ text: part.text });
        }
        payload.contents.push(normalizedItem);
    }

    const instruction = body.systemInstruction;
    if (instruction !== undefined) {
        const parts = typeof instruction === 'string' ? [{ text: instruction }]
            : isPlainObject(instruction) ? instruction.parts : undefined;
        if (!Array.isArray(parts) || !parts.length) {
            return { status: 400, error: 'System instruction must be a string or contain a non-empty text parts array.' };
        }

        let instructionLength = 0;
        const normalizedParts = [];
        for (const part of parts) {
            if (!isTextPart(part)) return { status: 400, error: 'System instruction supports only text parts.' };
            instructionLength += part.text.length;
            if (instructionLength > MAX_SYSTEM_INSTRUCTION_LENGTH) {
                return { status: 413, error: 'System instruction is too long.' };
            }
            normalizedParts.push({ text: part.text });
        }
        payload.systemInstruction = { parts: normalizedParts };
    }
    return { payload };
}

module.exports = async function handler(req, res, environment = process.env) {
    const origin = req.headers.origin;
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Origin');

    if (!allowedOrigin(req, environment)) return clientError(res, 403, 'Origin not allowed.');
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);

    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }

    if (req.method !== 'POST') {
        return clientError(res, 405, 'Method Not Allowed. Use POST.');
    }

    if (rateLimited(req)) return clientError(res, 429, 'Quá nhiều yêu cầu. Vui lòng thử lại sau.');

    const contentLength = req.headers['content-length'];
    if (/^\d+$/.test(contentLength) && Number(contentLength) > MAX_BODY_BYTES) {
        return clientError(res, 413, 'Request body is too large.');
    }

    let body;
    try {
        const rawBody = req.body;
        if (typeof rawBody === 'string' && Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
            return clientError(res, 413, 'Request body is too large.');
        }
        body = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
        const serialized = JSON.stringify(body);
        if (serialized !== undefined && Buffer.byteLength(serialized, 'utf8') > MAX_BODY_BYTES) {
            return clientError(res, 413, 'Request body is too large.');
        }
    } catch {
        return clientError(res, 400, 'Invalid JSON body.');
    }

    const { payload, status, error } = validatePayload(body);
    if (status) return clientError(res, status, error);

    const rawProvider = String(environment.AI_PROVIDER || 'auto').trim().toLowerCase();
    const rawGeminiKey = String(environment.GEMINI_API_KEY || '').trim();
    const looksLikeSkKey = /^sk-/i.test(rawGeminiKey);
    const explicitXaiKey = String(environment.XAI247_API_KEY || '').trim();
    const xai247ApiKey = explicitXaiKey || ((rawProvider === 'xai247' || looksLikeSkKey) ? rawGeminiKey : '');
    const geminiApiKey = (rawProvider === 'xai247' || looksLikeSkKey) ? '' : rawGeminiKey;
    const xai247BaseUrl = normalizeOpenAiBaseUrl(environment.XAI247_BASE_URL || DEFAULT_XAI247_BASE_URL);
    const xai247Models = parseModelList(
        environment.XAI247_MODELS || environment.XAI247_MODEL,
        XAI247_DEFAULT_MODELS,
        normalizeXai247Model,
    );

    const fallbackBaseUrl = normalizeOpenAiBaseUrl(environment.AI_FALLBACK_BASE_URL || '');
    const fallbackApiKey = String(environment.AI_FALLBACK_API_KEY || '').trim();
    const fallbackModel = String(environment.AI_FALLBACK_MODEL || '').trim();
    const hasFallback = Boolean(fallbackBaseUrl && fallbackApiKey && fallbackModel);
    if (!xai247ApiKey && !geminiApiKey && !hasFallback) {
        return clientError(res, 500, 'Server configuration is missing XAI247_API_KEY, GEMINI_API_KEY, or AI fallback configuration.');
    }

    try {
        if (body.generationConfig && typeof body.generationConfig === 'object') {
            const generationConfig = { ...body.generationConfig };
            const requestedTokens = Number(generationConfig.maxOutputTokens);
            generationConfig.maxOutputTokens = Number.isFinite(requestedTokens)
                ? Math.min(4096, Math.max(1, requestedTokens)) : 4096;
            payload.generationConfig = generationConfig;
        }

        let finalData = null;
        let finalModel = '';
        let lastStatus = 502;
        let lastMsg = 'Yêu cầu AI không thành công.';
        let retryableFailure = false;

        // Ưu tiên 1: XAI247 (chuẩn OpenAI /v1/chat/completions)
        if (xai247ApiKey && rawProvider !== 'gemini') {
            const requestedXaiModel = normalizeXai247Model(body.model);
            const firstXaiModel = xai247Models.includes(requestedXaiModel) ? requestedXaiModel : xai247Models[0];
            const candidateXaiModels = [...new Set([firstXaiModel, ...xai247Models].filter(Boolean))]
                .slice(0, MAX_MODEL_ATTEMPTS);

            for (const candidateModel of candidateXaiModels) {
                try {
                    const { resp, data } = await callOpenAiCompatible({
                        baseUrl: xai247BaseUrl,
                        apiKey: xai247ApiKey,
                        model: candidateModel,
                        payload,
                        timeoutMs: XAI247_TIMEOUT_MS,
                    });
                    if (resp.ok) {
                        return res.status(200).json(buildOpenAiSuccessResult(candidateModel, data));
                    }
                    lastStatus = resp.status >= 400 && resp.status < 500 ? resp.status : 502;
                    lastMsg = data?.error?.message || 'Yêu cầu XAI247 không thành công.';
                    if (![404, 429].includes(resp.status) && resp.status < 500) {
                        retryableFailure = false;
                        break;
                    }
                    retryableFailure = true;
                } catch (modelErr) {
                    if (modelErr?.name === 'TimeoutError' || modelErr?.name === 'AbortError') {
                        lastStatus = 504;
                        lastMsg = 'Kết nối tới XAI247 API bị quá thời gian (timeout).';
                        retryableFailure = true;
                        continue;
                    }
                    throw modelErr;
                }
            }
        }

        // Ưu tiên 2: Google Gemini
        if (!finalData && geminiApiKey && rawProvider !== 'xai247') {
            const geminiModels = sortGeminiModels(parseModelList(environment.GEMINI_MODELS, DEFAULT_MODELS));
            const defaultGeminiModel = geminiModels[0] || 'gemini-2.5-flash';
            const rawModel = String(body.model || defaultGeminiModel).trim();
            const model = geminiModels.includes(rawModel) ? rawModel : defaultGeminiModel;
            const candidateModels = sortGeminiModels([model, ...geminiModels]).slice(0, MAX_MODEL_ATTEMPTS);
            finalModel = model;

            for (const candidateModel of candidateModels) {
                const upstreamPayload = { ...payload };
                if (candidateModel === 'gemini-2.5-flash') {
                    upstreamPayload.generationConfig = {
                        ...(payload.generationConfig || {}),
                        thinkingConfig: payload.generationConfig?.thinkingConfig || { thinkingBudget: 0 }
                    };
                } else if (upstreamPayload.generationConfig?.thinkingConfig) {
                    upstreamPayload.generationConfig = { ...upstreamPayload.generationConfig };
                    delete upstreamPayload.generationConfig.thinkingConfig;
                }
                const upstreamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidateModel)}:generateContent`;
                try {
                    const upstreamResp = await fetch(upstreamUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiApiKey },
                        body: JSON.stringify(upstreamPayload),
                        signal: AbortSignal.timeout(MODEL_TIMEOUT_MS)
                    });

                    const data = await upstreamResp.json().catch(() => ({}));
                    if (upstreamResp.ok) {
                        finalData = data;
                        finalModel = candidateModel;
                        break;
                    }
                    lastStatus = upstreamResp.status >= 400 && upstreamResp.status < 500 ? upstreamResp.status : 502;
                    lastMsg = data?.error?.message || 'Yêu cầu Gemini không thành công.';
                    // Chỉ fallback model khi lỗi do model/quota/tạm quá tải (404, 429, 5xx)
                    if (![404, 429].includes(upstreamResp.status) && upstreamResp.status < 500) {
                        retryableFailure = false;
                        break;
                    }
                    retryableFailure = true;
                } catch (modelErr) {
                    if (modelErr?.name === 'TimeoutError' || modelErr?.name === 'AbortError') {
                        lastStatus = 504;
                        lastMsg = 'Kết nối tới Gemini API bị quá thời gian (timeout).';
                        retryableFailure = true;
                        continue;
                    }
                    throw modelErr;
                }
            }
        }

        // Ưu tiên 3: OpenAI-compatible fallback
        if (!finalData && hasFallback) {
            try {
                const { resp: fallbackResp, data: fallbackData } = await callOpenAiCompatible({
                    baseUrl: fallbackBaseUrl,
                    apiKey: fallbackApiKey,
                    model: fallbackModel,
                    payload,
                    timeoutMs: XAI247_TIMEOUT_MS,
                });
                if (fallbackResp.ok) {
                    return res.status(200).json(buildOpenAiSuccessResult(fallbackModel, fallbackData));
                }
                lastStatus = fallbackResp.status >= 400 && fallbackResp.status < 500 ? fallbackResp.status : 502;
                lastMsg = fallbackData?.error?.message || 'Yêu cầu AI fallback không thành công.';
                retryableFailure = [404, 429].includes(fallbackResp.status) || fallbackResp.status >= 500;
            } catch (fallbackErr) {
                if (fallbackErr?.name === 'TimeoutError' || fallbackErr?.name === 'AbortError') {
                    return clientError(res, 504, 'Kết nối tới AI fallback API bị quá thời gian (timeout).');
                }
                throw fallbackErr;
            }
        }

        if (!finalData) {
            if (lastStatus === 504) {
                return clientError(res, 504, lastMsg);
            }
            return clientError(res, retryableFailure ? 503 : lastStatus, retryableFailure ? OVERLOAD_ERROR : lastMsg);
        }

        const text = finalData?.candidates?.[0]?.content?.parts
            ?.map((p) => p?.text || '')
            .join('') || '';

        return res.status(200).json({
            ok: true,
            model: finalModel,
            text,
            candidates: finalData?.candidates || [],
            usageMetadata: finalData?.usageMetadata || null
        });
    } catch (err) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
            return clientError(res, 504, 'Kết nối tới AI API bị quá thời gian (timeout).');
        }
        return clientError(res, 500, SYSTEM_ERROR);
    }
};

module.exports.rateLimited = rateLimited;
