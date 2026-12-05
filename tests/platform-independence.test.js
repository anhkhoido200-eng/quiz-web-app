const test = require('node:test');
const assert = require('node:assert/strict');

const clientIpHandler = require('../api/client-ip.js');
const geminiHandler = require('../api/gemini.js');

function mockResponse() {
  return {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    end() { return this; }
  };
}

test('Node client IP endpoint prioritizes platform headers and parses forwarded lists', () => {
  for (const [headers, expected] of [
    [{ 'cf-connecting-ip': ' 203.0.113.1 ', 'x-real-ip': '203.0.113.5' }, '203.0.113.1'],
    [{ 'x-vercel-forwarded-for': '198.51.100.1, 10.0.0.1' }, '198.51.100.1'],
    [{ 'x-forwarded-for': '192.0.2.1, 10.0.0.1' }, '192.0.2.1'],
    [{ 'x-real-ip': '192.0.2.2' }, '192.0.2.2']
  ]) {
    const res = mockResponse();
    clientIpHandler({ headers }, res);
    assert.equal(res.body.ip, expected);
  }
});

test('Cloudflare client IP endpoint extracts supported headers', async () => {
  const { onRequest } = await import('../functions/api/client-ip.js');
  for (const [headers, expected] of [
    [['cf-connecting-ip', '203.0.113.3'], '203.0.113.3'],
    [['x-vercel-forwarded-for', '198.51.100.2, 10.0.0.1'], '198.51.100.2'],
    [['x-forwarded-for', '192.0.2.3, 10.0.0.1'], '192.0.2.3'],
    [['x-real-ip', '192.0.2.4'], '192.0.2.4']
  ]) {
    const response = await onRequest({ request: new Request('https://example.test/api/client-ip', { headers: [headers] }) });
    assert.equal((await response.json()).ip, expected);
  }
});

test('Gemini rate limiter uses cf-connecting-ip', () => {
  const { rateLimited } = geminiHandler;
  const headers = { 'cf-connecting-ip': `test-${Date.now()}-${Math.random()}` };
  for (let i = 0; i < 30; i += 1) assert.equal(rateLimited({ headers }), false);
  assert.equal(rateLimited({ headers }), true);
});

test('Gemini handler falls back to OpenAI-compatible API without network access', async () => {
  const envKeys = [
    'GEMINI_API_KEY', 'XAI247_API_KEY', 'XAI247_BASE_URL', 'XAI247_MODELS', 'XAI247_MODEL',
    'AI_PROVIDER', 'AI_FALLBACK_BASE_URL', 'AI_FALLBACK_API_KEY', 'AI_FALLBACK_MODEL', 'ALLOWED_ORIGINS'
  ];
  const savedEnv = Object.fromEntries(envKeys.map((name) => [name, process.env[name]]));
  const originalFetch = global.fetch;
  process.env.GEMINI_API_KEY = '';
  process.env.XAI247_API_KEY = '';
  process.env.XAI247_BASE_URL = '';
  process.env.AI_PROVIDER = '';
  process.env.AI_FALLBACK_BASE_URL = 'https://mock.invalid/v1';
  process.env.AI_FALLBACK_API_KEY = 'test-key';
  process.env.AI_FALLBACK_MODEL = 'mock-model';
  process.env.ALLOWED_ORIGINS = 'https://quiz.test';
  let calledUrl;
  global.fetch = async (url, options) => {
    calledUrl = url;
    assert.equal(options.headers.Authorization, 'Bearer test-key');
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'mock answer' } }], usage: { total_tokens: 7 } }) };
  };
  try {
    const res = mockResponse();
    await geminiHandler({
      method: 'POST',
      headers: { origin: 'https://quiz.test', 'content-length': '0', 'cf-connecting-ip': `fallback-${Date.now()}` },
      body: { prompt: 'hello' }
    }, res);
    assert.equal(calledUrl, 'https://mock.invalid/v1/chat/completions');
    assert.deepEqual(res.body, {
      ok: true, model: 'mock-model', text: 'mock answer',
      candidates: [{ content: { parts: [{ text: 'mock answer' }] } }],
      usageMetadata: { promptTokenCount: undefined, candidatesTokenCount: undefined, totalTokenCount: 7 }
    });
  } finally {
    global.fetch = originalFetch;
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('XAI247_API_KEY takes priority over GEMINI_API_KEY and maps prompt/systemInstruction/config', async () => {
  const originalFetch = global.fetch;
  let capturedRequest = null;
  global.fetch = async (url, options) => {
    capturedRequest = { url, options, body: JSON.parse(options.body) };
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'giai thich xai247' } }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }
      })
    };
  };
  try {
    const res = mockResponse();
    await geminiHandler({
      method: 'POST',
      headers: { origin: 'https://quiz.test', 'content-length': '0', 'cf-connecting-ip': `xai-priority-${Date.now()}` },
      body: {
        model: 'xai247/gpt-6-luna',
        systemInstruction: 'Bạn là gia sư.',
        contents: [{ role: 'user', parts: [{ text: 'Câu hỏi test' }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 700 }
      }
    }, res, {
      ALLOWED_ORIGINS: 'https://quiz.test',
      XAI247_API_KEY: 'sk-xai-mock-key',
      GEMINI_API_KEY: 'AIza-old-gemini-key'
    });
    assert.equal(capturedRequest.url, 'https://xai247.xyz/v1/chat/completions');
    assert.equal(capturedRequest.options.headers.Authorization, 'Bearer sk-xai-mock-key');
    assert.deepEqual(capturedRequest.body, {
      model: 'gpt-6-luna',
      messages: [
        { role: 'system', content: 'Bạn là gia sư.' },
        { role: 'user', content: 'Câu hỏi test' }
      ],
      max_tokens: 700,
      temperature: 0.2
    });
    assert.deepEqual(res.body, {
      ok: true,
      model: 'gpt-6-luna',
      text: 'giai thich xai247',
      candidates: [{ content: { parts: [{ text: 'giai thich xai247' }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 }
    });
  } finally {
    global.fetch = originalFetch;
  }
});

test('XAI247 falls back to deepseek-v4.1-flash-1017 when primary model returns 429', async () => {
  const originalFetch = global.fetch;
  const calledModels = [];
  global.fetch = async (url, options) => {
    assert.equal(url, 'https://xai247.xyz/v1/chat/completions');
    const body = JSON.parse(options.body);
    calledModels.push(body.model);
    if (body.model === 'gpt-6-luna') {
      return { ok: false, status: 429, json: async () => ({ error: { message: 'rate limit' } }) };
    }
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'fallback ok' } }], usage: { total_tokens: 12 } })
    };
  };
  try {
    const res = mockResponse();
    await geminiHandler({
      method: 'POST',
      headers: { origin: 'https://quiz.test', 'content-length': '0', 'cf-connecting-ip': `xai-retry-${Date.now()}` },
      body: { model: 'gpt-6-luna', prompt: 'test fallback' }
    }, res, {
      ALLOWED_ORIGINS: 'https://quiz.test',
      XAI247_API_KEY: 'sk-xai-mock-key'
    });
    assert.deepEqual(calledModels, ['gpt-6-luna', 'deepseek-v4.1-flash-1017']);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.model, 'deepseek-v4.1-flash-1017');
    assert.equal(res.body.text, 'fallback ok');
  } finally {
    global.fetch = originalFetch;
  }
});

test('GEMINI_API_KEY starting with sk- routes automatically to XAI247', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, auth: options.headers.Authorization, body: JSON.parse(options.body) });
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'routed via sk key' } }], usage: { total_tokens: 9 } })
    };
  };
  try {
    const res = mockResponse();
    await geminiHandler({
      method: 'POST',
      headers: { origin: 'https://quiz.test', 'content-length': '0', 'cf-connecting-ip': `xai-sk-${Date.now()}` },
      body: { model: 'gemini-2.5-flash', prompt: 'hello xai' }
    }, res, {
      ALLOWED_ORIGINS: 'https://quiz.test',
      GEMINI_API_KEY: 'sk-user-pasted-into-gemini-env'
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://xai247.xyz/v1/chat/completions');
    assert.equal(calls[0].auth, 'Bearer sk-user-pasted-into-gemini-env');
    assert.equal(calls[0].body.model, 'gpt-6-luna');
    assert.equal(res.body.ok, true);
    assert.equal(res.body.text, 'routed via sk key');
  } finally {
    global.fetch = originalFetch;
  }
});

test('XAI247 accepts long Admin AI systemInstruction (15000 chars) and rejects >64000 chars', async () => {
  const originalFetch = global.fetch;
  let capturedSystemLength = 0;
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    capturedSystemLength = body.messages[0].content.length;
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'admin ok' } }], usage: { total_tokens: 25 } })
    };
  };
  try {
    const okRes = mockResponse();
    await geminiHandler({
      method: 'POST',
      headers: { origin: 'https://quiz.test', 'content-length': '0', 'cf-connecting-ip': `admin-ok-${Date.now()}` },
      body: {
        model: 'gpt-6-luna',
        systemInstruction: 'x'.repeat(15000),
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }]
      }
    }, okRes, {
      ALLOWED_ORIGINS: 'https://quiz.test',
      XAI247_API_KEY: 'sk-xai-mock-key'
    });
    assert.equal(okRes.statusCode, 200);
    assert.equal(capturedSystemLength, 15000);
    assert.equal(okRes.body.text, 'admin ok');

    const tooLongRes = mockResponse();
    await geminiHandler({
      method: 'POST',
      headers: { origin: 'https://quiz.test', 'content-length': '0', 'cf-connecting-ip': `admin-long-${Date.now()}` },
      body: {
        model: 'gpt-6-luna',
        systemInstruction: 'y'.repeat(65000),
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }]
      }
    }, tooLongRes, {
      ALLOWED_ORIGINS: 'https://quiz.test',
      XAI247_API_KEY: 'sk-xai-mock-key'
    });
    assert.equal(tooLongRes.statusCode, 413);
    assert.equal(tooLongRes.body.error, 'System instruction is too long.');
  } finally {
    global.fetch = originalFetch;
  }
});
