/* Thock — CORS proxy for coin logos.
   CoinGecko's image CDN sends no Access-Control-Allow-Origin, so drawing logos
   onto the share-card canvas would taint it and block PNG export. This function
   re-serves the image from our own origin with CORS + long edge caching. */

const ALLOWED_HOSTS = /^(coin-images|assets)\.coingecko\.com$/;

export async function onRequestGet({request}) {
  const u = new URL(request.url).searchParams.get('u');
  let target;
  try { target = new URL(u); } catch { return new Response('bad url', {status: 400}); }
  if (target.protocol !== 'https:' || !ALLOWED_HOSTS.test(target.hostname)) {
    return new Response('forbidden host', {status: 400});
  }
  const upstream = await fetch(target.toString(), {
    cf: {cacheTtl: 604800, cacheEverything: true},
  });
  if (!upstream.ok) return new Response('upstream ' + upstream.status, {status: 502});
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': upstream.headers.get('Content-Type') || 'image/png',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=604800, immutable',
    },
  });
}
