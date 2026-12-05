function firstHeader(request, name) {
    return String(request.headers.get(name) || '').split(',')[0].trim();
}

export async function onRequest({ request }) {
    const ip = firstHeader(request, 'cf-connecting-ip')
        || firstHeader(request, 'x-vercel-forwarded-for')
        || firstHeader(request, 'x-forwarded-for')
        || firstHeader(request, 'x-real-ip');
    return Response.json({ ip }, { headers: { 'Cache-Control': 'no-store' } });
}

export function getClientIp(headers) {
    return String(headers.get('cf-connecting-ip') || '').split(',')[0].trim()
        || String(headers.get('x-vercel-forwarded-for') || '').split(',')[0].trim()
        || String(headers.get('x-forwarded-for') || '').split(',')[0].trim()
        || String(headers.get('x-real-ip') || '').split(',')[0].trim();
}
