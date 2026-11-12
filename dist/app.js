const $ = (id) => document.getElementById(id);
const DEMO_REQUEST = '左侧短面写“湖北四联”，正面写“海燕冻品供应链”，做白色发光字。';
const DEMO_PHOTO = 'assets/onsite.jpg';
const state = { source: DEMO_PHOTO, isDemo: true, versions: [], current: null, busy: false, run: 0, attachments: [], recognition: null, listening: false };
let toastTimer;

function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4500);
}

function updateBrief() {
  const text = $('brief').value.trim();
  $('textCount').textContent = `${$('brief').value.length} / 1200`;
  let scene = '现场广告';
  if (/门头|短面|正面/.test(text)) scene = '门头';
  if (/背景墙/.test(text)) scene = '背景墙';
  if (/玻璃/.test(text)) scene = '玻璃贴';
  if (/灯箱/.test(text)) scene = '灯箱';
  const material = /发光/.test(text) ? '发光字' : '文字排版';
  const color = /金色/.test(text) ? '金色' : /红色/.test(text) ? '红色' : /绿色/.test(text) ? '绿色' : /白色/.test(text) ? '白色' : '';
  $('intentTitle').textContent = text ? `${color}${material} · ${scene}` : '等待你的想法';
  $('intentDescription').textContent = state.isDemo ? '文字位置与现场透视自动安排' : '自传照片使用固定位置的本地排版预览';
  $('generateButton').disabled = state.busy || !text;
}

function displayOriginal() {
  $('preview').src = state.source;
  $('preview').alt = '上传的现场原照片';
  $('originalTab').classList.add('selected');
  $('resultTab').classList.remove('selected');
  $('photoLabel').textContent = '原始现场';
}

function showVersion(version) {
  state.current = version;
  $('preview').src = version.image;
  $('preview').alt = version.kind === '案例效果' ? '白色发光字门头案例效果图' : '本地排版效果预览';
  $('resultTab').disabled = false;
  $('resultTab').classList.add('selected');
  $('originalTab').classList.remove('selected');
  $('photoLabel').textContent = `${version.kind} · V${version.number}`;
  $('resultActions').hidden = false;
  $('generateLabel').textContent = '按新要求修改';
  $('previewHint').textContent = version.kind === '案例效果' ? '预先生成的案例效果图，二维码未添加' : '本地排版预览，尚未接入 AI 出图';
  renderHistory();
}

function renderHistory() {
  $('historyCount').textContent = state.versions.length;
  $('historyList').replaceChildren();
  for (const version of [...state.versions].reverse()) {
    const button = document.createElement('button');
    button.className = `version-card${version === state.current ? ' current' : ''}`;
    const image = document.createElement('img');
    image.src = version.image;
    image.alt = `方案 ${version.number}`;
    const title = document.createElement('strong');
    title.textContent = `V${version.number} · ${version.kind}`;
    const caption = document.createElement('p');
    caption.textContent = version.request;
    button.append(image, title, caption);
    button.onclick = () => {
      state.source = version.source;
      state.isDemo = version.isDemo;
      $('brief').value = version.request;
      $('photoTitle').textContent = state.isDemo ? '冻品供应链 · 现场照片' : '客户现场 · 已上传';
      updateBrief();
      showVersion(version);
      $('photoStage').scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    $('historyList').append(button);
  }
}

function loadImage(source) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('图片读取失败，请换一张 JPG 或 PNG 图片。'));
    image.src = source;
  });
}

async function readPhoto(file) {
  if (!file.type.startsWith('image/')) throw new Error('请选择图片文件。');
  if (file.size > 20 * 1024 * 1024) throw new Error('图片超过 20 MB，请选择较小的照片。');
  const url = URL.createObjectURL(file);
  try {
    const image = await loadImage(url);
    const canvas = document.createElement('canvas');
    const ratio = Math.min(1, 1800 / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.round(image.naturalWidth * ratio);
    canvas.height = Math.round(image.naturalHeight * ratio);
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', .9);
  } finally { URL.revokeObjectURL(url); }
}

function cancelGeneration() {
  state.run++;
  state.busy = false;
  $('processing').hidden = true;
  $('brief').disabled = false;
  $('changePhoto').disabled = false;
  $('generateLabel').textContent = state.current ? '按新要求修改' : '生成效果图';
  updateBrief();
}

function reset(useDemo = false) {
  cancelGeneration();
  stopVoice();
  state.source = DEMO_PHOTO;
  state.isDemo = true;
  state.current = null;
  state.versions = [];
  state.attachments = [];
  $('attachments').replaceChildren();
  $('brief').value = useDemo ? DEMO_REQUEST : '';
  $('photoTitle').textContent = '冻品供应链 · 现场照片';
  $('previewHint').textContent = '已载入现场案例，可以直接体验';
  $('resultActions').hidden = true;
  $('resultTab').disabled = true;
  $('historyPanel').hidden = true;
  $('generateLabel').textContent = '生成效果图';
  displayOriginal();
  renderHistory();
  updateBrief();
}

function parseDesign(request) {
  const previous = state.current?.design || { left: '湖北四联', text: state.isDemo ? '海燕冻品供应链' : '', color: '#ffffff', glow: true, size: 1, position: .25, scene: '门头' };
  const design = { ...previous };
  const quoted = [...request.matchAll(/[“「「\"]([^”」\"]+)[”」\"]/g)].map((match) => match[1]);
  if (quoted.length >= 2) { design.left = quoted[0]; design.text = quoted[1]; }
  if (quoted.length === 1) design.text = quoted[0];
  if (!quoted.length) {
    const match = request.match(/(?:写上|文字是|内容是|写|叫|改成)[：:\s]*([^，。\n]+)/);
    if (match && !/^(金色|红色|白色|绿色|蓝色|黑色|发光字|大一点|小一点)$/.test(match[1].trim())) design.text = match[1].replace(/(?:的)?(?:白色|金色|红色)?发光字$/, '').trim();
  }
  if (!design.text) throw new Error('请告诉我要放上的文字，例如“门头写春日花店”。');
  const colors = { 金色: '#f9d27c', 红色: '#f25445', 绿色: '#6ba676', 白色: '#ffffff', 黑色: '#25362c', 蓝色: '#78baff' };
  for (const [name, value] of Object.entries(colors)) if (request.includes(name)) design.color = value;
  if (/大一点|放大/.test(request)) design.size = Math.min(1.45, design.size + .15);
  if (/小一点|缩小/.test(request)) design.size = Math.max(.6, design.size - .15);
  if (/取消发光|不发光/.test(request)) design.glow = false;
  else if (/发光/.test(request)) design.glow = true;
  if (/下移|往下/.test(request)) design.position = Math.min(.8, design.position + .1);
  if (/上移|往上/.test(request)) design.position = Math.max(.1, design.position - .1);
  for (const scene of ['背景墙', '玻璃贴', '灯箱', '门头']) if (request.includes(scene)) design.scene = scene;
  return design;
}

function makeLettering(text, design, width = 1400, height = 250) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  let fontSize = height * .57 * design.size;
  ctx.font = `700 ${fontSize}px "PingFang SC", "Microsoft YaHei", sans-serif`;
  fontSize *= Math.min(1, width * .88 / ctx.measureText(text).width);
  ctx.font = `700 ${fontSize}px "PingFang SC", "Microsoft YaHei", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#273b4890';
  for (let offset = 7; offset > 0; offset--) ctx.fillText(text, width / 2 + offset, height / 2 + offset);
  ctx.fillStyle = design.color;
  ctx.shadowColor = design.color;
  ctx.shadowBlur = design.glow ? 14 : 0;
  ctx.fillText(text, width / 2, height / 2);
  ctx.shadowBlur = 0;
  ctx.fillText(text, width / 2, height / 2);
  return canvas;
}

// Map a flat text layer to a photographed plane with a projective transform.
function projectLayer(ctx, layer, corners) {
  const [p0, p1, p2, p3] = corners;
  const dx1 = p1[0] - p2[0], dx2 = p3[0] - p2[0];
  const dy1 = p1[1] - p2[1], dy2 = p3[1] - p2[1];
  const dx3 = p0[0] - p1[0] + p2[0] - p3[0];
  const dy3 = p0[1] - p1[1] + p2[1] - p3[1];
  const divisor = dx1 * dy2 - dx2 * dy1;
  const g = Math.abs(divisor) < 1e-8 ? 0 : (dx3 * dy2 - dx2 * dy3) / divisor;
  const h = Math.abs(divisor) < 1e-8 ? 0 : (dx1 * dy3 - dx3 * dy1) / divisor;
  const a = p1[0] - p0[0] + g * p1[0], b = p3[0] - p0[0] + h * p3[0];
  const d = p1[1] - p0[1] + g * p1[1], e = p3[1] - p0[1] + h * p3[1];
  const point = (u, v) => [(a * u + b * v + p0[0]) / (g * u + h * v + 1), (d * u + e * v + p0[1]) / (g * u + h * v + 1)];
  const columns = 28, rows = 6;
  function triangle(source, target) {
    const [s0, s1, s2] = source, [t0, t1, t2] = target;
    const sx1 = s1[0] - s0[0], sy1 = s1[1] - s0[1], sx2 = s2[0] - s0[0], sy2 = s2[1] - s0[1];
    const determinant = sx1 * sy2 - sx2 * sy1;
    const ax = ((t1[0] - t0[0]) * sy2 - (t2[0] - t0[0]) * sy1) / determinant;
    const bx = ((t2[0] - t0[0]) * sx1 - (t1[0] - t0[0]) * sx2) / determinant;
    const ay = ((t1[1] - t0[1]) * sy2 - (t2[1] - t0[1]) * sy1) / determinant;
    const by = ((t2[1] - t0[1]) * sx1 - (t1[1] - t0[1]) * sx2) / determinant;
    ctx.save();
    ctx.beginPath(); ctx.moveTo(...t0); ctx.lineTo(...t1); ctx.lineTo(...t2); ctx.closePath(); ctx.clip();
    ctx.setTransform(ax, ay, bx, by, t0[0] - ax * s0[0] - bx * s0[1], t0[1] - ay * s0[0] - by * s0[1]);
    ctx.drawImage(layer, 0, 0); ctx.restore();
  }
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
    const u = column / columns, v = row / rows, nextU = (column + 1) / columns, nextV = (row + 1) / rows;
    const uv = [[u, v], [nextU, v], [nextU, nextV], [u, nextV]];
    const source = uv.map(([x, y]) => [x * layer.width, y * layer.height]);
    const target = uv.map(([x, y]) => point(x, y));
    triangle([source[0], source[1], source[2]], [target[0], target[1], target[2]]);
    triangle([source[0], source[2], source[3]], [target[0], target[2], target[3]]);
  }
}

async function renderLocal(design) {
  const image = await loadImage(state.source);
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  ctx.drawImage(image, 0, 0);
  if (state.isDemo) {
    const scale = (points) => points.map(([x, y]) => [x * w, y * h]);
    projectLayer(ctx, makeLettering(design.text, design), scale([[.249, .224], [.973, .402], [.973, .451], [.249, .333]]));
    projectLayer(ctx, makeLettering(design.left, design, 700, 300), scale([[.03, .338], [.218, .214], [.218, .355], [.03, .423]]));
  } else {
    const y = design.scene === '背景墙' || design.scene === '玻璃贴' ? .45 : design.position;
    const layer = makeLettering(design.text, design, Math.round(w * .8), Math.max(90, Math.round(w * .15)));
    ctx.drawImage(layer, w * .1, h * y - layer.height / 2);
  }
  return canvas.toDataURL('image/jpeg', .94);
}

async function generate() {
  if (state.busy || !$('brief').value.trim()) return;
  const request = $('brief').value.trim();
  let design;
  try { design = parseDesign(request); } catch (error) { toast(error.message); return; }
  stopVoice();
  const run = ++state.run;
  state.busy = true;
  $('brief').disabled = true;
  $('changePhoto').disabled = true;
  $('generateButton').disabled = true;
  $('processing').hidden = false;
  $('progressBar').style.width = '12%';
  $('progressTitle').textContent = '正在准备预览';
  $('progressText').textContent = '整理文字、颜色和材质';
  try {
    await new Promise((resolve) => setTimeout(resolve, 650));
    if (run !== state.run) return;
    $('progressBar').style.width = '58%';
    const useCase = state.isDemo && request === DEMO_REQUEST && state.attachments.length === 0;
    $('progressText').textContent = useCase ? '正在载入预先生成的案例效果图' : '正在合成本地文字排版预览';
    const image = useCase ? 'assets/result.png' : await renderLocal(design);
    await loadImage(image);
    await new Promise((resolve) => setTimeout(resolve, 600));
    if (run !== state.run) return;
    const version = { image, design, request, source: state.source, isDemo: state.isDemo, kind: useCase ? '案例效果' : '排版预览', number: (state.versions.at(-1)?.number || 0) + 1 };
    state.versions.push(version);
    if (state.versions.length > 8) state.versions.shift();
    showVersion(version);
    if (state.attachments.length) toast('参考素材已保留。本地排版预览暂未合成参考图，需接入 AI 后处理。');
    else if (/二维码/.test(request)) toast('当前原型未生成二维码，需上传真实素材并接入合成功能。');
    else toast(useCase ? '案例效果已载入，可查看对比或继续修改' : '本地排版预览已完成');
  } catch (error) {
    if (run === state.run) toast(error.message || '预览未完成，请重试。');
  } finally {
    if (run === state.run) {
      state.busy = false;
      $('processing').hidden = true;
      $('brief').disabled = false;
      $('changePhoto').disabled = false;
      updateBrief();
    }
  }
}

function stopVoice() {
  if (state.recognition) { try { state.recognition.stop(); } catch {} }
  state.listening = false;
  $('voiceButton').classList.remove('recording');
  $('voiceLabel').textContent = '点击说出需求';
}

function startVoice() {
  if (state.busy) return;
  if (state.listening) { stopVoice(); return; }
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    $('voiceStatus').textContent = '此浏览器不支持语音识别，可用手机键盘的麦克风输入';
    $('brief').focus();
    toast('请点击手机键盘上的麦克风说出需求');
    return;
  }
  const recognition = new SpeechRecognition();
  state.recognition = recognition;
  recognition.lang = 'zh-CN';
  recognition.continuous = false;
  recognition.interimResults = true;
  const before = $('brief').value;
  let received = false;
  recognition.onstart = () => {
    state.listening = true;
    $('voiceButton').classList.add('recording');
    $('voiceLabel').textContent = '正在听，点击结束';
    $('voiceStatus').textContent = '请说出需要放上的文字和设计要求';
  };
  recognition.onresult = (event) => {
    const transcript = Array.from(event.results).map((result) => result[0].transcript).join('');
    received = true;
    $('brief').value = `${before}${before ? '，' : ''}${transcript}`.slice(0, 1200);
    updateBrief();
  };
  recognition.onerror = (event) => {
    const messages = { 'not-allowed': '麦克风未授权，请允许麦克风访问，或直接打字', 'no-speech': '没有听到声音，请再试一次', 'network': '语音识别服务连接失败，可用键盘语音输入', 'audio-capture': '未找到可用麦克风，请改用文字输入' };
    $('voiceStatus').textContent = messages[event.error] || '语音识别未完成，请重试或打字';
    stopVoice();
  };
  recognition.onend = () => {
    stopVoice();
    if (received) $('voiceStatus').textContent = '已转成文字，确认后点击生成';
  };
  try { recognition.start(); } catch { stopVoice(); toast('麦克风启动失败，请使用键盘语音输入'); }
}

$('brief').addEventListener('input', updateBrief);
$('generateButton').onclick = generate;
$('cancelGeneration').onclick = cancelGeneration;
$('originalTab').onclick = displayOriginal;
$('resultTab').onclick = () => { if (state.current) showVersion(state.current); };
$('changePhoto').onclick = () => { if (!state.busy) $('photoInput').click(); };
$('voiceButton').onclick = startVoice;
$('demoButton').onclick = () => { reset(true); $('photoStage').scrollIntoView({ behavior: 'smooth', block: 'center' }); toast('已载入门头案例，点击生成效果图即可体验'); };
$('newProject').onclick = () => { reset(); $('photoInput').click(); };
$('workNav').onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });
$('historyNav').onclick = () => {
  if (!state.versions.length) { toast('生成效果图后，可以在这里查看本次方案'); return; }
  $('historyPanel').hidden = false;
  $('historyPanel').scrollIntoView({ behavior: 'smooth', block: 'center' });
};
$('versionButton').onclick = () => $('historyNav').onclick();
$('photoInput').onchange = async (event) => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const source = await readPhoto(file);
    cancelGeneration();
    state.source = source;
    state.isDemo = false;
    state.current = null;
    $('photoTitle').textContent = file.name;
    $('brief').value = '';
    $('resultTab').disabled = true;
    $('resultActions').hidden = true;
    $('generateLabel').textContent = '生成效果图';
    $('previewHint').textContent = '照片已上传，输入要放上的文字';
    displayOriginal();
    updateBrief();
    toast('照片已上传。本原型提供本地排版预览，尚未接入 AI 出图。');
  } catch (error) { toast(error.message); }
};
$('attachButton').onclick = () => $('attachmentInput').click();
$('attachmentInput').onchange = async (event) => {
  const files = Array.from(event.target.files);
  event.target.value = '';
  for (const file of files) {
    if (state.attachments.length >= 3) { toast('最多添加 3 张参考图'); break; }
    try {
      const source = await readPhoto(file);
      const attachment = { source, name: file.name };
      state.attachments.push(attachment);
      const tile = document.createElement('div'); tile.className = 'attachment';
      const image = document.createElement('img'); image.src = source; image.alt = file.name;
      const remove = document.createElement('button'); remove.textContent = '×'; remove.setAttribute('aria-label', `移除${file.name}`);
      remove.onclick = () => { state.attachments = state.attachments.filter((item) => item !== attachment); tile.remove(); };
      tile.append(image, remove); $('attachments').append(tile);
    } catch (error) { toast(error.message); }
  }
  if (state.attachments.length) toast('参考图已添加。当前原型可查看素材，自动合成需接入 AI。');
};
document.querySelectorAll('[data-edit]').forEach((button) => {
  button.onclick = () => {
    if (state.busy) return;
    $('brief').value = button.dataset.edit;
    updateBrief();
    generate();
  };
});
$('zoomPhoto').onclick = () => { $('fullImage').src = $('preview').src; $('imageDialog').showModal(); };
$('closeDialog').onclick = () => $('imageDialog').close();
$('imageDialog').onclick = (event) => { if (event.target === $('imageDialog')) $('imageDialog').close(); };
$('saveButton').onclick = async () => {
  if (!state.current) return;
  try {
    const response = await fetch(state.current.image);
    if (!response.ok) throw new Error('无法读取图片');
    const blob = await response.blob();
    const extension = blob.type.includes('png') ? 'png' : 'jpg';
    const name = `见效-方案${state.current.number}.${extension}`;
    const file = new File([blob], name, { type: blob.type });
    if (navigator.canShare?.({ files: [file] }) && navigator.share) {
      try { await navigator.share({ files: [file], title: '现场广告效果预览' }); return; }
      catch (error) { if (error.name === 'AbortError') return; }
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a'); link.href = url; link.download = name;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    toast('图片已准备下载；手机也可放大后长按保存');
  } catch { toast('保存未完成，请放大图片后长按保存'); }
};
updateBrief();
