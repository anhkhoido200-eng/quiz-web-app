import { onRequest as onClientIpRequest } from './functions/api/client-ip.js';
import { onRequest as onGeminiRequest } from './functions/api/gemini.js';

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const pathname = url.pathname.replace(/\/+$/, '') || '/';

        if (pathname === '/api/client-ip') {
            return onClientIpRequest({ request, env });
        }

        if (pathname === '/api/gemini') {
            const configuredOrigins = String(env.ALLOWED_ORIGINS || '')
                .split(',')
                .map((item) => item.trim())
                .filter(Boolean);
            const mergedOrigins = [...new Set([url.origin, ...configuredOrigins])].join(',');
            return onGeminiRequest({
                request,
                env: { ...env, ALLOWED_ORIGINS: mergedOrigins },
            });
        }

        if (pathname.startsWith('/api/')) {
            return Response.json(
                { error: 'Not Found' },
                { status: 404, headers: { 'Cache-Control': 'no-store' } },
            );
        }

        if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
            return env.ASSETS.fetch(request);
        }

        return new Response('Not Found', { status: 404 });
    },
};
