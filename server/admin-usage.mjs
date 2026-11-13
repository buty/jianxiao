// Read-only administrative reporting. All entry points require the admin router.
export function createAdminUsage({ db, json, publicJob, HTTPError, dayKey }) {
  function filters(req, job = false) {
    const p = new URL(req.url, 'http://localhost').searchParams;
    const from = p.get('from') || ''; const to = p.get('to') || '';
    for (const value of [from, to]) {
      if (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) throw new HTTPError(400, '请选择有效日期。');
    }
    if (from && to && from > to) throw new HTTPError(400, '开始日期不能晚于结束日期。');
    const state = p.get('state') || '';
    if (state && !['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(state)) throw new HTTPError(400, '任务状态无效。');
    const userId = p.get('userId') || '';
    if (userId.length > 100) throw new HTTPError(400, '账号参数无效。');
    const page = Number(p.get('page') || 1); const limit = Number(p.get('limit') || 20);
    if (!Number.isInteger(page) || page < 1 || page > 100000 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new HTTPError(400, '分页参数无效。');
    const clauses = ["u.role='sales'"]; const values = [];
    if (userId) { clauses.push('r.user_id=?'); values.push(userId); }
    if (from) { clauses.push('r.created_at>=?'); values.push(Date.parse(from + 'T00:00:00+08:00')); }
    if (to) { clauses.push('r.created_at<?'); values.push(Date.parse(to + 'T00:00:00+08:00') + 86400000); }
    if (job && state) { clauses.push('r.state=?'); values.push(state); }
    return { where: clauses.join(' AND '), values, page, limit, from, to, userId };
  }
  function reportJob(row) {
    const job = publicJob(row);
    return { ...job, userId: row.user_id, userName: row.user_name, username: row.username,
      source: job.source.replace('/api/media/', '/api/admin/media/'),
      image: job.image?.replace('/api/media/', '/api/admin/media/') || null,
      references: job.references.map(url => url.replace('/api/media/', '/api/admin/media/')) };
  }
  function ownedRecord(id) {
    const row = db.prepare("SELECT r.*,u.name AS user_name,u.username FROM jobs r JOIN users u ON u.id=r.user_id WHERE r.id=? AND u.role='sales'").get(id);
    if (!row) throw new HTTPError(404, '未找到销售方案。');
    return row;
  }
  const emptyStats = () => ({ submitted: 0, succeeded: 0, failed: 0, cancelled: 0, pending: 0, consumed: 0, durationMs: 0, timedSuccesses: 0, uploaded: 0 });
  function finalize(stats) {
    return { ...stats, successRate: stats.succeeded + stats.failed ? Math.round(stats.succeeded / (stats.succeeded + stats.failed) * 100) : null,
      averageSeconds: stats.timedSuccesses ? Math.round(stats.durationMs / stats.timedSuccesses / 1000) : null };
  }
  return function handle(req, res, path) {
    if (req.method !== 'GET') return false;
    if (path === '/api/admin/usage') {
      const f = filters(req);
      const jobs = db.prepare(`SELECT r.* FROM jobs r JOIN users u ON u.id=r.user_id WHERE ${f.where}`).all(...f.values);
      const uploads = db.prepare(`SELECT r.user_id,COUNT(*) AS count FROM upload_events r JOIN users u ON u.id=r.user_id WHERE ${f.where} GROUP BY r.user_id`).all(...f.values);
      const users = db.prepare("SELECT id,username,name,active,daily_limit FROM users WHERE role='sales' ORDER BY username").all();
      const today = dayKey(); const month = today.slice(0, 7);
      const allActivity = db.prepare(`SELECT user_id,MAX(created_at) AS last_used FROM (SELECT user_id,created_at FROM jobs UNION ALL SELECT user_id,created_at FROM upload_events) GROUP BY user_id`).all();
      const lifetime = db.prepare(`SELECT user_id,
        SUM(CASE WHEN quota_day=? AND (state IN ('queued','running') OR started_at IS NOT NULL) THEN 1 ELSE 0 END) AS today_used,
        SUM(CASE WHEN substr(quota_day,1,7)=? AND (state IN ('queued','running') OR started_at IS NOT NULL) THEN 1 ELSE 0 END) AS month_used
        FROM jobs GROUP BY user_id`).all(today, month);
      const stats = new Map(users.map(user => [user.id, emptyStats()]));
      for (const job of jobs) {
        const value = stats.get(job.user_id); value.submitted++;
        if (job.state === 'succeeded') value.succeeded++;
        if (job.state === 'failed') value.failed++;
        if (job.state === 'cancelled') value.cancelled++;
        if (['queued', 'running'].includes(job.state)) value.pending++;
        if (job.started_at !== null || ['queued', 'running'].includes(job.state)) value.consumed++;
        if (job.state === 'succeeded' && job.started_at !== null && job.finished_at !== null) { value.durationMs += Math.max(0, job.finished_at - job.started_at); value.timedSuccesses++; }
      }
      for (const item of uploads) stats.get(item.user_id).uploaded = item.count;
      const selected = users.filter(user => !f.userId || f.userId === user.id);
      const summary = emptyStats(); for (const user of selected) for (const key of Object.keys(summary)) summary[key] += stats.get(user.id)[key];
      json(res, 200, { summary: finalize(summary), users: selected.map(user => {
        const usage = lifetime.find(item => item.user_id === user.id);
        return { id: user.id, name: user.name, username: user.username, active: !!user.active, dailyLimit: user.daily_limit,
          todayUsed: usage?.today_used || 0, monthUsed: usage?.month_used || 0, lastUsedAt: allActivity.find(item => item.user_id === user.id)?.last_used || null,
          ...finalize(stats.get(user.id)) };
      }), uploadTrackingSince: db.prepare("SELECT value FROM reporting_meta WHERE name='upload_tracking_since'").get().value });
      return true;
    }
    if (path === '/api/admin/jobs' || path === '/api/admin/uploads') {
      const isJob = path.endsWith('/jobs'); const f = filters(req, isJob);
      const table = isJob ? 'jobs' : 'upload_events';
      const join = `FROM ${table} r JOIN users u ON u.id=r.user_id WHERE ${f.where}`;
      const total = db.prepare(`SELECT COUNT(*) AS count ${join}`).get(...f.values).count;
      const rows = db.prepare(`SELECT r.*,u.name AS user_name,u.username ${join} ORDER BY r.created_at DESC,r.id DESC LIMIT ? OFFSET ?`).all(...f.values, f.limit, (f.page - 1) * f.limit);
      json(res, 200, { total, page: f.page, limit: f.limit, [isJob ? 'jobs' : 'uploads']: rows.map(row => isJob ? reportJob(row) : ({ id: row.id, userId: row.user_id, userName: row.user_name, username: row.username, kind: row.kind, name: row.name, createdAt: row.created_at, image: `/api/admin/media/${row.asset_id}` })) });
      return true;
    }
    const detail = path.match(/^\/api\/admin\/jobs\/([\w-]+)$/);
    if (detail) {
      const job = ownedRecord(detail[1]); const chain = []; const seen = new Set(); let row = job;
      while (row && chain.length < 100 && !seen.has(row.id)) {
        seen.add(row.id); chain.unshift(reportJob(row));
        row = row.parent_id ? db.prepare('SELECT r.*,u.name AS user_name,u.username FROM jobs r JOIN users u ON u.id=r.user_id WHERE r.id=? AND r.user_id=?').get(row.parent_id, job.user_id) : null;
      }
      json(res, 200, { job: reportJob(job), chain, truncated: !!row }); return true;
    }
    const media = path.match(/^\/api\/admin\/media\/([\w-]+)$/);
    if (media) {
      const record = db.prepare("SELECT a.mime,a.bytes FROM assets a JOIN users u ON u.id=a.user_id WHERE a.id=? AND u.role='sales'").get(media[1]);
      if (!record) throw new HTTPError(404, '图片不存在。');
      res.writeHead(200, { 'Content-Type': record.mime, 'Cache-Control': 'no-store', 'Content-Length': record.bytes.length }); res.end(Buffer.from(record.bytes)); return true;
    }
    return false;
  };
}
