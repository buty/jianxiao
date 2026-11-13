import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, stat, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, randomBytes, createCipheriv } from 'node:crypto';
import { createApplication, configFromEnvironment } from '../server/app.mjs';
import { createProvider, ProviderError } from '../server/provider.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const source = `data:image/png;base64,${png.toString('base64')}`;
const password = 'integration-password-123';

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, options = {}) {
  const directory = options.directory || await mkdtemp(join(tmpdir(), 'jianxiao-test-'));
  const config = configFromEnvironment({ DATA_DIR: directory, ADMIN_PASSWORD: password, AI_API_KEY: 'test-only-secret', ...options.env });
  const app = await createApplication(config, options.dependencies);
  const url = await listen(app.server);
  config.publicURL = url;
  let stopped = false;
  t.after(async () => {
    if (!stopped) await app.close();
    if (!options.directory) await rm(directory, { recursive: true, force: true });
  });
  async function request(path, { cookie, method = 'GET', body, origin = url, headers = {} } = {}) {
    const response = await fetch(url + path, {
      method,
      headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const type = response.headers.get('content-type') || '';
    const data = type.includes('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer());
    return { response, data, status: response.status };
  }
  async function login(username = 'admin') {
    const result = await request('/api/login', { method: 'POST', body: { username, password } });
    assert.equal(result.status, 200);
    return result.response.headers.get('set-cookie').split(';')[0];
  }
  return { app, config, directory, request, login, url, stop: async () => { await app.close(); stopped = true; } };
}

async function finish(f, cookie, id) {
  for (let count = 0; count < 100; count++) {
    const result = await f.request(`/api/jobs/${id}`, { cookie });
    assert.equal(result.status, 200);
    if (!['queued', 'running'].includes(result.data.job.state)) return result.data.job;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Job did not finish');
}

function payload(extra = {}) {
  return { source, request: '门头写“春日花店”，白色发光字', references: [], requestKey: randomUUID(), ...extra };
}

test('login, cookies, CSRF, account permissions and password invalidation', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/me')).status, 401);
  const badOrigin = await f.request('/api/login', { method: 'POST', origin: 'https://other.example', body: { username: 'admin', password } });
  assert.equal(badOrigin.status, 403);
  assert.equal((await f.request('/api/login', { method: 'POST', body: { username: 'admin', password: 'wrong' } })).status, 401);
  const admin = await f.login();
  const result = await f.request('/api/me', { cookie: admin });
  assert.equal(result.data.user.role, 'admin');
  assert.ok(!JSON.stringify(result.data).includes('test-only-secret'));
  assert.equal((await f.request('/api/admin/users', { cookie: admin, method: 'POST', body: { username: 'sales1', password, name: '小李', dailyLimit: 2 } })).status, 201);
  const sales = await f.login('sales1');
  assert.equal((await f.request('/api/admin/config', { cookie: sales })).status, 403);
  assert.equal((await f.request('/api/admin/users', { cookie: admin, method: 'POST', body: { username: 'sales1', password } })).status, 409);
  assert.equal((await f.request('/api/admin/users', { cookie: admin, method: 'POST', body: { username: 'sales2', password, dailyLimit: -1 } })).status, 400);
  assert.equal((await f.request('/api/password', { cookie: sales, method: 'POST', body: { oldPassword: password, newPassword: 'a-new-long-password' } })).status, 200);
  assert.equal((await f.request('/api/me', { cookie: sales })).status, 401);
  assert.equal((await f.request('/api/logout', { cookie: admin, method: 'POST', body: {} })).status, 200);
  assert.equal((await f.request('/api/me', { cookie: admin })).status, 401);
  for (const path of ['/.env', '/server/app.mjs', '/data/jianxiao.sqlite', '/.git/config']) assert.equal((await f.request(path)).status, 404);
  const page = await f.request('/');
  assert.equal(page.status, 200);
  assert.ok(page.response.headers.get('content-security-policy').includes("connect-src 'self'"));
});

test('real multipart adapter, generation, revisions, ownership and idempotency', async (t) => {
  const calls = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers['content-type'] } }).formData();
    calls.push({ path: req.url, auth: req.headers.authorization, form });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
  });
  const upstreamURL = await listen(upstream);
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const f = await fixture(t, { env: { AI_BASE_URL: upstreamURL + '/v1' } });
  const admin = await f.login();
  await f.request('/api/admin/users', { cookie: admin, method: 'POST', body: { username: 'sales1', password } });
  const sales = await f.login('sales1');
  const body = payload({ references: [source] });
  const submitted = await f.request('/api/jobs', { cookie: admin, method: 'POST', body });
  assert.equal(submitted.status, 202);
  const id = submitted.data.job.id;
  const duplicate = await f.request('/api/jobs', { cookie: admin, method: 'POST', body });
  assert.equal(duplicate.data.job.id, id);
  const completed = await finish(f, admin, id);
  assert.equal(completed.state, 'succeeded');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/v1/images/edits');
  assert.equal(calls[0].auth, 'Bearer test-only-secret');
  assert.equal(calls[0].form.get('model'), 'gpt-image-2');
  assert.equal(calls[0].form.getAll('image[]').length, 2);
  assert.ok(calls[0].form.get('prompt').includes(body.request));
  assert.deepEqual((await f.request(completed.image, { cookie: admin })).data, png);
  assert.equal((await f.request(completed.image, { cookie: sales })).status, 404);
  assert.equal((await f.request(`/api/jobs/${id}`, { cookie: sales })).status, 404);
  assert.equal((await f.request('/api/history', { cookie: sales })).data.jobs.length, 0);
  assert.equal((await f.request('/api/jobs', { cookie: sales, method: 'POST', body: payload({ parentId: id }) })).status, 404);
  const revision = await f.request('/api/jobs', { cookie: admin, method: 'POST', body: payload({ parentId: id, source: undefined, request: '字大一点' }) });
  assert.equal(revision.status, 202);
  const revised = await finish(f, admin, revision.data.job.id);
  assert.equal(revised.state, 'succeeded');
  assert.equal(revised.source, completed.image);
  assert.equal(calls[1].form.getAll('image[]').length, 1);
  assert.ok(calls[1].form.get('prompt').includes(body.request));
  assert.ok(calls[1].form.get('prompt').includes('字大一点'));
  assert.equal((await f.request('/api/me', { cookie: admin })).data.user.usedToday, 2);
});

test('concurrent submission, cancellation and per-account daily limits', async (t) => {
  let callCount = 0;
  const provider = {
    edit: ({ signal }) => new Promise((resolve, reject) => {
      callCount++;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  };
  const f = await fixture(t, { env: { DEFAULT_DAILY_LIMIT: '1', MAX_CONCURRENT_JOBS: '1' }, dependencies: { provider } });
  const cookie = await f.login();
  const first = await f.request('/api/jobs', { cookie, method: 'POST', body: payload() });
  assert.equal(first.status, 202);
  assert.equal((await f.request('/api/jobs', { cookie, method: 'POST', body: payload() })).status, 429);
  const cancelled = await f.request(`/api/jobs/${first.data.job.id}/cancel`, { cookie, method: 'POST', body: {} });
  assert.equal(cancelled.data.job.state, 'cancelled');
  assert.equal((await finish(f, cookie, first.data.job.id)).state, 'cancelled');
  assert.equal(callCount, 1);
  assert.equal((await f.request('/api/me', { cookie })).data.user.usedToday, 1);
});

test('missing configuration, invalid images and service errors remain explicit', async (t) => {
  const f = await fixture(t, { env: { AI_API_KEY: '' } });
  const cookie = await f.login();
  assert.equal((await f.request('/api/me', { cookie })).data.ai.configured, false);
  assert.equal((await f.request('/api/jobs', { cookie, method: 'POST', body: payload() })).status, 503);
  assert.equal((await f.request('/api/history', { cookie })).data.jobs.length, 0);
  const failed = await fixture(t, { dependencies: { provider: { edit: async () => { throw new ProviderError('余额不足，请联系管理员。'); } } } });
  const owner = await failed.login();
  assert.equal((await failed.request('/api/jobs', { cookie: owner, method: 'POST', body: payload({ source: 'data:image/png;base64,YmFk' }) })).status, 400);
  const submitted = await failed.request('/api/jobs', { cookie: owner, method: 'POST', body: payload() });
  const job = await finish(failed, owner, submitted.data.job.id);
  assert.equal(job.state, 'failed');
  assert.equal(job.error, '余额不足，请联系管理员。');
});

test('sessions, history and interrupted jobs survive restart without replaying charges', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'jianxiao-restart-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const provider = { edit: ({ signal }) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); }) };
  const f = await fixture(t, { directory, dependencies: { provider } });
  const cookie = await f.login();
  const submitted = await f.request('/api/jobs', { cookie, method: 'POST', body: payload() });
  await f.stop();
  let replayed = false;
  const next = await fixture(t, { directory, dependencies: { provider: { edit: async () => { replayed = true; return { bytes: png, mime: 'image/png' }; } } } });
  assert.equal((await next.request('/api/me', { cookie })).status, 200);
  const record = await next.request(`/api/jobs/${submitted.data.job.id}`, { cookie });
  assert.equal(record.data.job.state, 'failed');
  assert.ok(record.data.job.error.includes('重启'));
  assert.equal(replayed, false);
});

test('queued cancellation releases reserved quota and disabled users lose access', async (t) => {
  let calls = 0;
  const provider = { edit: ({ signal }) => new Promise((resolve, reject) => {
    calls++;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) };
  const f = await fixture(t, { env: { DEFAULT_DAILY_LIMIT: '1', MAX_CONCURRENT_JOBS: '1' }, dependencies: { provider } });
  const admin = await f.login();
  const created = await f.request('/api/admin/users', { cookie: admin, method: 'POST', body: { username: 'sales1', password, dailyLimit: 1 } });
  const sales = await f.login('sales1');
  await f.request('/api/jobs', { cookie: admin, method: 'POST', body: payload() });
  const queued = await f.request('/api/jobs', { cookie: sales, method: 'POST', body: payload() });
  assert.equal(queued.status, 202);
  assert.equal((await f.request('/api/me', { cookie: sales })).data.user.usedToday, 1);
  const cancelled = await f.request(`/api/jobs/${queued.data.job.id}/cancel`, { cookie: sales, method: 'POST', body: {} });
  assert.equal(cancelled.data.job.state, 'cancelled');
  assert.equal((await f.request('/api/me', { cookie: sales })).data.user.usedToday, 0);
  const next = await f.request('/api/jobs', { cookie: sales, method: 'POST', body: payload() });
  assert.equal(next.status, 202);
  await f.request(`/api/admin/users/${created.data.user.id}`, { cookie: admin, method: 'PATCH', body: { active: false } });
  assert.equal((await f.request('/api/me', { cookie: sales })).status, 401);
  assert.equal(calls, 1);
});

test('speech endpoints and model configuration are removed', async (t) => {
  const f = await fixture(t);
  const cookie = await f.login();
  assert.equal((await f.request('/api/transcribe', { cookie, method: 'POST', body: {} })).status, 404);
  assert.equal(Object.hasOwn((await f.request('/api/me', { cookie })).data.ai, 'voice'), false);
  const page = (await f.request('/')).data.toString();
  assert.ok(!page.includes('voiceProvider'));
  assert.ok(page.includes('id="voiceButton"'));
  assert.ok(page.includes('点击说出需求'));
  assert.ok(page.includes('点麦克风说话'));
  assert.ok(page.includes('手机输入法'));
  assert.ok(!(await f.request('/app.js')).data.toString().includes('MediaRecorder'));
});

test('admin settings are encrypted, hot-reloaded, versioned and survive restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'jianxiao-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = await fixture(t, { directory });
  const cookie = await f.login();
  const initial = (await f.request('/api/admin/config', { cookie })).data;
  assert.equal(initial.imageProvider, 'openai');
  assert.equal(initial.providers.openai.hasKey, true);
  assert.ok(!Object.hasOwn(initial.providers.openai, 'apiKey'));
  const next = structuredClone(initial);
  next.imageProvider = 'openrouter';
  next.providers.openrouter.apiKey = 'openrouter-test-secret-unique';
  next.providers.openai.apiKey = '';
  const saved = await f.request('/api/admin/config', { cookie, method: 'PUT', body: next });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.version, 2);
  assert.equal(saved.data.providers.openai.hasKey, true, 'blank key must preserve existing credentials');
  assert.ok(!JSON.stringify(saved.data).includes('openrouter-test-secret-unique'));
  const me = (await f.request('/api/me', { cookie })).data;
  assert.equal(me.ai.imageProvider, 'openrouter');
  assert.equal(Object.hasOwn(me.ai, 'voice'), false);
  assert.equal(me.ai.configured, true);
  assert.equal((await f.request('/api/admin/config', { cookie, method: 'PUT', body: next })).status, 409);
  const database = new DatabaseSync(join(directory, 'jianxiao.sqlite'));
  const encrypted = database.prepare('SELECT encrypted FROM model_settings').get().encrypted;
  assert.ok(!encrypted.includes('test-secret'));
  database.close();
  assert.equal((await stat(join(directory, '.model-settings-key'))).mode & 0o777, 0o600);
  await f.stop();
  const reopened = await fixture(t, { directory, env: { AI_API_KEY: 'changed-env-value' } });
  const config = (await reopened.request('/api/admin/config', { cookie })).data;
  assert.equal(config.imageProvider, 'openrouter');
  assert.equal(config.version, 2);
  assert.equal(config.providers.openrouter.hasKey, true);
  const cleared = structuredClone(config);
  cleared.providers.openrouter.clearKey = true;
  assert.equal((await reopened.request('/api/admin/config', { cookie, method: 'PUT', body: cleared })).status, 200);
  assert.equal((await reopened.request('/api/me', { cookie })).data.ai.configured, false);
});

test('ZCode image editing is rejected before quota, and sales cannot change model settings', async (t) => {
  let called = false;
  const f = await fixture(t, { dependencies: { provider: { edit: async () => { called = true; } } } });
  const cookie = await f.login();
  const config = (await f.request('/api/admin/config', { cookie })).data;
  config.imageProvider = 'zcode';
  config.providers.zcode.apiKey = 'zcode-test-key';
  assert.equal((await f.request('/api/admin/config', { cookie, method: 'PUT', body: config })).status, 200);
  const result = await f.request('/api/jobs', { cookie, method: 'POST', body: payload() });
  assert.equal(result.status, 400);
  assert.ok(result.data.error.includes('现场照片编辑'));
  const me = (await f.request('/api/me', { cookie })).data;
  assert.equal(me.ai.configured, false);
  assert.equal(me.user.usedToday, 0);
  assert.equal(called, false);
  await f.request('/api/admin/users', { cookie, method: 'POST', body: { username: 'sales1', password } });
  const sales = await f.login('sales1');
  assert.equal((await f.request('/api/admin/config', { cookie: sales, method: 'PUT', body: config })).status, 403);
  const updated = (await f.request('/api/admin/config', { cookie })).data;
  updated.imageProvider = 'invalid-provider';
  assert.equal((await f.request('/api/admin/config', { cookie, method: 'PUT', body: updated })).status, 400);
});

test('OpenRouter sends photo JSON references and retains revision context', async (t) => {
  const calls = [];
  let mode = 'ok';
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(mode === 'balance' ? 402 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(mode === 'ok' ? { data: [{ b64_json: png.toString('base64'), media_type: 'image/png' }] } : {}));
  });
  const url = await listen(upstream);
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const f = await fixture(t);
  const cookie = await f.login();
  const config = (await f.request('/api/admin/config', { cookie })).data;
  assert.equal(Object.keys(config.providers).length, 3);
  config.imageProvider = 'openrouter';
  Object.assign(config.providers.openrouter, { baseURL: url + '/api/v1', apiKey: 'router-test-key' });
  assert.equal((await f.request('/api/admin/config', { cookie, method: 'PUT', body: config })).status, 200);
  const first = await f.request('/api/jobs', { cookie, method: 'POST', body: payload({ references: [source] }) });
  const completed = await finish(f, cookie, first.data.job.id);
  assert.equal(completed.state, 'succeeded');
  assert.equal(completed.imageProvider, 'openrouter');
  assert.deepEqual((await f.request(completed.image, { cookie })).data, png);
  const call = calls[0];
  assert.equal(call.path, '/api/v1/images');
  assert.equal(call.auth, 'Bearer router-test-key');
  assert.equal(call.type, 'application/json');
  assert.equal(call.body.model, 'bytedance-seed/seedream-5-0-flash');
  assert.equal(call.body.size, '1K');
  assert.equal(call.body.n, 1);
  assert.equal(Object.hasOwn(call.body, 'quality'), false);
  assert.deepEqual(call.body.input_references, Array(2).fill({ type: 'image_url', image_url: { url: source } }));
  const revision = await f.request('/api/jobs', { cookie, method: 'POST', body: payload({ parentId: completed.id, source: completed.image, request: '字大一点', references: [source] }) });
  assert.equal((await finish(f, cookie, revision.data.job.id)).state, 'succeeded');
  assert.equal(calls[1].body.input_references.length, 2);
  assert.ok(calls[1].body.prompt.includes('春日花店'));
  assert.ok(calls[1].body.prompt.includes('字大一点'));
  const provider = createProvider({ kind: 'openrouter', baseURL: url + '/api/v1', apiKey: 'router-test-key', model: 'test', timeoutSeconds: 10 });
  const input = { original: { bytes: png, mime: 'image/png' }, references: [], instructions: ['测试'] };
  mode = 'balance';
  await assert.rejects(provider.edit(input), /余额不足/);
  mode = 'empty';
  await assert.rejects(provider.edit(input), /未返回 b64_json/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(provider.edit({ ...input, signal: controller.signal }), { name: 'AbortError' });
});

test('legacy speech settings migrate without replacing saved image credentials', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'jianxiao-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = await fixture(t, { directory });
  const cookie = await f.login();
  await f.stop();
  const key = await readFile(join(directory, '.model-settings-key'));
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const legacy = { imageProvider: 'openai', voiceProvider: 'zcode', providers: {
    openai: { baseURL: 'https://saved.example/v1', apiKey: 'preserved-image-key', imageModel: 'saved-image-model', quality: 'low', size: 'auto', voiceModel: 'whisper-1' },
    zcode: { baseURL: 'https://open.bigmodel.cn/api/paas/v4', apiKey: 'saved-zcode-key', imageModel: 'glm-image', quality: 'hd', size: '1280x1280', voiceModel: 'glm-asr-2512' },
  } };
  const bytes = Buffer.concat([cipher.update(JSON.stringify(legacy)), cipher.final()]);
  const encrypted = Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
  const db = new DatabaseSync(join(directory, 'jianxiao.sqlite'));
  db.prepare('UPDATE model_settings SET encrypted=?').run(encrypted); db.close();
  const next = await fixture(t, { directory, env: { AI_API_KEY: 'changed-env-key' } });
  const config = (await next.request('/api/admin/config', { cookie })).data;
  assert.equal(config.version, 2);
  assert.equal(config.imageProvider, 'openai');
  assert.equal(config.providers.openai.baseURL, 'https://saved.example/v1');
  assert.equal(config.providers.openai.imageModel, 'saved-image-model');
  assert.equal(config.providers.openai.hasKey, true);
  assert.equal(config.providers.zcode.hasKey, true);
  assert.equal(config.providers.openrouter.hasKey, false);
  assert.equal(Object.hasOwn(config, 'voiceProvider'), false);
  assert.equal(Object.hasOwn(config.providers.openai, 'voiceModel'), false);
  await next.stop();
  const again = await fixture(t, { directory });
  assert.equal((await again.request('/api/admin/config', { cookie })).data.version, 2);
});

test('queued tasks retain submitted provider credentials while new tasks use updated models', async (t) => {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers['content-type'] } }).formData();
    calls.push({ auth: req.headers.authorization, model: form.get('model') });
    if (calls.length === 1) await gate;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
  });
  const upstreamURL = await listen(upstream);
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const f = await fixture(t, { env: { AI_BASE_URL: upstreamURL + '/v1', MAX_CONCURRENT_JOBS: '1' } });
  const cookie = await f.login();
  await f.request('/api/admin/users', { cookie, method: 'POST', body: { username: 'sales1', password } });
  const sales = await f.login('sales1');
  const first = await f.request('/api/jobs', { cookie, method: 'POST', body: payload() });
  const second = await f.request('/api/jobs', { cookie: sales, method: 'POST', body: payload() });
  const config = (await f.request('/api/admin/config', { cookie })).data;
  config.providers.openai.imageModel = 'another-image-model';
  config.providers.openai.apiKey = 'rotated-image-key';
  assert.equal((await f.request('/api/admin/config', { cookie, method: 'PUT', body: config })).status, 200);
  release();
  assert.equal((await finish(f, cookie, first.data.job.id)).state, 'succeeded');
  assert.equal((await finish(f, sales, second.data.job.id)).state, 'succeeded');
  assert.equal(calls[1].model, 'gpt-image-2');
  assert.equal(calls[1].auth, 'Bearer test-only-secret');
  const third = await f.request('/api/jobs', { cookie, method: 'POST', body: payload() });
  const job = await finish(f, cookie, third.data.job.id);
  assert.equal(job.imageModel, 'another-image-model');
  assert.equal(calls[2].model, 'another-image-model');
  assert.equal(calls[2].auth, 'Bearer rotated-image-key');
});

test('latest workspace persists uploads before generation and generated images become the next base', async (t) => {
  const calls = [];
  const output = Buffer.concat([png, Buffer.from('generated-output')]);
  const f = await fixture(t, { dependencies: { provider: { edit: async (input) => { calls.push(input); return { bytes: output, mime: 'image/png' }; } } } });
  const cookie = await f.login();
  assert.equal((await f.request('/api/workspace', { cookie })).data.workspace, null);
  const uploaded = await f.request('/api/workspace', { cookie, method: 'PUT', body: { source, name: '客户门头.png', references: [] } });
  assert.equal(uploaded.status, 200);
  let workspace = uploaded.data.workspace;
  assert.equal(workspace.name, '客户门头.png');
  assert.deepEqual((await f.request(workspace.source, { cookie })).data, png);
  assert.equal((await f.request('/api/workspace', { cookie })).data.workspace.source, workspace.source);
  const first = await f.request('/api/jobs', { cookie, method: 'POST', body: payload({ source: workspace.source }) });
  assert.equal(first.status, 202);
  const completed = await finish(f, cookie, first.data.job.id);
  assert.equal(completed.state, 'succeeded');
  workspace = (await f.request('/api/workspace', { cookie })).data.workspace;
  assert.equal(workspace.source, completed.image);
  assert.equal(workspace.parentId, completed.id);
  assert.equal(calls[0].original.bytes.equals(png), true);
  const next = await f.request('/api/jobs', { cookie, method: 'POST', body: payload({ parentId: completed.id, source: workspace.source, request: '把字改大' }) });
  const revision = await finish(f, cookie, next.data.job.id);
  assert.equal(revision.source, completed.image);
  assert.equal(calls[1].original.bytes.equals(output), true, 'edit the displayed result, not the first photo');
  assert.equal(calls[1].previous, null);
  assert.equal((await f.request('/api/workspace', { cookie })).data.workspace.source, revision.image);
  await f.request('/api/admin/users', { cookie, method: 'POST', body: { username: 'sales1', password } });
  const sales = await f.login('sales1');
  assert.equal((await f.request('/api/workspace', { cookie: sales })).data.workspace, null);
  assert.equal((await f.request('/api/workspace', { cookie: sales, method: 'PUT', body: { source: workspace.source, references: [] } })).status, 404);
  assert.equal((await f.request('/api/jobs', { cookie: sales, method: 'POST', body: payload({ source: workspace.source }) })).status, 404);
});

test('late generation cannot replace a newer uploaded base and attachments remain separate', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const f = await fixture(t, { dependencies: { provider: { edit: async () => { await gate; return { bytes: png, mime: 'image/png' }; } } } });
  t.after(() => release());
  const cookie = await f.login();
  const saved = (await f.request('/api/workspace', { cookie, method: 'PUT', body: { source, references: [source], name: '第一张' } })).data.workspace;
  const first = await f.request('/api/jobs', { cookie, method: 'POST', body: payload({ source: saved.source, references: [saved.references[0]] }) });
  assert.equal(first.status, 202);
  const newer = await f.request('/api/workspace', { cookie, method: 'PUT', body: { source, references: [], name: '新上传' } });
  release();
  await finish(f, cookie, first.data.job.id);
  const workspace = (await f.request('/api/workspace', { cookie })).data.workspace;
  assert.equal(workspace.source, newer.data.workspace.source);
  assert.equal(workspace.name, '新上传');
  assert.deepEqual(workspace.references, []);
  assert.notEqual(saved.references[0], saved.source);
});

test('workspace upload and material ownership survive service restart without quota usage', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'jianxiao-workspace-restart-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = await fixture(t, { directory });
  const cookie = await f.login();
  const saved = await f.request('/api/workspace', { cookie, method: 'PUT', body: { source, references: [source], name: '未生成的现场图' } });
  assert.equal(saved.status, 200);
  assert.equal((await f.request('/api/me', { cookie })).data.user.usedToday, 0);
  assert.equal((await f.request('/api/workspace', { cookie, method: 'PUT', body: { source: 'bad', references: [] } })).status, 400);
  assert.equal((await f.request('/api/workspace', { cookie })).data.workspace.source, saved.data.workspace.source);
  await f.stop();
  const restarted = await fixture(t, { directory });
  const workspace = (await restarted.request('/api/workspace', { cookie })).data.workspace;
  assert.deepEqual(workspace, saved.data.workspace);
  assert.deepEqual((await restarted.request(workspace.references[0], { cookie })).data, png);
  assert.equal((await restarted.request('/api/me', { cookie })).data.user.usedToday, 0);
});

test('submission reads current configuration even if a sales page last saw a missing key', async (t) => {
  let calls = 0;
  const f = await fixture(t, { env: { AI_API_KEY: '' }, dependencies: { provider: { edit: async () => { calls++; return { bytes: png, mime: 'image/png' }; } } } });
  const admin = await f.login();
  await f.request('/api/admin/users', { cookie: admin, method: 'POST', body: { username: 'sales1', password } });
  const sales = await f.login('sales1');
  const cachedStatus = (await f.request('/api/me', { cookie: sales })).data.ai;
  assert.equal(cachedStatus.configured, false);
  const settings = (await f.request('/api/admin/config', { cookie: admin })).data;
  settings.providers.openai.apiKey = 'newly-configured-key';
  assert.equal((await f.request('/api/admin/config', { cookie: admin, method: 'PUT', body: settings })).status, 200);
  const submitted = await f.request('/api/jobs', { cookie: sales, method: 'POST', body: payload() });
  assert.equal(submitted.status, 202);
  assert.equal((await finish(f, sales, submitted.data.job.id)).state, 'succeeded');
  assert.equal(calls, 1);
  const latest = (await f.request('/api/admin/config', { cookie: admin })).data;
  latest.providers.openai.clearKey = true;
  await f.request('/api/admin/config', { cookie: admin, method: 'PUT', body: latest });
  assert.equal((await f.request('/api/jobs', { cookie: sales, method: 'POST', body: payload() })).status, 503);
  assert.equal(calls, 1);
  assert.equal((await f.request('/api/me', { cookie: sales })).data.user.usedToday, 1);
});

test('admin usage overview and records expose sales activity only through admin routes', async (t) => {
  const f = await fixture(t, { dependencies: { provider: { edit: async () => ({ bytes: png, mime: 'image/png' }) } } });
  const admin = await f.login();
  const created = await f.request('/api/admin/users', { cookie: admin, method: 'POST', body: { username: 'sales1', password, name: '销售一' } });
  const sales = await f.login('sales1');
  const uploaded = await f.request('/api/workspace', { cookie: sales, method: 'PUT', body: { source, references: [source], name: '现场图片' } });
  const submitted = await f.request('/api/jobs', { cookie: sales, method: 'POST', body: payload({ source: uploaded.data.workspace.source, references: uploaded.data.workspace.references }) });
  const job = await finish(f, sales, submitted.data.job.id);
  const revision = await f.request('/api/jobs', { cookie: sales, method: 'POST', body: payload({ parentId: job.id, source: job.image, request: '字大一点' }) });
  await finish(f, sales, revision.data.job.id);
  for (const path of ['/api/admin/usage', '/api/admin/jobs', '/api/admin/uploads', `/api/admin/jobs/${job.id}`, job.image.replace('/api/media/', '/api/admin/media/')]) assert.equal((await f.request(path, { cookie: sales })).status, 403);
  assert.equal((await f.request(job.image, { cookie: admin })).status, 404, 'ordinary media route retains ownership isolation');
  const usage = await f.request('/api/admin/usage', { cookie: admin });
  assert.equal(usage.status, 200);
  const person = usage.data.users.find(user => user.id === created.data.user.id);
  assert.equal(person.todayUsed, 2); assert.equal(person.submitted, 2); assert.equal(person.succeeded, 2); assert.equal(person.uploaded, 2);
  assert.equal(usage.data.summary.successRate, 100);
  const list = await f.request('/api/admin/jobs?limit=1&page=1', { cookie: admin });
  assert.equal(list.data.total, 2); assert.equal(list.data.jobs.length, 1);
  const detail = await f.request(`/api/admin/jobs/${revision.data.job.id}`, { cookie: admin });
  assert.equal(detail.data.chain.length, 2);
  assert.equal(detail.data.job.userName, '销售一');
  assert.ok(detail.data.job.image.startsWith('/api/admin/media/'));
  assert.deepEqual((await f.request(detail.data.job.image, { cookie: admin })).data, png);
  assert.equal(JSON.stringify(detail.data).includes('provider_config'), false);
  const events = await f.request('/api/admin/uploads', { cookie: admin });
  assert.equal(events.data.total, 2);
  assert.deepEqual(new Set(events.data.uploads.map(event => event.kind)), new Set(['base', 'material']));
  assert.equal((await f.request('/api/admin/jobs?from=2026-02-30', { cookie: admin })).status, 400);
  assert.equal((await f.request('/api/admin/jobs?state=bad', { cookie: admin })).status, 400);
  assert.equal((await f.request('/api/admin/jobs?limit=999', { cookie: admin })).status, 400);
  assert.equal((await f.request('/api/admin/jobs?userId=missing', { cookie: admin })).data.total, 0);
  assert.equal((await f.request('/api/admin/jobs?from=2000-01-01&to=2000-01-02', { cookie: admin })).data.total, 0);
});

test('admin reports preserve old jobs across migration and count success, failure and quota separately', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'jianxiao-reports-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = await fixture(t, { directory, dependencies: { provider: { edit: async ({ instructions }) => {
    if (instructions.at(-1).includes('失败')) throw new ProviderError('测试失败');
    return { bytes: png, mime: 'image/png' };
  } } } });
  const admin = await f.login();
  await f.request('/api/admin/users', { cookie: admin, method: 'POST', body: { username: 'sales1', password } });
  const sales = await f.login('sales1');
  for (const request of ['成功方案', '失败方案']) {
    const submitted = await f.request('/api/jobs', { cookie: sales, method: 'POST', body: payload({ request }) });
    await finish(f, sales, submitted.data.job.id);
  }
  const overview = (await f.request('/api/admin/usage', { cookie: admin })).data;
  assert.equal(overview.summary.submitted, 2); assert.equal(overview.summary.failed, 1);
  assert.equal(overview.summary.succeeded, 1); assert.equal(overview.summary.consumed, 2);
  assert.equal(overview.summary.successRate, 50);
  assert.equal((await f.request('/api/admin/jobs?state=failed', { cookie: admin })).data.total, 1);
  await f.stop();
  const db = new DatabaseSync(join(directory, 'jianxiao.sqlite'));
  db.exec('DROP TABLE upload_events; DROP TABLE reporting_meta');db.close();
  const migrated = await fixture(t, { directory });
  assert.equal((await migrated.request('/api/admin/jobs', { cookie: admin })).data.total, 2);
  assert.equal((await migrated.request('/api/admin/uploads', { cookie: admin })).data.total, 0);
  assert.equal((await migrated.request('/api/history', { cookie: sales })).data.jobs.length, 2);
  assert.equal((await migrated.request('/api/admin/usage', { cookie: admin })).data.summary.consumed, 2);
});
