import { createAdminUsage } from './admin-usage.mjs';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProvider, imageType, ProviderError } from './provider.mjs';
import { createModelSettings, ConfigurationError } from './model-settings.mjs';

const scrypt = promisify(scryptCallback);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sessionAge = 7 * 24 * 3600;
const maxImageBytes = 6 * 1024 * 1024;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const dayKey = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());

class HTTPError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function integer(value, fallback, minimum, maximum) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < minimum || number > maximum) throw new HTTPError(400, '数值超出允许范围。');
  return number;
}

export function configFromEnvironment(env) {
  const publicURL = new URL(env.APP_URL || 'http://localhost:3000');
  const baseURL = new URL(env.AI_BASE_URL || 'https://api.openai.com/v1');
  if (!['http:', 'https:'].includes(publicURL.protocol) || !['http:', 'https:'].includes(baseURL.protocol)) throw new Error('APP_URL 和 AI_BASE_URL 必须是 HTTP 或 HTTPS 地址。');
  if (baseURL.username || baseURL.password || baseURL.search || baseURL.hash) throw new Error('AI_BASE_URL 不应包含密码或查询参数。');
  return {
    publicURL: publicURL.origin,
    port: integer(env.PORT, 3000, 0, 65535),
    host: env.HOST || '0.0.0.0',
    dataDir: resolve(env.DATA_DIR || resolve(root, 'data')),
    adminUsername: env.ADMIN_USERNAME || 'admin',
    adminPassword: env.ADMIN_PASSWORD || '',
    apiKey: env.AI_API_KEY?.trim() || '',
    baseURL: baseURL.href.replace(/\/$/, ''),
    model: env.IMAGE_MODEL || 'gpt-image-2',
    quality: env.IMAGE_QUALITY === undefined ? 'low' : env.IMAGE_QUALITY,
    size: env.IMAGE_SIZE === undefined ? 'auto' : env.IMAGE_SIZE,
    timeoutSeconds: integer(env.AI_TIMEOUT_SECONDS, 180, 10, 600),
    concurrency: integer(env.MAX_CONCURRENT_JOBS, 2, 1, 8),
    dailyLimit: integer(env.DEFAULT_DAILY_LIMIT, 20, 0, 1000),
  };
}

async function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await scrypt(password, salt, 64);
  return `${salt}:${key.toString('hex')}`;
}

async function verifyPassword(password, encoded) {
  const [salt, hash] = encoded.split(':');
  const key = await scrypt(password, salt, 64);
  return timingSafeEqual(Buffer.from(hash, 'hex'), key);
}

function validAccount(username, password) {
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_-]{3,32}$/.test(username)) throw new HTTPError(400, '账号需为 3～32 位字母、数字、下划线或短横线。');
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) throw new HTTPError(400, '密码需为 12～128 位。');
}

async function readBody(req, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw new HTTPError(413, '上传内容过大，请压缩图片。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJSON(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HTTPError(415, '请求需要使用 JSON 格式。');
  try {
    const body = JSON.parse((await readBody(req, 28 * 1024 * 1024)).toString());
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HTTPError(400, '请求需要是 JSON 对象。');
    return body;
  }
  catch (error) {
    if (error instanceof HTTPError) throw error;
    throw new HTTPError(400, '请求内容无法读取。');
  }
}

function decodeImage(value) {
  if (typeof value !== 'string') throw new HTTPError(400, '请上传现场照片。');
  const match = value.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) throw new HTTPError(400, '请使用 JPG、PNG 或 WebP 图片。');
  const bytes = Buffer.from(match[2], 'base64');
  const mime = imageType(bytes);
  if (!mime || mime !== `image/${match[1]}` || bytes.length > maxImageBytes) throw new HTTPError(400, '图片格式无效或超过 6 MB。');
  return { bytes, mime };
}

export async function createApplication(config, dependencies = {}) {
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolve(config.dataDir, 'jianxiao.sqlite'));
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, username TEXT UNIQUE COLLATE NOCASE NOT NULL,
      name TEXT NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL,
      daily_limit INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), mime TEXT NOT NULL, bytes BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), request_key TEXT NOT NULL,
      state TEXT NOT NULL, prompt TEXT NOT NULL, original_id TEXT NOT NULL REFERENCES assets(id),
      parent_id TEXT REFERENCES jobs(id), reference_ids TEXT NOT NULL, output_id TEXT REFERENCES assets(id),
      created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
      quota_day TEXT NOT NULL, error TEXT,
      UNIQUE(user_id, request_key)
    );
    CREATE TABLE IF NOT EXISTS workspaces (
      user_id TEXT PRIMARY KEY REFERENCES users(id), source_id TEXT NOT NULL REFERENCES assets(id),
      parent_id TEXT REFERENCES jobs(id), reference_ids TEXT NOT NULL,
      name TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS upload_events (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), asset_id TEXT NOT NULL REFERENCES assets(id),
      kind TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS upload_events_owner_created ON upload_events(user_id,created_at DESC);
    CREATE TABLE IF NOT EXISTS reporting_meta (name TEXT PRIMARY KEY,value INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS jobs_owner_created ON jobs(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(state, created_at);
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);
  `);
  db.prepare("INSERT OR IGNORE INTO reporting_meta VALUES ('upload_tracking_since',?)").run(Date.now());
  // Upstream calls cannot be safely replayed after a process restart.
  db.prepare("UPDATE jobs SET state='failed', error=?, finished_at=? WHERE state IN ('queued','running')").run('服务已重启，本次任务中断。请确认历史结果后重新提交。', Date.now());
  if (!db.prepare('SELECT id FROM users LIMIT 1').get()) {
    validAccount(config.adminUsername, config.adminPassword);
    db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, 1)').run(randomUUID(), config.adminUsername, '管理员', await passwordHash(config.adminPassword), 'admin', config.dailyLimit);
  }
  const dummyPassword = await passwordHash(randomBytes(24).toString('hex'));
  const modelSettings = await createModelSettings(db, config);
  const columns = new Set(db.prepare('PRAGMA table_info(jobs)').all().map((column) => column.name));
  if (!columns.has('provider_config')) db.exec('ALTER TABLE jobs ADD COLUMN provider_config TEXT');
  if (!columns.has('image_provider')) db.exec('ALTER TABLE jobs ADD COLUMN image_provider TEXT');
  if (!columns.has('image_model')) db.exec('ALTER TABLE jobs ADD COLUMN image_model TEXT');
  db.exec("UPDATE jobs SET provider_config=NULL WHERE state NOT IN ('queued','running')");
  const controllers = new Map();
  const attempts = new Map();
  let closed = false;
  const workers = new Set();

  function json(res, status, value, extraHeaders = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
    res.end(JSON.stringify(value));
  }

  function quota(userId) {
    return db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE user_id=? AND quota_day=? AND (state IN ('queued','running') OR started_at IS NOT NULL)").get(userId, dayKey()).count;
  }

  function publicUser(user) {
    return { id: user.id, username: user.username, name: user.name, role: user.role, active: !!user.active, dailyLimit: user.daily_limit, usedToday: quota(user.id) };
  }

  function authenticate(req) {
    const token = req.headers.cookie?.split(';').map((item) => item.trim()).find((item) => item.startsWith('jx_session='))?.slice(11);
    if (!token) throw new HTTPError(401, '请先登录。');
    const user = db.prepare('SELECT u.* FROM sessions s JOIN users u ON s.user_id=u.id WHERE s.hash=? AND s.expires>? AND u.active=1').get(sha256(token), Date.now());
    if (!user) throw new HTTPError(401, '登录已过期，请重新登录。');
    return user;
  }

  function ownedJob(userId, id) {
    const job = db.prepare('SELECT * FROM jobs WHERE id=? AND user_id=?').get(id, userId);
    if (!job) throw new HTTPError(404, '未找到此方案。');
    return job;
  }

  function asset(id) {
    const record = db.prepare('SELECT bytes, mime FROM assets WHERE id=?').get(id);
    if (!record) throw new Error('Stored image missing');
    return { bytes: Buffer.from(record.bytes), mime: record.mime };
  }

  function saveAsset(userId, image) {
    const id = randomUUID();
    db.prepare('INSERT INTO assets VALUES (?, ?, ?, ?)').run(id, userId, image.mime, image.bytes);
    return id;
  }

  function saveUpload(userId, image, kind, name = '') {
    if (image.id) return image.id;
    const id = saveAsset(userId, image);
    db.prepare('INSERT INTO upload_events VALUES(?,?,?,?,?,?)').run(randomUUID(), userId, id, kind, String(name).slice(0, 120), Date.now());
    return id;
  }

  function ownedImage(userId, value) {
    if (typeof value === 'string' && value.startsWith('/api/media/')) {
      const id = value.slice('/api/media/'.length);
      const record = db.prepare('SELECT id FROM assets WHERE id=? AND user_id=?').get(id, userId);
      if (!record) throw new HTTPError(404, '图片不存在。');
      return { id, ...asset(id) };
    }
    return decodeImage(value);
  }

  function workspaceFor(userId) {
    const row = db.prepare('SELECT * FROM workspaces WHERE user_id=?').get(userId);
    return row ? { source: `/api/media/${row.source_id}`, parentId: row.parent_id,
      references: JSON.parse(row.reference_ids).map((id) => `/api/media/${id}`),
      name: row.name, updatedAt: row.updated_at } : null;
  }

  function setWorkspace(userId, sourceId, parentId, referenceIds, name) {
    db.prepare(`INSERT INTO workspaces VALUES (?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
      source_id=excluded.source_id, parent_id=excluded.parent_id, reference_ids=excluded.reference_ids,
      name=excluded.name, updated_at=excluded.updated_at`).run(userId, sourceId, parentId, JSON.stringify(referenceIds), name, Date.now());
  }

  function saveWorkspace(user, body) {
    if (!Array.isArray(body.references) || body.references.length > 3) throw new HTTPError(400, '最多上传 3 张二维码或 Logo 素材。');
    const image = ownedImage(user.id, body.source);
    const references = body.references.map((value) => ownedImage(user.id, value));
    if (image.bytes.length + references.reduce((total, item) => total + item.bytes.length, 0) > 16 * 1024 * 1024) throw new HTTPError(413, '图片合计超过 16 MB，请压缩后重试。');
    const parent = body.parentId ? ownedJob(user.id, body.parentId) : null;
    if (parent && (parent.state !== 'succeeded' || parent.output_id !== image.id)) throw new HTTPError(400, '当前底图与所选方案不一致，请重新选择图片。');
    db.exec('BEGIN IMMEDIATE');
    try {
      const sourceId = saveUpload(user.id, image, 'base', body.name || '当前底图');
      const ids = references.map((item) => saveUpload(user.id, item, 'material', '附加素材'));
      setWorkspace(user.id, sourceId, parent?.id || null, ids, String(body.name || '当前底图').slice(0, 120));
      db.exec('COMMIT');
      return workspaceFor(user.id);
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function publicJob(job) {
    return {
      id: job.id, state: job.state, request: job.prompt,
      source: `/api/media/${job.original_id}`, image: job.output_id ? `/api/media/${job.output_id}` : null,
      references: JSON.parse(job.reference_ids).map((id) => `/api/media/${id}`),
      parentId: job.parent_id, createdAt: job.created_at, startedAt: job.started_at,
      finishedAt: job.finished_at, error: job.error,
      imageProvider: job.image_provider || 'openai', imageModel: job.image_model || null,
    };
  }

  async function runJob(job, controller) {
    try {
      const original = asset(job.original_id);
      const parent = job.parent_id ? ownedJob(job.user_id, job.parent_id) : null;
      const previous = null;
      const instructions = [job.prompt];
      let ancestor = parent;
      for (let depth = 0; ancestor && depth < 12; depth++) {
        instructions.unshift(ancestor.prompt);
        ancestor = ancestor.parent_id ? ownedJob(job.user_id, ancestor.parent_id) : null;
      }
      const references = JSON.parse(job.reference_ids).map(asset);
      const providerConfig = job.provider_config ? modelSettings.unseal(job.provider_config) : modelSettings.snapshot();
      const provider = dependencies.provider || createProvider(providerConfig);
      const result = await provider.edit({ original, previous, references, instructions, signal: controller.signal });
      if (controller.signal.aborted || closed) return;
      const bytes = Buffer.from(result.bytes);
      if (!imageType(bytes) || bytes.length > 20 * 1024 * 1024) throw new ProviderError('AI 返回的图片无效或过大。');
      db.exec('BEGIN IMMEDIATE');
      try {
        const outputId = saveAsset(job.user_id, { bytes, mime: imageType(bytes) });
        db.prepare("UPDATE jobs SET state='succeeded', output_id=?, finished_at=?, provider_config=NULL WHERE id=? AND state='running'").run(outputId, Date.now(), job.id);
        db.prepare("UPDATE workspaces SET source_id=?, parent_id=?, name=?, updated_at=? WHERE user_id=? AND source_id=? AND parent_id IS ?")
          .run(outputId, job.id, '最新效果图', Date.now(), job.user_id, job.original_id, job.parent_id);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    } catch (error) {
      if (!closed && !controller.signal.aborted) {
        const message = error instanceof ProviderError ? error.message : error.name === 'TimeoutError' ? 'AI 生成超时，请稍后重新提交。' : '生成未完成，请检查 AI 服务配置或稍后重试。';
        db.prepare("UPDATE jobs SET state='failed', error=?, finished_at=?, provider_config=NULL WHERE id=? AND state='running'").run(message, Date.now(), job.id);
        console.error(`图像任务 ${job.id} 失败 (${error.name || 'Error'})`);
      }
    } finally {
      controllers.delete(job.id);
      if (!closed) drainQueue();
    }
  }

  function drainQueue() {
    if (closed) return;
    while (controllers.size < config.concurrency) {
      const job = db.prepare("SELECT * FROM jobs WHERE state='queued' ORDER BY created_at LIMIT 1").get();
      if (!job) break;
      const user = db.prepare('SELECT active FROM users WHERE id=?').get(job.user_id);
      if (!user.active) {
        db.prepare("UPDATE jobs SET state='cancelled', finished_at=?, provider_config=NULL WHERE id=?").run(Date.now(), job.id);
        continue;
      }
      db.prepare("UPDATE jobs SET state='running', started_at=? WHERE id=?").run(Date.now(), job.id);
      const controller = new AbortController();
      controllers.set(job.id, controller);
      const worker = runJob(job, controller);
      workers.add(worker);
      worker.finally(() => workers.delete(worker));
    }
  }

  function createJob(user, body) {
    if (typeof body.requestKey !== 'string' || !/^[\w-]{16,80}$/.test(body.requestKey)) throw new HTTPError(400, '缺少有效的请求标识。');
    const duplicate = db.prepare('SELECT * FROM jobs WHERE user_id=? AND request_key=?').get(user.id, body.requestKey);
    if (duplicate) return duplicate;
    const providerConfig = modelSettings.snapshot();
    if (typeof body.request !== 'string' || !body.request.trim() || body.request.length > 1200) throw new HTTPError(400, '请输入 1～1200 字的设计需求。');
    const parent = body.parentId ? ownedJob(user.id, body.parentId) : null;
    if (parent && parent.state !== 'succeeded') throw new HTTPError(400, '请选择已完成的方案进行修改。');
    if (!Array.isArray(body.references) || body.references.length > 3) throw new HTTPError(400, '最多上传 3 张参考图。');
    const referenceImages = body.references.map((value) => ownedImage(user.id, value));
    const originalImage = parent ? asset(parent.output_id) : ownedImage(user.id, body.source);
    if (parent && body.source && body.source !== `/api/media/${parent.output_id}`) throw new HTTPError(400, '当前底图已变化，请重新提交。');
    const total = referenceImages.reduce((sum, image) => sum + image.bytes.length, originalImage?.bytes.length || 0);
    if (total > 16 * 1024 * 1024) throw new HTTPError(413, '图片合计超过 16 MB，请压缩后重试。');
    if (quota(user.id) >= user.daily_limit) throw new HTTPError(429, '今日生成额度已用完，请联系管理员。');
    if (db.prepare("SELECT id FROM jobs WHERE user_id=? AND state IN ('queued','running')").get(user.id)) throw new HTTPError(409, '你已有一个生成任务，请等待完成或取消后重试。');
    db.exec('BEGIN IMMEDIATE');
    try {
      const originalId = parent ? parent.output_id : saveUpload(user.id, originalImage, 'base', '生成底图');
      const referenceIds = referenceImages.map((image) => saveUpload(user.id, image, 'material', '附加素材'));
      const id = randomUUID();
      db.prepare('INSERT INTO jobs (id,user_id,request_key,state,prompt,original_id,parent_id,reference_ids,created_at,quota_day,provider_config,image_provider,image_model) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, user.id, body.requestKey, 'queued', body.request.trim(), originalId, parent?.id || null, JSON.stringify(referenceIds), Date.now(), dayKey(), modelSettings.seal(providerConfig), providerConfig.kind, providerConfig.model);
      setWorkspace(user.id, originalId, parent?.id || null, referenceIds, parent ? '当前效果图' : '当前底图');
      db.exec('COMMIT');
      queueMicrotask(drainQueue);
      return ownedJob(user.id, id);
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  const adminUsage = createAdminUsage({ db, json, publicJob, HTTPError, dayKey });

  async function api(req, res, path) {
    if (req.method === 'GET' && path === '/api/health') return json(res, 200, { ok: true });
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== config.publicURL) throw new HTTPError(403, '请求来源不匹配，请使用配置的站点地址访问。');
    if (req.method === 'POST' && path === '/api/login') {
      const body = await readJSON(req);
      const username = typeof body.username === 'string' ? body.username.trim().slice(0, 32) : '';
      const password = typeof body.password === 'string' ? body.password.slice(0, 129) : '';
      const key = `${req.socket.remoteAddress}:${username.toLowerCase()}`;
      const now = Date.now();
      for (const [id, value] of attempts) if (value.until < now) attempts.delete(id);
      const attempt = attempts.get(key) || { count: 0, until: now + 15 * 60 * 1000 };
      if (attempt.count >= 8) throw new HTTPError(429, '登录尝试过多，请 15 分钟后重试。');
      attempt.count++;
      attempts.set(key, attempt);
      if (attempts.size > 10000) attempts.delete(attempts.keys().next().value);
      const user = db.prepare('SELECT * FROM users WHERE username=?').get(username);
      const valid = await verifyPassword(password, user?.password_hash || dummyPassword);
      if (!user?.active || !valid) throw new HTTPError(401, '账号或密码错误。');
      attempts.delete(key);
      db.prepare('DELETE FROM sessions WHERE expires<?').run(now);
      const token = randomBytes(32).toString('hex');
      db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(sha256(token), user.id, now + sessionAge * 1000);
      const secure = config.publicURL.startsWith('https:') ? '; Secure' : '';
      return json(res, 200, { user: publicUser(user) }, { 'Set-Cookie': `jx_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${sessionAge}${secure}` });
    }
    const user = authenticate(req);
    if (req.method === 'GET' && path === '/api/me') return json(res, 200, { user: publicUser(user), ai: modelSettings.status() });
    if (req.method === 'POST' && path === '/api/logout') {
      const token = req.headers.cookie.split(';').map((item) => item.trim()).find((item) => item.startsWith('jx_session='))?.slice(11);
      db.prepare('DELETE FROM sessions WHERE hash=?').run(sha256(token || ''));
      return json(res, 200, { ok: true }, { 'Set-Cookie': 'jx_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
    }
    if (req.method === 'POST' && path === '/api/password') {
      const body = await readJSON(req);
      validAccount(user.username, body.newPassword);
      if (typeof body.oldPassword !== 'string' || body.oldPassword.length > 128 || !await verifyPassword(body.oldPassword, user.password_hash)) throw new HTTPError(400, '原密码错误。');
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(await passwordHash(body.newPassword), user.id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
      return json(res, 200, { ok: true }, { 'Set-Cookie': 'jx_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
    }
    if (req.method === 'GET' && path === '/api/workspace') return json(res, 200, { workspace: workspaceFor(user.id) });
    if (req.method === 'PUT' && path === '/api/workspace') return json(res, 200, { workspace: saveWorkspace(user, await readJSON(req)) });
    if (req.method === 'GET' && path === '/api/history') return json(res, 200, { jobs: db.prepare('SELECT * FROM jobs WHERE user_id=? ORDER BY created_at DESC LIMIT 100').all(user.id).map(publicJob) });
    if (req.method === 'POST' && path === '/api/jobs') return json(res, 202, { job: publicJob(createJob(user, await readJSON(req))) });
    const jobRoute = path.match(/^\/api\/jobs\/([\w-]+)(\/cancel)?$/);
    if (jobRoute) {
      const job = ownedJob(user.id, jobRoute[1]);
      if (req.method === 'GET' && !jobRoute[2]) return json(res, 200, { job: publicJob(job) });
      if (req.method === 'POST' && jobRoute[2]) {
        db.prepare("UPDATE jobs SET state='cancelled', finished_at=?, provider_config=NULL WHERE id=? AND state IN ('queued','running')").run(Date.now(), job.id);
        controllers.get(job.id)?.abort();
        return json(res, 200, { job: publicJob(ownedJob(user.id, job.id)) });
      }
    }
    const mediaRoute = path.match(/^\/api\/media\/([\w-]+)$/);
    if (req.method === 'GET' && mediaRoute) {
      const record = db.prepare('SELECT mime, bytes FROM assets WHERE id=? AND user_id=?').get(mediaRoute[1], user.id);
      if (!record) throw new HTTPError(404, '图片不存在。');
      res.writeHead(200, { 'Content-Type': record.mime, 'Cache-Control': 'no-store', 'Content-Length': record.bytes.length });
      return res.end(Buffer.from(record.bytes));
    }
    if (path.startsWith('/api/admin/')) {
      if (user.role !== 'admin') throw new HTTPError(403, '需要管理员权限。');
      if (adminUsage(req, res, path)) return;
      if (req.method === 'GET' && path === '/api/admin/config') return json(res, 200, modelSettings.publicSettings());
      if (req.method === 'PUT' && path === '/api/admin/config') return json(res, 200, modelSettings.save(await readJSON(req)));
      if (req.method === 'GET' && path === '/api/admin/users') return json(res, 200, { users: db.prepare('SELECT * FROM users ORDER BY username').all().map(publicUser) });
      if (req.method === 'POST' && path === '/api/admin/users') {
        const body = await readJSON(req);
        validAccount(body.username, body.password);
        if (db.prepare('SELECT id FROM users WHERE username=?').get(body.username)) throw new HTTPError(409, '账号已经存在。');
        const limit = integer(body.dailyLimit, config.dailyLimit, 0, 1000);
        const id = randomUUID();
        db.prepare('INSERT INTO users VALUES (?,?,?,?,?,?,1)').run(id, body.username, String(body.name || body.username).slice(0, 30), await passwordHash(body.password), 'sales', limit);
        return json(res, 201, { user: publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(id)) });
      }
      const userRoute = path.match(/^\/api\/admin\/users\/([\w-]+)$/);
      if (req.method === 'PATCH' && userRoute) {
        const target = db.prepare('SELECT * FROM users WHERE id=?').get(userRoute[1]);
        if (!target) throw new HTTPError(404, '账号不存在。');
        const body = await readJSON(req);
        if (target.role === 'admin' && body.active === false) throw new HTTPError(400, '管理员账号不能停用。');
        const limit = integer(body.dailyLimit, target.daily_limit, 0, 1000);
        if (body.password) validAccount(target.username, body.password);
        const hash = body.password ? await passwordHash(body.password) : target.password_hash;
        const active = typeof body.active === 'boolean' ? Number(body.active) : target.active;
        db.prepare('UPDATE users SET daily_limit=?, active=?, password_hash=? WHERE id=?').run(limit, active, hash, target.id);
        if (!active || body.password) {
          db.prepare('DELETE FROM sessions WHERE user_id=?').run(target.id);
          const jobs = db.prepare("SELECT id FROM jobs WHERE user_id=? AND state IN ('queued','running')").all(target.id);
          db.prepare("UPDATE jobs SET state='cancelled', finished_at=?, provider_config=NULL WHERE user_id=? AND state IN ('queued','running')").run(Date.now(), target.id);
          for (const job of jobs) controllers.get(job.id)?.abort();
        }
        return json(res, 200, { user: publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(target.id)) });
      }
    }
    throw new HTTPError(404, '接口不存在。');
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    try {
      const path = new URL(req.url, config.publicURL).pathname;
      if (path.startsWith('/api/')) return await api(req, res, path);
      const file = path === '/' ? 'index.html' : path.slice(1);
      const allowed = ['index.html', 'style.css', 'app.js', 'admin.js', 'assets/onsite.jpg', 'assets/result.png'];
      if (!['GET', 'HEAD'].includes(req.method) || !allowed.includes(file)) throw new HTTPError(404, '页面不存在。');
      const bytes = await readFile(resolve(root, 'dist', file));
      const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png' };
      res.writeHead(200, { 'Content-Type': types[extname(file)], 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : bytes);
    } catch (error) {
      const status = error instanceof HTTPError || error instanceof ConfigurationError ? error.status : 500;
      if (status === 500) console.error(`请求处理失败 (${error.name || 'Error'})`);
      if (!res.headersSent) json(res, status, { error: status === 500 ? '服务暂时不可用，请稍后重试。' : error.message });
      else res.end();
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;

  return {
    config, server,
    async close() {
      closed = true;
      for (const controller of controllers.values()) controller.abort();
      await Promise.allSettled([...workers]);
      if (server.listening) {
        const stopped = new Promise((resolveClose) => server.close(resolveClose));
        server.closeIdleConnections();
        await stopped;
      }
      db.close();
    },
  };
}
