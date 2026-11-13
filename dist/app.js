const $ = (id) => document.getElementById(id);
const DEMO_PHOTO = 'assets/onsite.jpg';
const DEMO_REQUEST = '左侧短面写“湖北四联”，正面写“海燕冻品供应链”，做白色发光字。';
const state = { user: null, ai: {}, source: null, references: [], jobs: [], current: null, busy: false, uploading: false, jobId: null, run: 0, pending: null };
let toastTimer;
let progressTimer;
let progressStartedAt = 0;
let progressState = 'submitting';
let shareAsset = { url: null, file: null, pending: null };
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
}
function updateBrief() {
  const text = $('brief').value.trim();
  $('textCount').textContent = `${text.length} / 1200`;
  $('intentTitle').textContent = state.current ? '基于选定方案继续修改' : '根据现场照片安排设计';
  $('intentDescription').textContent = '自动安排位置、布局、透视与材质';
  syncResultActions();
  $('generateButton').disabled = state.busy || state.uploading || !state.source || !text || !state.user;
}
function syncResultActions() {
  const visible = !!state.current?.image && state.source === state.current.image && !state.busy && !state.uploading;
  $('stageShare').hidden = !visible;
  $('quickShare').hidden = !visible;
  $('resultActions').hidden = !visible;
}
function updateCountdown() {
  if (!state.busy) return;
  if (progressState === 'queued') {
    $('progressCountdown').textContent = '…';
    $('progressCountdownLabel').textContent = '排队中，开始生成后计时';
    return;
  }
  const elapsed = Math.max(0, Math.floor((Date.now() - progressStartedAt) / 1000));
  const remaining = Math.max(0, 20 - elapsed);
  $('progressCountdown').textContent = String(remaining || elapsed);
  $('progressCountdownLabel').textContent = remaining ? '预计剩余秒' : '已用秒数 · 仍在生成，请稍候';
}
function focusPhotoStage() {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  $(state.busy ? 'progressTitle' : 'photoStage').focus({ preventScroll: true });
  requestAnimationFrame(() => $('photoStage').scrollIntoView({
    behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center',
  }));
}
function setBusy(busy) {
  const wasBusy = state.busy;
  state.busy = busy;
  if (busy && !wasBusy) {
    progressStartedAt = Date.now(); progressState = 'submitting';
    clearInterval(progressTimer);
    progressTimer = setInterval(updateCountdown, 1000);
    updateCountdown();
  } else if (!busy) { clearInterval(progressTimer); progressTimer = null; }
  $('processing').hidden = !busy;
  for (const id of ['brief', 'changePhoto', 'newProject', 'demoButton', 'attachButton', 'voiceButton', 'emptyUpload']) $(id).disabled = busy || state.uploading;
  $('generateLabel').textContent = busy ? '正在生成…' : state.current ? '按新要求修改' : '生成效果图';
  $('cancelGeneration').disabled = !state.jobId;
  document.querySelectorAll('[data-edit]').forEach((button) => { button.disabled = busy || state.uploading; });
  updateBrief();
}
function showLogin(message = '') {
  state.user = null;
  state.run++;
  $('loginScreen').hidden = false;
  $('loginError').textContent = message;
  $('accountButton').disabled = true;
  $('accountButton').textContent = '请登录';
  $('usageDialog').close(); $('usageDetail').close(); $('adminPreview').close();
  $('usageSummary').replaceChildren(); $('usageUser').replaceChildren();
  $('usageRecords').replaceChildren(); $('usageDetailBody').replaceChildren(); $('adminPreviewImage').removeAttribute('src');
  $('accountDialog').close();
  $('imageDialog').close();
  $('shareDialog').close();
  $('shareImage').removeAttribute('src');
  $('fullImage').removeAttribute('src');
  shareAsset = { url: null, file: null, pending: null };
  setBusy(false);
}
async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin', ...options,
    headers: { ...(typeof options.body === 'string' ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
  });
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('后端响应无效，请检查部署和反向代理。');
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== '/api/login') showLogin('登录已过期，请重新登录。');
    const error = new Error(data.error || '请求未完成，请稍后重试。');
    error.status = response.status;
    throw error;
  }
  return data;
}
async function refreshMe() {
  const data = await api('/api/me');
  state.user = data.user;
  state.ai = data.ai;
  $('accountButton').disabled = false;
  $('accountButton').textContent = `${data.user.name} · 今日剩余 ${Math.max(0, data.user.dailyLimit - data.user.usedToday)} 次`;
  $('accountSummary').textContent = `${data.user.name}（${data.user.username}），今日已提交 ${data.user.usedToday}/${data.user.dailyLimit} 次。`;
  $('adminPanel').hidden = data.user.role !== 'admin';
  $('modeNote').textContent = data.ai.configured ? `AI 效果图 · ${data.ai.imageModel} · 自动保存` : data.ai.imageNotice;
  $('loginScreen').hidden = true;
  updateBrief();
}
function displayOriginal() {
  state.source = state.current?.source || state.source;
  $('preview').hidden = !state.source;
  $('emptyPhoto').hidden = !!state.source;
  $('changePhoto').hidden = !state.source;
  if (state.source) $('preview').src = state.source;
  else $('preview').removeAttribute('src');
  $('preview').alt = '当前编辑底图';
  $('originalTab').classList.add('selected');
  $('resultTab').classList.remove('selected');
  $('photoLabel').textContent = state.source ? '当前底图' : '等待上传';
  updateBrief();
}
function setUploading(value) {
  state.uploading = value;
  setBusy(state.busy);
}
async function persistWorkspace() {
  if (!state.source || !state.user) return;
  const run = state.run;
  const userId = state.user.id;
  const source = state.source;
  const { workspace } = await api('/api/workspace', { method: 'PUT', body: JSON.stringify({
    source: source.startsWith('/api/media/') || source.startsWith('data:') ? source : await imageDataURL(source),
    parentId: state.current?.image === source ? state.current.id : null,
    references: await Promise.all(state.references.map((value) => value.startsWith('/api/media/') || value.startsWith('data:') ? value : imageDataURL(value))),
    name: $('photoTitle').textContent,
  }) });
  if (state.run !== run || state.user?.id !== userId || state.source !== source) return;
  state.source = workspace.source;
  state.references = workspace.references;
  $('preview').src = workspace.source;
  renderReferences();
}
async function saveSelectedWorkspace() {
  if (state.busy || state.uploading) return;
  setUploading(true);
  try { await persistWorkspace(); }
  catch (error) { toast(`图片已显示，但保存失败：${error.message}`); }
  finally { setUploading(false); }
}
function renderReferences() {
  $('attachments').replaceChildren();
  for (const [index, source] of state.references.entries()) {
    const tile = document.createElement('div');
    tile.className = 'attachment';
    const image = document.createElement('img');
    image.src = source;
    image.alt = `素材${index + 1}`;
    const caption = document.createElement('span'); caption.className = 'attachment-caption'; caption.textContent = `素材${index + 1}`;
    const button = document.createElement('button');
    button.textContent = '×';
    button.setAttribute('aria-label', '移除参考素材');
    button.onclick = () => {
      if (state.busy || state.uploading) return;
      state.references = state.references.filter((value) => value !== source);
      renderReferences();
      saveSelectedWorkspace();
    };
    tile.append(image, caption, button);
    $('attachments').append(tile);
  }
}
function startFresh(useDemo = false) {
  if (state.busy) return;
  state.run++;
  state.current = null;
  state.pending = null;
  state.source = useDemo ? DEMO_PHOTO : null;
  state.references = [];
  renderReferences();
  $('brief').value = useDemo ? DEMO_REQUEST : '';
  $('photoTitle').textContent = useDemo ? '示例 · 冻品供应链' : '上传需要修改的图片';
  $('previewHint').textContent = useDemo ? '当前为示例照片' : '上传后会记住你的最新图片';
  $('resultActions').hidden = true;
  $('quickShare').hidden = true;
  $('resultTab').disabled = true;
  $('generateLabel').textContent = '生成效果图';
  displayOriginal();
  updateBrief();
}
function showResult(job) {
  state.current = job;
  state.source = job.image;
  $('preview').hidden = false; $('emptyPhoto').hidden = true; $('changePhoto').hidden = false;
  $('preview').src = job.image;
  $('preview').alt = 'AI 现场广告效果图';
  $('resultTab').disabled = false;
  $('resultTab').classList.add('selected');
  $('originalTab').classList.remove('selected');
  $('photoLabel').textContent = 'AI 效果图';
  $('photoTitle').textContent = '现场广告 · 效果方案';
  $('resultActions').hidden = false;
  $('quickShare').hidden = false;
  const seconds = Math.round((job.finishedAt - job.startedAt) / 1000);
  $('previewHint').textContent = `已保存到你的账号 · 生成用时 ${seconds} 秒`;
  $('generateLabel').textContent = '按新要求修改';
  updateBrief();
  renderHistory();
  prepareResultFile(job);
}
function selectVersion(job) {
  if (state.busy || state.uploading) return;
  state.pending = null;
  $('brief').value = job.request;
  state.references = [...job.references];
  renderReferences();
  showResult(job);
  saveSelectedWorkspace();
}
const statusNames = { queued: '排队中', running: '生成中', succeeded: '已完成', failed: '失败', cancelled: '已取消' };
function renderHistory() {
  $('historyCount').textContent = state.jobs.length;
  $('historyList').replaceChildren();
  if (!state.jobs.length) {
    const empty = document.createElement('p');
    empty.className = 'empty-history';
    empty.textContent = '还没有方案，上传照片开始吧。';
    $('historyList').append(empty);
  }
  for (const job of state.jobs) {
    const button = document.createElement('button');
    button.className = `version-card${job.id === state.current?.id ? ' current' : ''}`;
    const image = document.createElement('img');
    image.src = job.image || job.source;
    image.alt = '方案缩略图';
    image.loading = 'lazy';
    const title = document.createElement('strong');
    title.textContent = `${statusNames[job.state]} · ${new Date(job.createdAt).toLocaleDateString('zh-CN')}`;
    const caption = document.createElement('p');
    caption.textContent = job.error || job.request;
    button.append(image, title, caption);
    button.onclick = () => {
      if (state.busy || state.uploading) { toast('请先等待当前图片保存或生成完成'); return; }
      if (job.state === 'succeeded') selectVersion(job);
      else if (['queued', 'running'].includes(job.state)) resumeJob(job);
      else {
        startFresh();
        state.source = job.source;
        state.references = [...job.references];
        $('brief').value = job.request;
        renderReferences(); displayOriginal(); updateBrief(); saveSelectedWorkspace();
        toast(job.error || '此任务已取消，可修改需求后重新生成');
      }
      $('photoStage').scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    $('historyList').append(button);
  }
}
async function refreshHistory() {
  const { jobs } = await api('/api/history');
  state.jobs = jobs;
  renderHistory();
  return jobs;
}
function blobDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('图片无法读取，请重新上传。'));
    reader.readAsDataURL(blob);
  });
}
async function imageDataURL(source) {
  if (source.startsWith('data:')) return source;
  const response = await fetch(source, { credentials: 'same-origin' });
  if (!response.ok) throw new Error('照片读取失败，请重新登录或上传。');
  return blobDataURL(await response.blob());
}
async function readPhoto(file, material = false) {
  if (!file.type.startsWith('image/') || file.size > 20 * 1024 * 1024) throw new Error('请选择 20 MB 以内的图片。');
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('无法读取图片，请使用 JPG 或 PNG 照片。'));
      img.src = url;
    });
    const ratio = Math.min(1, 1800 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
    const context = canvas.getContext('2d');
    if (!material) {
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const data = material ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', .88);
    if (data.length > 8 * 1024 * 1024) throw new Error('压缩后的图片仍过大，请换一张照片。');
    return data;
  } finally { URL.revokeObjectURL(url); }
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function newRequestKey() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const values = crypto.getRandomValues(new Uint32Array(4));
  return Array.from(values, (value) => value.toString(16).padStart(8, '0')).join('-');
}
async function pollJob(id, run) {
  let failures = 0;
  while (state.user && state.run === run) {
    let job;
    try { ({ job } = await api(`/api/jobs/${id}`)); failures = 0; }
    catch (error) {
      if (!state.user || state.run !== run) return;
      if (error.status === 404) { state.jobId = null; setBusy(false); toast(error.message); return; }
      failures++;
      $('progressTitle').textContent = '正在恢复连接';
      $('progressText').textContent = '服务器会继续处理，也可稍后从历史方案查看。预计20秒内出效果图。';
      await delay(Math.min(10000, failures * 2000));
      continue;
    }
    if (state.run !== run) return;
    progressState = job.state;
    progressStartedAt = job.startedAt || job.createdAt;
    updateCountdown();
    const seconds = Math.max(0, Math.round((Date.now() - job.createdAt) / 1000));
    $('progressTitle').textContent = job.state === 'queued' ? '正在排队' : '正在生成效果图';
    $('progressText').textContent = `${job.state === 'queued' ? '等待可用生成通道' : 'AI 正在处理现场照片'} · 已等待 ${seconds} 秒。${seconds < 20 ? '预计20秒内出效果图。' : '本次用时较长，请稍候。'}`;
    if (['succeeded', 'failed', 'cancelled'].includes(job.state)) {
      state.jobId = null;
      setBusy(false);
      if (job.state === 'succeeded') { showResult(job); focusPhotoStage(); toast('效果图已生成并保存'); }
      else toast(job.error || '任务已取消。已提交到服务商的请求可能仍会计费。');
      await Promise.allSettled([refreshMe(), refreshHistory()]);
      return;
    }
    await delay(1800);
  }
}
function resumeJob(job) {
  state.current = null;
  state.source = job.source;
  $('brief').value = job.request;
  state.references = [...job.references];
  renderReferences();
  state.jobId = job.id;
  const run = ++state.run;
  displayOriginal(); setBusy(true); focusPhotoStage();
  pollJob(job.id, run).catch((error) => toast(error.message));
}
async function generate() {
  if (state.busy || state.uploading || !state.source || !state.user || !$('brief').value.trim()) return;
  // The server validates current settings on submission; cached /api/me is display-only.
  state.jobId = null;
  setBusy(true);
  $('progressTitle').textContent = '正在提交';
  $('progressText').textContent = '正在上传现场照片与设计需求。预计20秒内出效果图。';
  focusPhotoStage();
  const run = ++state.run;
  try {
    const content = {
      request: $('brief').value.trim(), parentId: state.current?.image === state.source ? state.current.id : null,
      source: state.source.startsWith('/api/media/') ? state.source : await imageDataURL(state.source),
      references: await Promise.all(state.references.map((value) => value.startsWith('/api/media/') ? value : imageDataURL(value))),
    };
    const fingerprint = JSON.stringify(content);
    if (state.pending?.fingerprint !== fingerprint) state.pending = { fingerprint, payload: { ...content, requestKey: newRequestKey() } };
    const { job } = await api('/api/jobs', { method: 'POST', body: JSON.stringify(state.pending.payload) });
    state.pending = null;
    if (state.run !== run) return;
    state.jobId = job.id;
    $('cancelGeneration').disabled = false;
    await pollJob(job.id, run);
  } catch (error) {
    if (state.run !== run) return;
    state.jobId = null; setBusy(false);
    toast(error.status ? error.message : '提交状态未确认。可重试相同需求，或到历史方案查看。');
    await Promise.allSettled([refreshHistory(), refreshMe()]);
  }
}
async function cancelGeneration() {
  if (!state.jobId) return;
  $('cancelGeneration').disabled = true;
  try { await api(`/api/jobs/${state.jobId}/cancel`, { method: 'POST', body: '{}' }); }
  catch (error) { toast(error.message); $('cancelGeneration').disabled = false; }
}
function renderModelSettings(settings) {
  state.modelSettings = settings;
  $('modelSettingsError').textContent = '';
  const form = $('modelSettingsForm');
  form.elements.imageProvider.value = settings.imageProvider;
  $('providerFields').replaceChildren();
  const fields = [
    ['baseURL', '接口地址', 'url'], ['apiKey', 'API Key', 'password'],
    ['imageModel', '图像模型', 'text'],
    ['quality', '图像质量（可留空）', 'text'], ['size', '图像尺寸（可留空）', 'text'],
  ];
  for (const [id, provider] of Object.entries(settings.providers)) {
    const details = document.createElement('details');
    details.open = id === settings.imageProvider;
    const summary = document.createElement('summary');
    summary.textContent = `${provider.label} · ${provider.hasKey ? '密钥已保存' : '未配置密钥'}`;
    details.append(summary);
    for (const [field, labelText, type] of fields) {
      const label = document.createElement('label'); label.textContent = labelText;
      const input = document.createElement('input');
      input.name = `${id}.${field}`; input.type = type;
      input.maxLength = field === 'apiKey' ? 4096 : field === 'baseURL' ? 500 : 200;
      input.value = field === 'apiKey' ? '' : provider[field];
      input.required = ['baseURL', 'imageModel'].includes(field);
      if (field === 'apiKey') {
        input.autocomplete = 'new-password';
        input.placeholder = provider.hasKey ? '已保存，留空保留原密钥' : '填写此供应商的 API Key';
      }
      label.append(input); details.append(label);
    }
    const clearLabel = document.createElement('label'); clearLabel.className = 'checkbox-label';
    const clear = document.createElement('input'); clear.type = 'checkbox'; clear.name = `${id}.clearKey`;
    clearLabel.append(clear, document.createTextNode('清除已保存的密钥'));
    details.append(clearLabel); $('providerFields').append(details);
  }
  function updateCapability() {
    const provider = settings.providers[form.elements.imageProvider.value];
    $('imageCapabilityNotice').textContent = provider.imageEditing ? '支持参考照片编辑，实际可用模型以你的接口权限为准。' : settings.imageNotice;
    $('imageCapabilityNotice').classList.toggle('unsupported', !provider.imageEditing);
  }
  form.elements.imageProvider.onchange = updateCapability;
  updateCapability();
}
async function openAccount() {
  $('accountError').textContent = '';
  if (!$('accountDialog').open) $('accountDialog').showModal();
  try {
    await refreshMe();
    if (state.user.role !== 'admin') return;
    const [config, users] = await Promise.all([api('/api/admin/config'), api('/api/admin/users')]);
    renderModelSettings(config);
    renderUsers(users.users);
  } catch (error) { $('accountError').textContent = error.message; }
}
function renderUsers(users) {
  $('userList').replaceChildren();
  for (const user of users) {
    const row = document.createElement('div'); row.className = 'user-row';
    const description = document.createElement('div');
    const label = document.createElement('strong'); label.textContent = `${user.name} · ${user.username}`;
    const detail = document.createElement('small'); detail.textContent = `${user.active ? '启用' : '停用'} · 今日 ${user.usedToday}/${user.dailyLimit} 次`;
    description.append(label, detail); row.append(description);
    const button = document.createElement('button'); button.textContent = '管理'; button.className = 'user-manage';
    button.onclick = () => {
      row.querySelector('.user-editor')?.remove();
      const form = document.createElement('form'); form.className = 'user-editor settings-form';
      form.innerHTML = '<label>每日次数<input name="dailyLimit" type="number" min="0" max="1000" required></label><label>重置密码<input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="128" placeholder="留空保留原密码"></label><label class="checkbox-label"><input name="active" type="checkbox">启用账号</label><button class="save-button" type="submit">保存</button>';
      form.elements.dailyLimit.value = user.dailyLimit;
      form.elements.active.checked = user.active;
      if (user.role === 'admin') form.elements.active.disabled = true;
      form.onsubmit = async (event) => {
        event.preventDefault();
        const submit = form.querySelector('[type=submit]'); submit.disabled = true;
        try {
          await api(`/api/admin/users/${user.id}`, { method: 'PATCH', body: JSON.stringify({ dailyLimit: Number(form.elements.dailyLimit.value), active: form.elements.active.checked, password: form.elements.password.value || undefined }) });
          toast('账号已更新');
          if (user.id === state.user.id && form.elements.password.value) showLogin('密码已更新，请重新登录。');
          else await openAccount();
        } catch (error) { $('accountError').textContent = error.message; }
        finally { submit.disabled = false; }
      };
      row.append(form);
    };
    row.append(button); $('userList').append(row);
  }
}
$('voiceButton').onclick = () => {
  if (state.busy || !state.user) return;
  const input = $('brief');
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  toast('点击手机输入法中的麦克风，即可说出需求');
};
$('brief').addEventListener('input', updateBrief);
$('generateButton').onclick = generate;
$('cancelGeneration').onclick = cancelGeneration;
$('originalTab').onclick = () => { if (state.busy || state.uploading) return; displayOriginal(); saveSelectedWorkspace(); };
$('resultTab').onclick = () => { if (state.busy || state.uploading) return; if (state.current) { showResult(state.current); saveSelectedWorkspace(); } };
$('emptyUpload').onclick = () => { if (!state.busy && !state.uploading) $('photoInput').click(); };
$('changePhoto').onclick = () => { if (!state.busy) $('photoInput').click(); };
$('newProject').onclick = () => { if (!state.busy) $('photoInput').click(); };
$('demoButton').onclick = () => { if (state.busy || state.uploading) return; startFresh(true); saveSelectedWorkspace(); toast('示例照片将通过真实 AI 接口生成并使用额度'); };
$('workNav').onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });
$('historyNav').onclick = async () => {
  $('historyPanel').hidden = false;
  try { await refreshHistory(); } catch (error) { toast(error.message); }
  $('historyPanel').scrollIntoView({ behavior: 'smooth', block: 'center' });
};
$('versionButton').onclick = () => $('historyNav').onclick();
$('photoInput').onchange = async (event) => {
  const file = event.target.files[0]; event.target.value = '';
  if (!file || state.busy || state.uploading || !state.user) return;
  const userId = state.user.id;
  setUploading(true);
  try {
    const source = await readPhoto(file);
    if (state.user?.id !== userId) return;
    startFresh(); state.source = source; $('photoTitle').textContent = file.name;
    displayOriginal(); updateBrief();
    await persistWorkspace();
    toast('底图已保存，请输入需要修改的内容');
  } catch (error) { toast(error.message); }
  finally { setUploading(false); }
};
$('attachButton').onclick = () => { if (!state.busy && !state.uploading && state.source) $('attachmentInput').click(); else if (!state.source) toast('请先上传需要修改的底图'); };
$('attachmentInput').onchange = async (event) => {
  const files = Array.from(event.target.files); event.target.value = '';
  if (!files.length || state.busy || state.uploading || !state.source || !state.user) return;
  const userId = state.user.id;
  setUploading(true);
  try {
    for (const file of files) {
      if (state.references.length >= 3) { toast('最多添加 3 张二维码或 Logo 素材'); break; }
      const source = await readPhoto(file, true);
      if (state.user?.id !== userId) return;
      state.references.push(source); renderReferences();
    }
    await persistWorkspace();
    toast('素材已保存，请在文字中说明使用哪张素材及放置位置');
  } catch (error) { toast(error.message); }
  finally { setUploading(false); }
};
document.querySelectorAll('[data-edit]').forEach((button) => {
  button.onclick = () => {
    if (state.busy) return;
    $('brief').value = button.dataset.edit;
    updateBrief(); generate();
  };
});
function openImage() {
  if (!state.source) return;
  $('fullImage').src = $('preview').src;
  $('imageDialog').classList.remove('zoomed');
  $('zoomToggle').textContent = '放大 2×';
  $('zoomToggle').setAttribute('aria-pressed', 'false');
  $('viewerShare').hidden = !state.current || state.source !== state.current.image;
  $('imageDialog').showModal();
  $('imageViewport').scrollTo(0, 0);
}
function prepareResultFile(job) {
  if (shareAsset.url === job.image && shareAsset.pending) return shareAsset.pending;
  const entry = { url: job.image, file: null, pending: null };
  shareAsset = entry;
  entry.pending = (async () => {
    try {
      const response = await fetch(job.image, { credentials: 'same-origin', signal: globalThis.AbortSignal?.timeout?.(15000) });
      if (!response.ok) throw new Error('图片读取失败');
      const blob = await response.blob();
      const extension = blob.type.includes('png') ? 'png' : blob.type.includes('webp') ? 'webp' : 'jpg';
      entry.file = new File([blob], `见效-${job.id.slice(0, 8)}.${extension}`, { type: blob.type });
      return entry.file;
    } catch { entry.pending = null; return null; }
  })();
  return entry.pending;
}
function showShareFallback() {
  if (!state.current) return;
  $('shareImage').src = state.current.image;
  if (!$('shareDialog').open) $('shareDialog').showModal();
}
async function shareResult() {
  if (!state.current) return;
  const file = shareAsset.url === state.current.image ? shareAsset.file : null;
  if (file && navigator.share && navigator.canShare?.({ files: [file] })) {
    try {
      // File is preloaded so native sharing retains the user's click activation.
      await navigator.share({ files: [file], title: '现场广告效果图' });
      return;
    } catch (error) { if (error.name === 'AbortError') return; }
  }
  showShareFallback();
}
async function saveResult() {
  if (!state.current) return;
  const job = state.current;
  const file = await prepareResultFile(job);
  if (!file || state.current?.id !== job.id) { toast('图片读取失败，请重新登录后重试'); return; }
  const url = URL.createObjectURL(file);
  const link = document.createElement('a'); link.href = url; link.download = file.name;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  toast('已准备保存图片，手机也可长按图片存入相册，再从微信或 QQ 发送');
}
$('zoomPhoto').onclick = openImage;
$('preview').onclick = openImage;
$('preview').onkeydown = (event) => { if (['Enter', ' '].includes(event.key)) { event.preventDefault(); openImage(); } };
$('closeDialog').onclick = () => $('imageDialog').close();
$('imageDialog').onclick = (event) => { if (event.target === $('imageDialog')) $('imageDialog').close(); };
$('zoomToggle').onclick = () => {
  const zoomed = $('imageDialog').classList.toggle('zoomed');
  $('zoomToggle').textContent = zoomed ? '适应屏幕' : '放大 2×';
  $('zoomToggle').setAttribute('aria-pressed', String(zoomed));
};
$('fullImage').ondblclick = () => $('zoomToggle').click();
$('shareButton').onclick = shareResult;
$('quickShare').onclick = shareResult;
$('stageShare').onclick = shareResult;
$('viewerShare').onclick = shareResult;
$('saveButton').onclick = saveResult;
$('shareDownload').onclick = saveResult;
$('closeShare').onclick = () => $('shareDialog').close();
$('shareDialog').onclick = (event) => { if (event.target === $('shareDialog')) $('shareDialog').close(); };
$('loginForm').onsubmit = async (event) => {
  event.preventDefault(); $('loginSubmit').disabled = true; $('loginError').textContent = '';
  try {
    await api('/api/login', { method: 'POST', body: JSON.stringify({ username: $('loginUsername').value.trim(), password: $('loginPassword').value }) });
    $('loginPassword').value = ''; await initialize();
  } catch (error) { $('loginError').textContent = error.message; }
  finally { $('loginSubmit').disabled = false; }
};
$('accountButton').onclick = openAccount;
$('modelSettingsForm').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  $('saveModelSettings').disabled = true;
  $('modelSettingsError').textContent = '';
  try {
    const payload = {
      version: state.modelSettings.version,
      imageProvider: form.elements.imageProvider.value,
      providers: {},
    };
    for (const id of Object.keys(state.modelSettings.providers)) {
      const value = {};
      for (const field of ['baseURL', 'apiKey', 'imageModel', 'quality', 'size']) value[field] = form.elements[`${id}.${field}`].value;
      value.clearKey = form.elements[`${id}.clearKey`].checked;
      payload.providers[id] = value;
    }
    const saved = await api('/api/admin/config', { method: 'PUT', body: JSON.stringify(payload) });
    renderModelSettings(saved);
    await refreshMe();
    toast('模型配置已保存，新请求立即生效');
  } catch (error) { $('modelSettingsError').textContent = error.message; }
  finally { $('saveModelSettings').disabled = false; }
};
$('closeAccount').onclick = () => $('accountDialog').close();
$('logoutButton').onclick = async () => {
  try {
    await api('/api/logout', { method: 'POST', body: '{}' });
    state.jobs = []; state.current = null; state.references = []; state.jobId = null;
    state.source = null; $('preview').hidden = true; $('emptyPhoto').hidden = false; $('fullImage').src = ''; $('historyList').replaceChildren();
    showLogin();
  } catch (error) { $('accountError').textContent = error.message; }
};
$('passwordForm').onsubmit = async (event) => {
  event.preventDefault(); const form = event.target; const button = form.querySelector('button'); button.disabled = true;
  try {
    await api('/api/password', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    form.reset(); showLogin('密码已修改，请重新登录。');
  } catch (error) { $('accountError').textContent = error.message; }
  finally { button.disabled = false; }
};
$('createUserForm').onsubmit = async (event) => {
  event.preventDefault(); const form = event.target; const button = form.querySelector('button'); button.disabled = true;
  try {
    const values = Object.fromEntries(new FormData(form)); values.dailyLimit = Number(values.dailyLimit);
    await api('/api/admin/users', { method: 'POST', body: JSON.stringify(values) });
    form.reset(); toast('销售账号已创建'); await openAccount();
  } catch (error) { $('accountError').textContent = error.message; }
  finally { button.disabled = false; }
};
async function initialize() {
  state.run++; state.jobId = null; state.current = null; state.pending = null; state.uploading = true; setBusy(false);
  await refreshMe();
  startFresh();
  const [jobs, { workspace }] = await Promise.all([refreshHistory(), api('/api/workspace')]);
  if (workspace) {
    state.source = workspace.source;
    state.references = workspace.references;
    state.current = jobs.find((job) => job.id === workspace.parentId) || null;
    $('photoTitle').textContent = workspace.name;
    renderReferences();
    if (state.current && workspace.source === state.current.image) showResult(state.current);
    else displayOriginal();
    $('previewHint').textContent = '已恢复你上次使用的图片';
  } else {
    const latest = jobs[0];
    if (latest?.state === 'succeeded') { state.references = latest.references; renderReferences(); showResult(latest); await persistWorkspace(); }
    else if (latest) { state.source = latest.source; state.references = latest.references; renderReferences(); displayOriginal(); await persistWorkspace(); }
  }
  const pending = jobs.find((job) => ['queued', 'running'].includes(job.state));
  if (pending && (!workspace || pending.source === workspace.source)) resumeJob(pending);
  state.uploading = false; setBusy(state.busy);
  updateBrief();
}
updateBrief();
initialize().catch((error) => showLogin(error.status === 401 ? '' : '无法连接后端。请使用 Node.js 服务启动本站，并检查部署配置。'));
