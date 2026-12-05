import geminiHandler from '../../api/gemini.js';

export async function onRequest({ request, env }) {
    const headers = Object.fromEntries(request.headers.entries());
    const rawBody = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.text();
    const req = { method: request.method, headers, body: rawBody };
    const responseHeaders = new Headers();
    let statusCode = 200;
    let responseBody = '';
    const res = {
        setHeader(name, value) { responseHeaders.set(name, value); return this; },
        status(status) { statusCode = status; return this; },
        json(value) { responseHeaders.set('Content-Type', 'application/json; charset=utf-8'); responseBody = JSON.stringify(value); return this; },
        end() { responseBody = ''; return this; }
    };

    await geminiHandler(req, res, env);
    return new Response(responseBody, { status: statusCode, headers: responseHeaders });
}
