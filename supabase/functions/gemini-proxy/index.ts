// Supabase Edge Function: gemini-proxy
// Deploy: supabase functions deploy gemini-proxy
// Secret: supabase secrets set XAI247_API_KEY=your_key

const DEFAULT_MODEL = 'gemini-2.5-flash';
const FALLBACK_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-flash-latest', 'gemini-flash-lite-latest'];
const ALLOWED_MODELS = new Set(FALLBACK_MODELS);
const DEFAULT_XAI247_BASE_URL = 'https://xai247.xyz/v1';
const XAI247_DEFAULT_MODELS = ['gpt-6-luna', 'deepseek-v4.1-flash-1017', 'gpt-6.1-sol', 'gpt-6.1-terra'];
const MAX_MODEL_ATTEMPTS = 2;
const rateBuckets = new Map<string, number[]>();

const corsHeaders = {
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Cache-Control': 'no-store',
};

function jsonResponse(body: unknown, status = 200, headers = corsHeaders) {
  return new Response(JSON.stringify(body), { status, headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

function normalizeBaseUrl(value: string): string {
  return String(value || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
}

function normalizeXaiModel(value: string): string {
  return String(value || '').trim().replace(/^xai247\//i, '').trim();
}

function parseXaiModels(rawValue: string): string[] {
  const parsed = String(rawValue || '').split(',').map((m) => normalizeXaiModel(m)).filter(Boolean);
  return [...new Set(parsed.length ? parsed : XAI247_DEFAULT_MODELS)];
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    const origin = req.headers.get('origin');
    const allowed = (Deno.env.get('ALLOWED_ORIGINS') || '').split(',').map((v) => v.trim()).filter(Boolean);
    if (origin && (!allowed.length || !allowed.includes(origin))) return new Response('forbidden', { status: 403, headers: corsHeaders });
    const headers = origin && allowed.includes(origin) ? { ...corsHeaders, 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : corsHeaders;
    return new Response('ok', { headers });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method Not Allowed. Use POST.' }, 405);
  }

  const configuredOrigins = (Deno.env.get('ALLOWED_ORIGINS') || '').split(',').map((v) => v.trim()).filter(Boolean);
  const origin = req.headers.get('origin');
  if (origin && (!configuredOrigins.length || !configuredOrigins.includes(origin))) return jsonResponse({ error: 'Origin không được phép.' }, 403);
  const responseHeaders = origin && configuredOrigins.includes(origin)
    ? { ...corsHeaders, 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' }
    : corsHeaders;
  const ip = (req.headers.get('cf-connecting-ip') || req.headers.get('x-real-ip') || 'unknown').trim().slice(0, 128);
  const now = Date.now();
  const recent = (rateBuckets.get(ip) || []).filter((time) => now - time < 60000);
  recent.push(now);
  rateBuckets.set(ip, recent);
  if (rateBuckets.size > 10000) {
    for (const [key, times] of rateBuckets) if (!times.length || now - times[times.length - 1] >= 60000) rateBuckets.delete(key);
  }
  if (recent.length > 30) return jsonResponse({ error: 'Quá nhiều yêu cầu. Vui lòng thử lại sau.' }, 429);

  const rawProvider = String(Deno.env.get('AI_PROVIDER') || 'auto').trim().toLowerCase();
  const rawGeminiKey = String(Deno.env.get('GEMINI_API_KEY') || '').trim();
  const looksLikeSkKey = /^sk-/i.test(rawGeminiKey);
  const explicitXaiKey = String(Deno.env.get('XAI247_API_KEY') || '').trim();
  const xai247ApiKey = explicitXaiKey || ((rawProvider === 'xai247' || looksLikeSkKey) ? rawGeminiKey : '');
  const geminiApiKey = (rawProvider === 'xai247' || looksLikeSkKey) ? '' : rawGeminiKey;
  const xai247BaseUrl = normalizeBaseUrl(Deno.env.get('XAI247_BASE_URL') || DEFAULT_XAI247_BASE_URL);
  const xai247Models = parseXaiModels(Deno.env.get('XAI247_MODELS') || Deno.env.get('XAI247_MODEL') || '');

  if (!xai247ApiKey && !geminiApiKey) {
    return new Response(
      JSON.stringify({ error: 'Dịch vụ chưa được cấu hình.' }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  try {
    const contentLength = Number(req.headers.get('content-length') || 0);
    if (contentLength > 256 * 1024) return jsonResponse({ error: 'Payload quá lớn.' }, 413, responseHeaders);
    let body: Record<string, any>;
    try { body = await req.json(); } catch { return jsonResponse({ error: 'JSON không hợp lệ.' }, 400, responseHeaders); }

    let contents = body?.contents;
    if (!Array.isArray(contents) && typeof body?.prompt === 'string' && body.prompt.trim()) {
      contents = [{ role: 'user', parts: [{ text: body.prompt.trim() }] }];
    }
    if (!Array.isArray(contents) || contents.length === 0 || contents.length > 32) {
      return new Response(JSON.stringify({ error: 'Thiếu nội dung (contents hoặc prompt).' }), {
        status: 400,
        headers: { ...responseHeaders, 'Content-Type': 'application/json' },
      });
    }

    const payload: Record<string, any> = { contents };
    if (body?.systemInstruction) {
      payload.systemInstruction = typeof body.systemInstruction === 'string'
        ? { parts: [{ text: body.systemInstruction }] }
        : body.systemInstruction;
    }
    if (body?.generationConfig && typeof body.generationConfig === 'object') {
      const generationConfig = { ...body.generationConfig };
      const requestedTokens = Number(generationConfig.maxOutputTokens);
      generationConfig.maxOutputTokens = Number.isFinite(requestedTokens) ? Math.min(4096, Math.max(1, requestedTokens)) : 4096;
      payload.generationConfig = generationConfig;
    }

    let finalData: Record<string, any> | null = null;
    let finalModel = '';
    let lastStatus = 502;
    let retryableFailure = false;

    if (xai247ApiKey && rawProvider !== 'gemini') {
      const messages: Array<{ role: string; content: string }> = [];
      if (Array.isArray(payload.systemInstruction?.parts) && payload.systemInstruction.parts.length) {
        messages.push({
          role: 'system',
          content: payload.systemInstruction.parts.map((p: { text?: string }) => p?.text || '').join('\n'),
        });
      }
      for (const item of contents) {
        const role = item?.role === 'model' || item?.role === 'assistant' ? 'assistant' : 'user';
        const text = Array.isArray(item?.parts) ? item.parts.map((p: { text?: string }) => p?.text || '').join('\n') : '';
        messages.push({ role, content: text });
      }

      const requestedXai = normalizeXaiModel(String(body?.model || ''));
      const firstXai = xai247Models.includes(requestedXai) ? requestedXai : xai247Models[0];
      const candidateXaiModels = [...new Set([firstXai, ...xai247Models].filter(Boolean))].slice(0, MAX_MODEL_ATTEMPTS);

      for (const candidateModel of candidateXaiModels) {
        const xaiPayload: Record<string, unknown> = { model: candidateModel, messages };
        if (payload.generationConfig?.maxOutputTokens) xaiPayload.max_tokens = payload.generationConfig.maxOutputTokens;
        const temp = Number(payload.generationConfig?.temperature);
        if (Number.isFinite(temp)) xaiPayload.temperature = Math.min(2, Math.max(0, temp));

        try {
          const upstreamResp = await fetch(`${xai247BaseUrl}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${xai247ApiKey}` },
            body: JSON.stringify(xaiPayload),
            signal: AbortSignal.timeout(25000),
          });
          const data = await upstreamResp.json().catch(() => ({}));
          if (upstreamResp.ok) {
            const rawContent = data?.choices?.[0]?.message?.content;
            const text = typeof rawContent === 'string'
              ? rawContent
              : Array.isArray(rawContent)
                ? rawContent.map((part: { text?: string } | string) => (typeof part === 'string' ? part : part?.text || '')).join('')
                : '';
            return new Response(
              JSON.stringify({
                ok: true,
                model: candidateModel,
                text,
                candidates: [{ content: { parts: [{ text }] } }],
                usageMetadata: data?.usage ? {
                  promptTokenCount: data.usage.prompt_tokens,
                  candidatesTokenCount: data.usage.completion_tokens,
                  totalTokenCount: data.usage.total_tokens,
                } : null,
              }),
              { status: 200, headers: { ...responseHeaders, 'Content-Type': 'application/json' } }
            );
          }
          lastStatus = upstreamResp.status >= 400 && upstreamResp.status < 500 ? upstreamResp.status : 502;
          if (![404, 429].includes(upstreamResp.status) && upstreamResp.status < 500) {
            retryableFailure = false;
            break;
          }
          retryableFailure = true;
        } catch (modelErr: any) {
          if (modelErr?.name === 'TimeoutError' || modelErr?.name === 'AbortError') {
            lastStatus = 504;
            retryableFailure = true;
            continue;
          }
          throw modelErr;
        }
      }
    }

    if (geminiApiKey && rawProvider !== 'xai247') {
      const rawModel = String(body?.model || DEFAULT_MODEL).trim();
      const model = ALLOWED_MODELS.has(rawModel) ? rawModel : DEFAULT_MODEL;
      const candidateModels = [...new Set([model, ...FALLBACK_MODELS])].slice(0, MAX_MODEL_ATTEMPTS);
      finalModel = model;

      for (const candidateModel of candidateModels) {
        const upstreamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidateModel)}:generateContent`;
        try {
          const upstreamResp = await fetch(upstreamUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiApiKey },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(25000),
          });

          const data = await upstreamResp.json().catch(() => ({}));
          if (upstreamResp.ok) {
            finalData = data;
            finalModel = candidateModel;
            break;
          }
          lastStatus = upstreamResp.status >= 400 && upstreamResp.status < 500 ? upstreamResp.status : 502;
          if (![404, 429].includes(upstreamResp.status) && upstreamResp.status < 500) {
            retryableFailure = false;
            break;
          }
          retryableFailure = true;
        } catch (modelErr: any) {
          if (modelErr?.name === 'TimeoutError' || modelErr?.name === 'AbortError') {
            lastStatus = 504;
            retryableFailure = true;
            continue;
          }
          throw modelErr;
        }
      }
    }

    if (!finalData) {
      const status = lastStatus === 504 ? 504 : (retryableFailure ? 503 : lastStatus);
      const message = lastStatus === 504
        ? 'Kết nối tới AI API bị quá thời gian (timeout).'
        : (status >= 400 && status < 500 ? 'Yêu cầu AI không thành công.' : 'Dịch vụ AI tạm thời không khả dụng.');
      return new Response(
        JSON.stringify({ error: message }),
        { status, headers: { ...responseHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const text = finalData?.candidates?.[0]?.content?.parts
      ?.map((p: { text?: string }) => p?.text || '')
      .join('') || '';

    return new Response(
      JSON.stringify({
        ok: true,
        model: finalModel,
        text,
        candidates: finalData?.candidates || [],
        usageMetadata: finalData?.usageMetadata || null,
      }),
      { status: 200, headers: { ...responseHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err: any) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return new Response(
        JSON.stringify({ error: 'Kết nối tới AI API bị quá thời gian (timeout).' }),
        { status: 504, headers: { ...responseHeaders, 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({ error: 'Lỗi máy chủ khi gọi AI API.' }),
      { status: 500, headers: { ...responseHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
