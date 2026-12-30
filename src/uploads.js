import mime from 'mime';

export function formatBytes(bytes) {
  if (!bytes) return '0B';
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return Number((bytes / (1024 ** i)).toFixed(2)) + ['B', 'KB', 'MB', 'GB', 'TB'][i];
}

function formatDuration(seconds) {
  const units = { hour: 3600, minute: 60, second: 1 };
  const parts = [];
  for (const [name, length] of Object.entries(units)) {
    const count = Math.floor(seconds / length);
    if (count) parts.push(`${count} ${name}${count === 1 ? '' : 's'}`);
    seconds %= length;
  }
  return parts.join(' ');
}

// Preserve the six-character, base-36 format of existing direct links.
function shortId() {
  const range = 36 ** 6;
  const random = new Uint32Array(1);
  do { crypto.getRandomValues(random); } while (random[0] >= range);
  return random[0].toString(36).padStart(6, '0');
}

export function uploadOptions(request, env, multipart = false) {
  const text = !multipart && request.method === 'POST';
  const contentType = text ? 'text/plain; charset=utf-8' : request.headers.get('Content-Type') || 'application/octet-stream';
  const extension = text ? 'txt' : mime.getExtension(contentType);
  const id = multipart ? crypto.randomUUID().replaceAll('-', '').slice(0, 16) : shortId();
  const key = extension ? `${id}.${extension}` : id;
  const requested = parseInt(request.headers.get('X-Expiration-Seconds') || '0', 10);
  const limit = parseInt(env.MAX_AGE_FOR_MULTIDOWNLOAD || '86400', 10);
  const limited = env.ALLOW_LIFETIME_OVER_MAX_AGE !== 'true' && requested > limit;
  const seconds = limited ? limit : requested > 0 ? requested : 0;
  const customMetadata = { oneTime: String(!seconds) };
  if (seconds) customMetadata.expirationSeconds = String(seconds);
  // Multipart metadata is fixed at creation. Start its lifetime at completion instead.
  if (!multipart) {
    customMetadata.uploadTime = new Date().toISOString();
    if (seconds) customMetadata.expirationTime = new Date(Date.now() + seconds * 1000).toISOString();
  }
  return { key, seconds, limited, options: { httpMetadata: { contentType }, customMetadata } };
}

export function expirationTime(object, env) {
  const metadata = object.customMetadata || {};
  if (!metadata.expirationTime && !metadata.expirationSeconds) return null;
  const start = metadata.uploadTime ? Date.parse(metadata.uploadTime) : object.uploaded.getTime();
  const end = metadata.expirationTime ? Date.parse(metadata.expirationTime) : start + Number(metadata.expirationSeconds) * 1000;
  if (env.ALLOW_LIFETIME_OVER_MAX_AGE === 'true') return end;
  return Math.min(end, start + parseInt(env.MAX_AGE_FOR_MULTIDOWNLOAD || '86400', 10) * 1000);
}

export function uploadResponse(origin, { key, seconds, limited }) {
  let message = `\n\n${origin}/${key}\n\n`;
  if (seconds) {
    const duration = formatDuration(seconds);
    message += `This file can be downloaded multiple times for ${duration}.\n`;
    if (limited) message += `Requested expiration exceeded the server limit and was reduced to ${duration}.\n`;
  } else {
    message += 'This file can only be downloaded once. It will be deleted after download.\n';
  }
  return new Response(message, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-One-Time-Upload': String(!seconds),
      'Cache-Control': 'no-store',
    },
  });
}
