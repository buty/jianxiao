(() => {
  const el = id => document.getElementById(id);
  let view = 'users', page = 1, request = 0, detailRequest = 0;
  const names = { queued: '排队中', running: '生成中', succeeded: '已完成', failed: '失败', cancelled: '已取消' };
  const date = value => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '暂无';
  const node = (tag, text, className) => { const item = document.createElement(tag); if (text != null) item.textContent = text; if (className) item.className = className; return item; };
  const button = (text, action) => { const item = node('button', text, 'admin-action'); item.type = 'button'; item.onclick = action; return item; };
  function image(url, caption) {
    const frame = node('button', null, 'admin-thumbnail'); frame.type = 'button';
    const img = node('img'); img.src = url; img.alt = caption; img.loading = 'lazy';
    frame.append(img, node('span', caption));
    frame.onclick = () => { el('adminPreviewImage').src = url; el('adminPreviewTitle').textContent = caption; el('adminPreview').showModal(); };
    return frame;
  }
  function query() {
    const values = new FormData(el('usageFilters')); const params = new URLSearchParams();
    for (const [key, value] of values) if (value) params.set(key, value);
    params.set('page', page); params.set('limit', 20); return params;
  }
  function summary(value) {
    el('usageSummary').replaceChildren();
    for (const [label, amount] of [['提交', value.submitted], ['成功', value.succeeded], ['失败', value.failed], ['排队 / 生成', value.pending], ['额度消耗', value.consumed], ['成功率', value.successRate == null ? '—' : value.successRate + '%'], ['平均生成', value.averageSeconds == null ? '—' : value.averageSeconds + '秒'], ['上传图片', value.uploaded]]) {
      const card = node('div'); card.append(node('strong', amount), node('span', label)); el('usageSummary').append(card);
    }
  }
  function people(users) {
    el('usageRecords').replaceChildren();
    for (const user of users) {
      const card = node('article', null, 'admin-person');
      card.append(node('h3', `${user.name} · ${user.username}`), node('p', `${user.active ? '启用' : '停用'} · 今日额度 ${user.todayUsed}/${user.dailyLimit} · 本月消耗 ${user.monthUsed} 次`), node('p', `所选日期：提交 ${user.submitted} · 成功 ${user.succeeded} · 失败 ${user.failed} · 上传 ${user.uploaded}`), node('small', `最后使用：${date(user.lastUsedAt)}`));
      card.append(button('查看方案', () => { el('usageUser').value = user.id; setView('jobs'); }));
      el('usageRecords').append(card);
    }
    if (!users.length) el('usageRecords').append(node('p', '暂无销售账号。', 'admin-empty'));
  }
  function jobCard(job, detailed = false) {
    const card = node('article', null, 'admin-record');
    card.append(node('h3', `${job.userName} · ${names[job.state] || job.state}`), node('small', `${date(job.createdAt)} · ${job.imageProvider} / ${job.imageModel || '历史模型未记录'}`), node('p', job.request, 'admin-prompt'));
    if (job.error) card.append(node('p', job.error, 'form-error'));
    const photos = node('div', null, 'admin-photos'); photos.append(image(job.source, '本次底图'));
    if (job.image) photos.append(image(job.image, '生成结果'));
    if (detailed) for (const [index, url] of job.references.entries()) photos.append(image(url, `素材${index + 1}`));
    card.append(photos);
    if (!detailed) card.append(button('查看需求、素材与修改过程', () => openDetail(job.id)));
    return card;
  }
  async function openDetail(id) {
    const version = ++detailRequest;
    el('usageDetailBody').replaceChildren(node('p', '正在读取方案…'));
    el('usageDetail').showModal();
    try {
      const data = await api('/api/admin/jobs/' + encodeURIComponent(id)); if (version !== detailRequest || state.user?.role !== 'admin') return;
      el('usageDetailBody').replaceChildren(node('p', '按修改顺序展示，点击图片可放大。'));
      data.chain.forEach((job, index) => { el('usageDetailBody').append(node('h3', `第 ${index + 1} 版`), jobCard(job, true)); });
      if (data.truncated) el('usageDetailBody').append(node('p', '此处展示最近100版修改。'));
    } catch (error) { if (version === detailRequest) el('usageDetailBody').replaceChildren(node('p', error.message, 'form-error')); }
  }
  async function load() {
    const version = ++request; const currentView = view;
    el('usageError').textContent = ''; el('usageRecords').replaceChildren(node('p', '正在加载…'));
    el('usagePrev').disabled = true; el('usageNext').disabled = true;
    try {
      const params = query(); const summaryParams = new URLSearchParams(params); summaryParams.delete('state');
      const [overview, records] = await Promise.all([api('/api/admin/usage?' + summaryParams), currentView === 'users' ? Promise.resolve(null) : api('/api/admin/' + currentView + '?' + params)]);
      if (version !== request || state.user?.role !== 'admin') return;
      summary(overview.summary);
      el('uploadTrackingNote').textContent = `上传轨迹从 ${date(overview.uploadTrackingSince)} 开始记录；旧方案仍可查询。`;
      if (currentView === 'users') { people(overview.users); el('usagePager').hidden = true; return; }
      el('usageRecords').replaceChildren();
      const list = records[currentView];
      for (const item of list) {
        if (currentView === 'jobs') el('usageRecords').append(jobCard(item));
        else { const card = node('article', null, 'admin-record'); card.append(node('h3', `${item.userName} · ${item.kind === 'base' ? '底图上传' : '附加素材'}`), node('small', date(item.createdAt)), image(item.image, item.name || '上传图片')); el('usageRecords').append(card); }
      }
      if (!list.length) el('usageRecords').append(node('p', '所选条件下暂无记录。', 'admin-empty'));
      el('usagePager').hidden = false;
      el('usagePage').textContent = `第 ${page} 页 · 共 ${records.total} 条`;
      el('usagePrev').disabled = page <= 1; el('usageNext').disabled = page * records.limit >= records.total;
    } catch (error) { if (version === request) { el('usageRecords').replaceChildren(); el('usageError').textContent = error.message; } }
  }
  function setView(next) {
    view = next; page = 1;
    document.querySelectorAll('[data-usage-view]').forEach(item => { item.classList.toggle('selected', item.dataset.usageView === view); item.setAttribute('aria-pressed', String(item.dataset.usageView === view)); });
    el('usageState').disabled = view !== 'jobs'; load();
  }
  el('adminUsageButton').onclick = async () => {
    el('accountDialog').close(); el('usageDialog').showModal();
    try {
      const { users } = await api('/api/admin/users');
      const selected = el('usageUser').value; el('usageUser').replaceChildren(new Option('全部销售', ''));
      for (const user of users.filter(item => item.role === 'sales')) el('usageUser').append(new Option(`${user.name}（${user.username}）`, user.id));
      if (users.some(user => user.id === selected)) el('usageUser').value = selected;
      await load();
    } catch (error) { el('usageError').textContent = error.message; }
  };
  el('usageDialog').addEventListener('close', () => { request++; });
  el('usageDetail').addEventListener('close', () => { detailRequest++; });
  el('adminPreview').addEventListener('close', () => el('adminPreviewImage').removeAttribute('src'));
  el('usageFilters').onsubmit = event => { event.preventDefault(); page = 1; load(); };
  document.querySelectorAll('[data-usage-view]').forEach(item => { item.onclick = () => setView(item.dataset.usageView); });
  el('usagePrev').onclick = () => { if (page > 1) { page--; load(); } };
  el('usageNext').onclick = () => { page++; load(); };
  for (const [id, closer] of [['usageDialog', 'closeUsage'], ['usageDetail', 'closeUsageDetail'], ['adminPreview', 'closeAdminPreview']]) {
    el(closer).onclick = () => { el(id).close(); if (id === 'usageDialog') request++; if (id === 'usageDetail') detailRequest++; };
    el(id).addEventListener('click', event => { if (event.target === el(id)) el(closer).click(); });
  }
})();
