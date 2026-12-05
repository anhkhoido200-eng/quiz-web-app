function firstHeader(req, name) {
    const value = req.headers?.[name];
    return String(value || '').split(',')[0].trim();
}

module.exports = function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const ip = firstHeader(req, 'cf-connecting-ip')
        || firstHeader(req, 'x-vercel-forwarded-for')
        || firstHeader(req, 'x-forwarded-for')
        || firstHeader(req, 'x-real-ip');
    return res.status(200).json({ ip });
};

module.exports.getClientIp = (headers) => String(headers?.['cf-connecting-ip'] || '').split(',')[0].trim()
    || String(headers?.['x-vercel-forwarded-for'] || '').split(',')[0].trim()
    || String(headers?.['x-forwarded-for'] || '').split(',')[0].trim()
    || String(headers?.['x-real-ip'] || '').split(',')[0].trim();
