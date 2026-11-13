import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export class ConfigurationError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export const providerCapabilities = {
  openai: { label: 'OpenAI / 兼容接口', imageEditing: true },
  openrouter: { label: 'OpenRouter', imageEditing: true },
  zcode: { label: '智谱 BigModel（ZCode）', imageEditing: false },
};
export const zcodeImageNotice = 'GLM-Image 模型支持图生图；当前 BigModel 托管 API 文档尚未确认参考图参数。此接入暂未启用现场照片编辑，请选择 OpenAI / 兼容接口或 OpenRouter。';

function text(value, name, maximum = 200, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > maximum || (!allowEmpty && !value.trim())) throw new ConfigurationError(`${name}无效。`);
  return value.trim();
}

function baseURL(value) {
  const input = text(value, '接口地址', 500);
  let url;
  try { url = new URL(input); } catch { throw new ConfigurationError('接口地址必须是完整的 HTTP 或 HTTPS 地址。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new ConfigurationError('接口地址不能包含账号、密码或查询参数。');
  return url.href.replace(/\/$/, '');
}

export async function createModelSettings(db, config) {
  db.exec('CREATE TABLE IF NOT EXISTS model_settings (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, encrypted TEXT NOT NULL)');
  const existing = db.prepare('SELECT * FROM model_settings WHERE id=1').get();
  const keyPath = resolve(config.dataDir, '.model-settings-key');
  let key;
  try { key = await readFile(keyPath); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (existing) throw new Error('模型配置解密文件丢失，请恢复数据卷中的 .model-settings-key。');
    key = randomBytes(32);
    await writeFile(keyPath, key, { flag: 'wx', mode: 0o600 });
  }
  if (key.length !== 32) throw new Error('模型配置解密文件无效。');

  function seal(value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const bytes = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
  }
  function unseal(value) {
    const bytes = Buffer.from(value, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
  }
  const defaults = {
    openai: { baseURL: config.baseURL, apiKey: config.apiKey, imageModel: config.model, quality: config.quality, size: config.size },
    openrouter: { baseURL: 'https://openrouter.ai/api/v1', apiKey: '', imageModel: 'bytedance-seed/seedream-5-0-flash', quality: '', size: '1K' },
    zcode: { baseURL: 'https://open.bigmodel.cn/api/paas/v4', apiKey: '', imageModel: 'glm-image', quality: 'hd', size: '1280x1280' },
  };
  if (!existing) {
    db.prepare('INSERT INTO model_settings VALUES (1,1,?)').run(seal({ imageProvider: 'openai', providers: defaults }));
  } else {
    const stored = unseal(existing.encrypted);
    const providers = {};
    for (const [id, values] of Object.entries(defaults)) {
      providers[id] = { ...values };
      for (const field of Object.keys(values)) {
        if (Object.hasOwn(stored.providers?.[id] || {}, field)) providers[id][field] = stored.providers[id][field];
      }
    }
    const migrated = { imageProvider: stored.imageProvider, providers };
    // Add the new supplier and remove retired speech settings, preserving image credentials.
    if (JSON.stringify(stored) !== JSON.stringify(migrated)) {
      db.prepare('UPDATE model_settings SET encrypted=?, version=version+1 WHERE id=1').run(seal(migrated));
    }
  }

  function read() {
    const record = db.prepare('SELECT * FROM model_settings WHERE id=1').get();
    return { version: record.version, ...unseal(record.encrypted) };
  }

  function publicSettings() {
    const settings = read();
    const providers = {};
    for (const [id, value] of Object.entries(settings.providers)) {
      const { apiKey, ...fields } = value;
      providers[id] = { ...fields, ...providerCapabilities[id], hasKey: !!apiKey };
    }
    return { version: settings.version, imageProvider: settings.imageProvider, providers, imageNotice: zcodeImageNotice };
  }

  function status() {
    const settings = read();
    const image = settings.providers[settings.imageProvider];
    const editing = providerCapabilities[settings.imageProvider].imageEditing;
    return {
      configured: !!image.apiKey && editing,
      imageProvider: settings.imageProvider, imageModel: image.imageModel,
      imageNotice: editing ? (image.apiKey ? '' : '图像接口密钥尚未配置，请联系管理员。') : zcodeImageNotice,
    };
  }

  function snapshot() {
    const settings = read();
    const kind = settings.imageProvider;
    const value = settings.providers[kind];
    if (!providerCapabilities[kind].imageEditing) throw new ConfigurationError(zcodeImageNotice);
    if (!value.apiKey || !value.imageModel) throw new ConfigurationError('图像接口尚未配置，请联系管理员。', 503);
    return { kind, baseURL: value.baseURL, apiKey: value.apiKey, model: value.imageModel, quality: value.quality, size: value.size, timeoutSeconds: config.timeoutSeconds };
  }

  function save(input) {
    const current = read();
    if (input.version !== current.version) throw new ConfigurationError('配置已被其他页面更新，请重新打开设置后保存。', 409);
    if (!Object.hasOwn(providerCapabilities, input.imageProvider)) throw new ConfigurationError('请选择支持的模型供应商。');
    if (!input.providers || typeof input.providers !== 'object') throw new ConfigurationError('缺少供应商配置。');
    const providers = {};
    for (const id of Object.keys(providerCapabilities)) {
      const value = input.providers[id];
      if (!value || typeof value !== 'object') throw new ConfigurationError('缺少供应商配置。');
      let apiKey = current.providers[id].apiKey;
      if (value.clearKey === true) apiKey = '';
      else if (typeof value.apiKey === 'string' && value.apiKey.trim()) {
        apiKey = text(value.apiKey, 'API Key', 4096);
        if (/[\r\n]/.test(apiKey)) throw new ConfigurationError('API Key 不能包含换行符。');
      }
      providers[id] = {
        baseURL: baseURL(value.baseURL), apiKey,
        imageModel: text(value.imageModel, '图像模型'),
        quality: text(value.quality, '图像质量', 100, true), size: text(value.size, '图像尺寸', 100, true),
      };
    }
    const saved = { imageProvider: input.imageProvider, providers };
    const result = db.prepare('UPDATE model_settings SET encrypted=?,version=version+1 WHERE id=1 AND version=?').run(seal(saved), current.version);
    if (!result.changes) throw new ConfigurationError('配置已发生变化，请刷新后重试。', 409);
    return publicSettings();
  }
  return { publicSettings, status, snapshot, save, seal, unseal };
}
