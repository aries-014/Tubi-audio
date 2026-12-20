const ALLOWED_PROTOCOLS = new Set(['https:', 'http:']);
const DEFAULT_ALLOWED_HOSTS = ['www.soundhelix.com', 'cdn.example.com'];
const DEFAULT_ALLOWED_ORIGINS = ['https://pwa-audio-app.pages.dev', 'http://localhost:8788', 'http://127.0.0.1:8788'];

const getCsvList = (raw, fallback) => (!raw || typeof raw !== 'string') ? fallback : raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const getExactCsvList = (raw, fallback) => (!raw || typeof raw !== 'string') ? fallback : raw.split(',').map((s) => s.trim()).filter(Boolean);

function isHostAllowed(hostname, allowedHosts) {
  const host = hostname.toLowerCase();
  return allowedHosts.some((rule) => rule.startsWith('*.') ? (host.endsWith(rule.slice(1)) && host.length > rule.length - 1) : host === rule);
}
function isM3u8Request(contentType, targetUrl) {
  const mime = (contentType || '').split(';')[0].trim().toLowerCase();
  return ['application/vnd.apple.mpegurl','application/x-mpegurl','audio/mpegurl','audio/x-mpegurl'].includes(mime) || new URL(targetUrl).pathname.toLowerCase().endsWith('.m3u8');
}
function normalizeAudioMime(upstreamMime, targetUrl) {
  const mime = (upstreamMime || '').split(';')[0].trim().toLowerCase();
  if (isM3u8Request(mime, targetUrl)) return 'application/vnd.apple.mpegurl';
  if (!mime || mime === 'application/octet-stream') {
    const p = new URL(targetUrl).pathname.toLowerCase();
    if (p.endsWith('.m4a') || p.endsWith('.mp4') || p.endsWith('.m4s')) return 'audio/mp4';
    if (p.endsWith('.mp3')) return 'audio/mpeg';
    if (p.endsWith('.aac')) return 'audio/aac';
  }
  return mime || 'application/octet-stream';
}
const toProxyUrl = (origin, base, rawUri) => `${origin}/?url=${encodeURIComponent(new URL(rawUri.trim(), base).toString())}`;
function rewriteM3u8Playlist(text, baseUrl, proxyOrigin) {
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${toProxyUrl(proxyOrigin, baseUrl, uri)}"`);
    return toProxyUrl(proxyOrigin, baseUrl, t);
  }).join('\n');
}
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = getExactCsvList(env?.ALLOWED_ORIGINS, DEFAULT_ALLOWED_ORIGINS);
  const headers = {
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Content-Type',
    'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length, X-Proxy-Cache, X-Proxy-Playlist-Rewritten, X-Proxy-Upstream-Status, X-Proxy-Req-Range, X-Proxy-Raw-Mime, X-Proxy-Mime-Normalized, X-Proxy-Range-Warning',
    'Vary': 'Origin',
  };
  if (allowed.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}
const jsonError = (status, message, request, env) => new Response(JSON.stringify({ error: message }), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(request, env) } });

export default {
  async fetch(request, env, ctx) {
    const reqUrl = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    if (reqUrl.pathname === '/health') return new Response('ok', { headers: corsHeaders(request, env) });

    const target = reqUrl.searchParams.get('url');
    if (!target) return jsonError(400, 'Missing ?url= query parameter', request, env);

    let parsedTarget;
    try { parsedTarget = new URL(target); } catch { return jsonError(400, 'Invalid target URL', request, env); }
    if (!ALLOWED_PROTOCOLS.has(parsedTarget.protocol)) return jsonError(400, 'Unsupported protocol', request, env);
    if (!isHostAllowed(parsedTarget.hostname, getCsvList(env?.ALLOWED_HOSTS, DEFAULT_ALLOWED_HOSTS))) return jsonError(403, `Host not allowed: ${parsedTarget.hostname}`, request, env);

    const rangeHeader = request.headers.get('Range');
    const upstreamHeaders = new Headers({ 'User-Agent': request.headers.get('User-Agent') || 'Mozilla/5.0' });
    if (rangeHeader) upstreamHeaders.set('Range', rangeHeader);

    const isLikelyM3u8 = parsedTarget.pathname.toLowerCase().endsWith('.m3u8');
    const cacheKey = new Request(reqUrl.toString(), { method: 'GET' });
    const cache = caches.default;

    if (request.method === 'GET' && isLikelyM3u8 && !rangeHeader) {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const h = new Headers(cached.headers); h.set('X-Proxy-Cache', 'HIT');
        return new Response(cached.body, { status: cached.status, headers: h });
      }
    }

    const upstreamRes = await fetch(parsedTarget.toString(), { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers: upstreamHeaders, redirect: 'follow' });
    const effectiveUrl = upstreamRes.url || parsedTarget.toString();
    const rawMime = upstreamRes.headers.get('Content-Type') || '';
    const isPlaylist = isM3u8Request(rawMime, effectiveUrl);
    const normalizedMime = normalizeAudioMime(rawMime, effectiveUrl);

    const resHeaders = new Headers(corsHeaders(request, env));
    resHeaders.set('Content-Type', normalizedMime);
    resHeaders.set('X-Proxy-Upstream-Status', String(upstreamRes.status));
    resHeaders.set('X-Proxy-Req-Range', rangeHeader || 'none');
    resHeaders.set('X-Proxy-Raw-Mime', rawMime || 'missing');
    resHeaders.set('X-Proxy-Mime-Normalized', normalizedMime);
    resHeaders.set('X-Proxy-Playlist-Rewritten', isPlaylist ? '1' : '0');

    if (isPlaylist) {
      resHeaders.set('Cache-Control', 'public, max-age=10, s-maxage=15');
      resHeaders.delete('Content-Length');
      if (request.method === 'HEAD') return new Response(null, { status: upstreamRes.status, headers: resHeaders });
      const rewritten = rewriteM3u8Playlist(await upstreamRes.text(), effectiveUrl, reqUrl.origin);
      if (upstreamRes.ok && !rangeHeader) {
        const ch = new Headers(resHeaders); ch.set('X-Proxy-Cache', 'MISS');
        ctx.waitUntil(cache.put(cacheKey, new Response(rewritten, { status: upstreamRes.status, headers: ch })));
      }
      resHeaders.set('X-Proxy-Cache', 'MISS');
      return new Response(rewritten, { status: upstreamRes.status, headers: resHeaders });
    }

    resHeaders.set('Accept-Ranges', upstreamRes.headers.get('Accept-Ranges') || 'bytes');
    if (upstreamRes.headers.get('Content-Range')) resHeaders.set('Content-Range', upstreamRes.headers.get('Content-Range'));
    if (upstreamRes.headers.get('Content-Length')) resHeaders.set('Content-Length', upstreamRes.headers.get('Content-Length'));
    resHeaders.set('X-Proxy-Range-Warning', rangeHeader && upstreamRes.status !== 206 ? 'upstream-ignored-range-returned-non-206' : 'ok');
    return new Response(request.method === 'HEAD' ? null : upstreamRes.body, { status: upstreamRes.status, statusText: upstreamRes.statusText, headers: resHeaders });
  },
};
