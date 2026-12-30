import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import worker from '../src/index.js';
import { PART_SIZE, SESSION_PREFIX, SESSION_TTL } from '../src/multipart.js';

const root = '/api/multipart';
const origin = 'https://upload.test';

function fixture(overrides = {}) {
  const objects = new Map();
  const pending = [];
  const parts = [];
  const upload = {
    uploadId: 'storage-id',
    async uploadPart(number, body) {
      parts[number - 1] = await new Response(body).bytes();
      return { etag: 'x'.repeat(170) + number };
    },
    async complete(tags) {
      assert.deepEqual(tags, parts.map((_, i) => ({ partNumber: i + 1, etag: 'x'.repeat(170) + (i + 1) })));
      await bucket.put(upload.key, new Blob(parts), upload.options);
    },
    async abort() { upload.aborted = true; },
  };
  const bucket = {
    async createMultipartUpload(key, options) { return Object.assign(upload, { key, options }); },
    resumeMultipartUpload(key, id) {
      assert.equal(key, upload.key);
      assert.equal(id, upload.uploadId);
      return upload;
    },
    async put(key, body, options) {
      const data = await new Response(body).bytes();
      const object = {
        key, ...options, body: data, size: data.length, uploaded: new Date(),
        json: () => new Response(data).json(), writeHttpMetadata() {},
      };
      objects.set(key, object);
      return object;
    },
    async get(key) { return objects.get(key); },
    async delete(keys) { for (const key of [keys].flat()) objects.delete(key); },
    async list() { return { objects: [...objects.values()] }; },
  };
  const env = { R2_BUCKET: bucket, ...overrides };
  const request = (method, path, headers = {}, body) => {
    const req = new Request(new URL(path, origin), { method, headers, body });
    if (body !== undefined) req.headers.set('Content-Length', String(Buffer.byteLength(body)));
    return worker.fetch(req, env, { waitUntil: promise => pending.push(promise) });
  };
  return { request, env, objects, pending, upload };
}

test('English help, text uploads, one-time download and deletion', async () => {
  const { request, pending } = fixture();
  const help = await request('GET', '/', { 'User-Agent': 'curl' });
  assert.match(await help.text(), /bash upload.sh/);
  const response = await request('POST', '/', {}, 'hello');
  assert.equal(response.headers.get('X-One-Time-Upload'), 'true');
  const message = await response.text();
  assert.doesNotMatch(message, /\p{Script=Han}/u);
  assert.match(message, /only be downloaded once/);
  const link = message.trim().split('\n')[0];
  assert.match(link, /\.txt$/);
  assert.equal(await (await request('GET', link)).text(), 'hello');
  await Promise.all(pending);
  assert.equal((await request('GET', link)).status, 404);
});

test('multipart counts once, validates parts, assembles one link and enforces expiration', async () => {
  let starts = 0;
  const { request, objects, upload } = fixture({
    PASSWORD: 'test', MAX_AGE_FOR_MULTIDOWNLOAD: '61',
    UPLOAD_RATE_LIMITER: { limit: () => ({ success: ++starts === 1 }) },
  });
  const init = await request('POST', root, {
    Authorization: 'test', 'X-Upload-Size': String(PART_SIZE + 4), 'X-Expiration-Seconds': '3600',
  });
  assert.equal(init.status, 201);
  const [token, size] = (await init.text()).trim().split(' ');
  assert.equal(Number(size), PART_SIZE);
  const headers = { Authorization: 'test', 'X-Upload-Token': token };
  assert.equal((await request('GET', '/' + SESSION_PREFIX + token, headers)).status, 404);
  assert.equal((await request('PUT', `${root}/2`, { 'X-Upload-Token': token }, 'tail')).status, 401);
  assert.equal((await request('PUT', `${root}/1`, headers, 'short')).status, 400);
  assert.equal((await request('PUT', `${root}/3`, headers, 'tail')).status, 400);
  assert.equal((await request('POST', `${root}/complete`, headers, 'missing')).status, 400);
  const first = await request('PUT', `${root}/1`, headers, new Uint8Array(PART_SIZE));
  const last = await request('PUT', `${root}/2`, headers, 'tail');
  const done = await request('POST', `${root}/complete`, headers, await first.text() + await last.text());
  assert.equal(done.status, 200);
  assert.equal(starts, 1);
  assert.equal(objects.size, 1);
  assert.match(await done.text(), /reduced to 1 minute 1 second/);
  const link = '/' + upload.key;
  const download = await request('GET', link, headers);
  assert.equal(download.headers.get('X-Expiration-Download'), 'true');
  assert.equal(new TextDecoder().decode((await download.bytes()).slice(-4)), 'tail');
  assert.equal((await request('GET', link, headers)).status, 200);
  objects.get(upload.key).uploaded = new Date(Date.now() - 62000);
  assert.equal((await request('GET', link, headers)).status, 404);
  const blocked = await request('PUT', '/', headers, 'other');
  assert.equal(blocked.status, 429);
  assert.doesNotMatch(await blocked.text(), /\p{Script=Han}/u);
});

test('size limits, cancellation and expiry keep unfinished sessions private', async () => {
  const { request, env, objects, upload } = fixture({ MAX_UPLOAD_SIZE: '5', MAX_AGE: '1' });
  assert.equal((await request('PUT', '/', {}, '123456')).status, 413);
  assert.equal((await request('POST', root, { 'X-Upload-Size': '6' })).status, 413);
  assert.equal((await request('POST', root)).status, 400);
  const start = async () => (await (await request('POST', root, { 'X-Upload-Size': '5' })).text()).split(' ')[0];
  const headers = { 'X-Upload-Token': await start() };
  assert.equal((await request('DELETE', root, headers)).status, 204);
  assert.ok(upload.aborted);
  assert.equal((await request('PUT', `${root}/1`, headers, '12345')).status, 404);
  const name = SESSION_PREFIX + await start();
  objects.get(name).uploaded = new Date(Date.now() - 2000);
  await worker.scheduled({}, env);
  assert.ok(objects.has(name));
  objects.get(name).uploaded = new Date(Date.now() - SESSION_TTL);
  await worker.scheduled({}, env);
  assert.equal(objects.size, 0);
});

test('browser and Go assets match and contain only the English interface', async () => {
  const assets = await readdir('public');
  assert.deepEqual(assets.sort(), (await readdir('docker/go/public')).sort());
  for (const name of assets) {
    const source = await readFile(`public/${name}`, 'utf8');
    assert.equal(source, await readFile(`docker/go/public/${name}`, 'utf8'));
    assert.doesNotMatch(source, /\p{Script=Han}/u);
  }
});

test('help, policies and assets are public without exposing protected downloads', async () => {
  const { request } = fixture({
    PASSWORD: 'private-password', CONTACT_EMAIL: 'help@example.org', NO_CLEANUP: 'true',
    ASSETS: { fetch: req => new Response(new URL(req.url).pathname) },
  });
  const assets = (await readdir('public')).map(name => '/' + name);
  for (const path of ['/help', '/help/', '/disclaimer', '/privacy', ...assets]) {
    assert.equal(await (await request('GET', path)).text(), path);
  }
  const config = await (await request('GET', '/api/config')).json();
  assert.equal(config.needPassword, true);
  assert.equal(config.contactEmail, 'help@example.org');
  assert.equal(config.noCleanup, true);
  assert.doesNotMatch(JSON.stringify(config), /private-password/);
  assert.equal((await request('GET', '/abc123.html')).status, 401);
  assert.equal((await request('PUT', '/help', {}, 'test')).status, 401);
});

test('terms and abuse aliases point to the local policy and curl can read help', async () => {
  const { request } = fixture();
  for (const path of ['/tos', '/terms', '/contact', '/abuse']) {
    const res = await request('GET', path);
    assert.equal(res.status, 302);
    const anchor = ['/contact', '/abuse'].includes(path) ? '#contact' : '';
    assert.equal(res.headers.get('Location'), `${origin}/disclaimer${anchor}`);
  }
  const help = await request('GET', '/help', { 'User-Agent': 'curl/8' });
  assert.match(help.headers.get('Content-Type'), /^text\/plain/);
  assert.ok((await help.text()).includes(`curl ${origin} -T file.txt`));
});
