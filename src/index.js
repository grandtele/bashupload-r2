import mime from 'mime';
import { multipart, PART_SIZE, SESSION_PREFIX, SESSION_TTL } from './multipart.js';
import { expirationTime, formatBytes, uploadOptions, uploadResponse } from './uploads.js';

const staticPaths = new Set([
  '/', '/index.html', '/help.html', '/privacy.html', '/disclaimer.html',
  '/style.css', '/upload.css', '/mark.svg', '/computer.svg', '/site.js', '/upload.js', '/transfer.js', '/upload.sh',
]);

function cleanupDisabled(env) {
  return ['true', '1'].includes(String(env.NO_CLEANUP).trim().toLowerCase());
}

function authorized(request, env) {
  if (!env.PASSWORD) return true;
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Basic ')) return auth === env.PASSWORD;
  try {
    const credentials = atob(auth.slice(6));
    const colon = credentials.indexOf(':');
    return colon >= 0 && credentials.slice(colon + 1) === env.PASSWORD;
  } catch {
    return false;
  }
}

function getClientIP(request) {
  return request.headers.get('CF-Connecting-IP') || request.headers.get('X-Real-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0].trim() || 'unknown';
}

async function download(request, env, ctx, key) {
  if (key.startsWith(SESSION_PREFIX)) return new Response('File not found\n', { status: 404 });
  if (!authorized(request, env)) {
    return new Response('Unauthorized\n', {
      status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Password Required"' },
    });
  }
  const object = await env.R2_BUCKET.get(key);
  if (!object) return new Response('File not found\n', { status: 404 });
  const expires = expirationTime(object, env);
  if (expires !== null && Date.now() > expires) {
    await env.R2_BUCKET.delete(key);
    return new Response('File not found (expired)\n', { status: 404 });
  }
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('Content-Type', mime.getType(key) || 'application/octet-stream');
  headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  headers.set('Pragma', 'no-cache');
  headers.set('Expires', '0');
  if (object.customMetadata?.oneTime !== 'false') {
    headers.set('X-One-Time-Download', 'true');
    ctx.waitUntil((async () => {
      await new Promise(resolve => setTimeout(resolve, 100));
      await env.R2_BUCKET.delete(key);
    })().catch(error => console.error('[One-Time Download] Delete failed:', error)));
  } else {
    headers.set('X-Expiration-Download', 'true');
    if (expires !== null) headers.set('X-Expiration-Time', new Date(expires).toISOString());
  }
  return new Response(object.body, { headers });
}

function usage(origin) {
  return new Response(`BashUpload - One-time File Sharing Service

Usage
  curl ${origin} -T file.txt
  curl ${origin} -d "text content"
  curl -H "X-Expiration-Seconds: 3600" ${origin} -T file.txt

Large files or HTTP 413
  curl -fsS ${origin}/upload.sh -o upload.sh
  bash upload.sh ${origin} large-file.tar.gz

Files are deleted after the first download by default.
Set X-Expiration-Seconds to allow multiple downloads until expiration.
Use 3600 for one hour, 7200 for two hours or 86400 for one day.
`, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

export default {
  async scheduled(event, env) {
    if (cleanupDisabled(env)) return;
    const maxAge = parseInt(env.MAX_AGE || '3600', 10) * 1000;
    const now = Date.now();
    let cursor;
    do {
      const page = await env.R2_BUCKET.list({ limit: 1000, cursor, include: ['customMetadata'] });
      const expired = page.objects.filter(object => {
        if (object.key.startsWith(SESSION_PREFIX)) return now - object.uploaded.getTime() >= SESSION_TTL;
        const uploaded = object.customMetadata?.uploadTime ? Date.parse(object.customMetadata.uploadTime) : object.uploaded.getTime();
        return now > (expirationTime(object, env) ?? uploaded + maxAge);
      });
      if (expired.length) await env.R2_BUCKET.delete(expired.map(object => object.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const maxUploadSize = parseInt(env.MAX_UPLOAD_SIZE || '5368709120', 10);
    if (request.method === 'GET') {
      if (pathname === '/api/config') {
        return Response.json({
          maxAgeForMultiDownload: parseInt(env.MAX_AGE_FOR_MULTIDOWNLOAD || '86400', 10),
          maxUploadSize,
          partSize: PART_SIZE,
          maxAge: parseInt(env.MAX_AGE || '3600', 10),
          needPassword: Boolean(env.PASSWORD),
          contactEmail: env.CONTACT_EMAIL || '',
          allowLifetimeOverMaxAge: env.ALLOW_LIFETIME_OVER_MAX_AGE === 'true',
          noCleanup: cleanupDisabled(env),
        }, { headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET',
          'Access-Control-Allow-Headers': 'Content-Type',
        } });
      }
      const page = pathname.replace(/\/$/, '');
      if (page === '/terms' || page === '/tos') return Response.redirect(`${url.origin}/disclaimer`, 302);
      if (page === '/abuse' || page === '/contact') return Response.redirect(`${url.origin}/disclaimer#contact`, 302);
      if ((pathname === '/' || page === '/help') && /curl/i.test(request.headers.get('User-Agent') || '') &&
          !request.headers.get('Accept')?.includes('text/html')) return usage(url.origin);
      if (staticPaths.has(pathname) || ['/help', '/privacy', '/disclaimer'].includes(page)) {
        return env.ASSETS.fetch(request);
      }
      try {
        return await download(request, env, ctx, pathname.slice(1));
      } catch (error) {
        console.error('Download error:', error);
        return new Response('Download failed. Please try again.\n', { status: 500 });
      }
    }

    const isMultipart = pathname === '/api/multipart' || pathname.startsWith('/api/multipart/');
    if (!['PUT', 'POST'].includes(request.method) && !(isMultipart && request.method === 'DELETE')) {
      return new Response('Method Not Allowed\n', { status: 405 });
    }

    // Count one logical upload, including when it takes dozens of part requests.
    const startsUpload = !isMultipart || (pathname === '/api/multipart' && request.method === 'POST');
    if (startsUpload && env.UPLOAD_RATE_LIMITER) {
      try {
        const { success } = await env.UPLOAD_RATE_LIMITER.limit({ key: getClientIP(request) });
        if (!success) {
          return new Response('Upload rate limit exceeded. Please retry after 60 seconds.\n', {
            status: 429, headers: { 'Retry-After': '60' },
          });
        }
      } catch (error) {
        console.error('Rate limiter error:', error);
      }
    }
    if (!authorized(request, env)) return new Response('Unauthorized\n', { status: 401 });
    try {
      if (isMultipart) return await multipart(request, url, env, maxUploadSize);
      const length = request.headers.get('Content-Length');
      if (request.body && !/^\d+$/.test(length ?? '')) {
        return new Response('Upload failed: Content-Length is required.\n', { status: 411 });
      }
      if (Number(length) > maxUploadSize) {
        return new Response(`Upload failed: file too large. Max size is ${formatBytes(maxUploadSize)}.\n`, { status: 413 });
      }
      const upload = uploadOptions(request, env);
      const object = await env.R2_BUCKET.put(upload.key, request.body, upload.options);
      console.log(`[Upload] key=${upload.key} size=${formatBytes(object.size)} ip=${getClientIP(request)} oneTime=${!upload.seconds}`);
      return uploadResponse(url.origin, upload);
    } catch (error) {
      console.error('Upload error:', error);
      return new Response('Upload failed. Please try again.\n', { status: 500 });
    }
  },
};
