import { formatBytes, uploadOptions, uploadResponse } from './uploads.js';

export const PART_SIZE = 16 * 1024 * 1024;
export const SESSION_PREFIX = '.multipart/';
export const SESSION_TTL = 24 * 60 * 60 * 1000;
const ROOT = '/api/multipart';

// A private, random token selects an immutable manifest. Clients cannot choose
// the destination key, change the total size or supply their own R2 upload ID.
async function startUpload(request, env, maxSize) {
  const size = Number(request.headers.get('X-Upload-Size'));
  if (!Number.isSafeInteger(size) || size <= 0) {
    return new Response('A positive X-Upload-Size in bytes is required.\n', { status: 400 });
  }
  const limit = Math.min(maxSize, PART_SIZE * 10000);
  if (size > limit) {
    return new Response(`File too large. Maximum size is ${formatBytes(limit)}.\n`, { status: 413 });
  }
  const bucket = env.R2_BUCKET;
  const { key, seconds, limited, options } = uploadOptions(request, env, true);
  const upload = await bucket.createMultipartUpload(key, options);
  const token = crypto.randomUUID().replaceAll('-', '');
  try {
    await bucket.put(SESSION_PREFIX + token, JSON.stringify({ key, uploadId: upload.uploadId, size, seconds, limited }));
  } catch (error) {
    await upload.abort();
    throw error;
  }
  return new Response(`${token} ${PART_SIZE}\n`, { status: 201, headers: { 'Cache-Control': 'no-store' } });
}

export async function multipart(request, url, env, maxSize) {
  const { pathname } = url;
  if (request.method === 'POST' && pathname === ROOT) return startUpload(request, env, maxSize);
  const part = request.method === 'PUT' && pathname.match(/^\/api\/multipart\/([1-9]\d{0,4})$/);
  const complete = request.method === 'POST' && pathname === `${ROOT}/complete`;
  const abort = request.method === 'DELETE' && pathname === ROOT;
  if (!part && !complete && !abort) return new Response('Invalid upload operation.\n', { status: 405 });

  const bucket = env.R2_BUCKET;
  const token = request.headers.get('X-Upload-Token') || '';
  if (!/^[a-f0-9]{32}$/.test(token)) return new Response('Invalid upload token.\n', { status: 400 });
  const name = SESSION_PREFIX + token;
  const object = await bucket.get(name);
  if (!object || Date.now() - object.uploaded.getTime() >= SESSION_TTL) {
    return new Response('Upload session not found or expired.\n', { status: 404 });
  }
  const session = await object.json();
  const upload = bucket.resumeMultipartUpload(session.key, session.uploadId);
  if (abort) {
    await upload.abort();
    await bucket.delete(name);
    return new Response(null, { status: 204 });
  }
  if (session.size > maxSize) return new Response('File too large.\n', { status: 413 });
  const count = Math.ceil(session.size / PART_SIZE);
  const length = request.headers.get('Content-Length');
  if (!length || !request.body) return new Response('Content-Length and body required.\n', { status: 411 });
  if (part) {
    const number = Number(part[1]);
    const expected = Math.min(PART_SIZE, session.size - (number - 1) * PART_SIZE);
    if (number > count || Number(length) !== expected) {
      return new Response('Incorrect part number or size.\n', { status: 400 });
    }
    // R2 needs the original request stream with a known length.
    const uploaded = await upload.uploadPart(number, request.body);
    return new Response(`${uploaded.etag}\n`);
  }

  // Only the bounded list of ETags is buffered. Require every part in order.
  if (Number(length) > count * 513) return new Response('Part list too large.\n', { status: 413 });
  const tags = (await request.text()).trim().split('\n');
  if (tags.length !== count || tags.some(tag => !/^[\x21-\x7e]{1,512}$/.test(tag))) {
    return new Response('Invalid or incomplete part list.\n', { status: 400 });
  }
  await upload.complete(tags.map((etag, i) => ({ partNumber: i + 1, etag })));
  // A cleanup failure must not hide a successfully completed download link.
  await bucket.delete(name).catch(() => console.error('Could not remove the completed upload session.'));
  return uploadResponse(url.origin, session);
}
