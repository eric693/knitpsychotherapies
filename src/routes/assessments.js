const express = require('express');
const { db, audit, today } = require('../db');
const { requireStaff } = require('../auth');
const { SCALE_KEYS, score, publicScales } = require('../scales');
const { scaleFormHtml } = require('../scale-form');

const router = express.Router();

router.get('/scales', requireStaff(), (req, res) => res.json(publicScales()));

router.get('/assessments', requireStaff('assessments'), (req, res) => {
  const { client_id = '', scale = '', alert = '' } = req.query;
  const where = [], args = [];
  if (client_id) { where.push('a.client_id = ?'); args.push(Number(client_id)); }
  if (scale) { where.push('a.scale = ?'); args.push(scale); }
  if (alert) where.push('a.alert = 1');
  res.json(db.prepare(`SELECT a.*, c.name AS client_name, c.code AS client_code
    FROM assessments a JOIN clients c ON c.id = a.client_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY a.date DESC, a.id DESC LIMIT 300`).all(...args));
});

router.get('/assessments/:id', requireStaff('assessments'), (req, res) => {
  const a = db.prepare(`SELECT a.*, c.name AS client_name, c.code AS client_code
    FROM assessments a JOIN clients c ON c.id = a.client_id WHERE a.id = ?`).get(req.params.id);
  if (!a) return res.status(404).json({ error: '找不到此紀錄' });
  a.answers = JSON.parse(a.answers || '[]');
  res.json(a);
});

// 建立填答結果（櫃檯或心理師代填；個案自填走 portal.js）
router.post('/assessments', requireStaff('assessments'), (req, res) => {
  const { client_id, scale, answers, date, note = '', stage = '' } = req.body || {};
  const c = db.prepare('SELECT * FROM clients WHERE id = ?').get(Number(client_id) || 0);
  if (!c) return res.status(400).json({ error: '請選擇個案' });
  if (!SCALE_KEYS.includes(scale)) return res.status(400).json({ error: '未知的量表' });
  let s;
  try { s = score(scale, answers); } catch (e) { return res.status(400).json({ error: e.message }); }
  const info = db.prepare(`INSERT INTO assessments (client_id, scale, date, answers, total, severity, alert, filled_by, note, stage)
    VALUES (?,?,?,?,?,?,?, 'staff', ?, ?)`).run(
    c.id, scale, date || today(), JSON.stringify(answers), s.total, s.severity, s.alert, note,
    ['pre', 'post'].includes(stage) ? stage : '');
  // 命中危險題即拉高風險等級，交由危機模組追蹤
  if (s.alert) db.prepare("UPDATE clients SET risk_level = 'high' WHERE id = ?").run(c.id);
  audit('staff', req.user.id, req.user.name, '登錄量表結果', c.code, { scale, total: s.total });
  res.json({ id: info.lastInsertRowid, ...s });
});

// 修改：日期填錯、要補一句說明時直接改，不必刪掉重登。
// 作答內容不開放修改——改答案等於竄改施測結果，分數與嚴重度也會對不上；
// 真的填錯就刪掉重登一份，稽核上看得出「刪除」與「重新登錄」兩個動作。
router.put('/assessments/:id', requireStaff('assessments'), (req, res) => {
  const a = db.prepare('SELECT * FROM assessments WHERE id = ?').get(req.params.id);
  if (!a) return res.status(404).json({ error: '找不到此紀錄' });
  const b = req.body || {};
  if (b.answers !== undefined) {
    return res.status(400).json({ error: '作答內容不可修改，請刪除後重新登錄' });
  }
  // 前測／後測是事後才知道要拿去核銷的，允許補標（不影響作答與分數）
  const stage = b.stage === undefined ? a.stage : (['pre', 'post', ''].includes(b.stage) ? b.stage : a.stage);
  db.prepare('UPDATE assessments SET date = ?, note = ?, stage = ? WHERE id = ?')
    .run(b.date || a.date, b.note === undefined ? a.note : String(b.note), stage, a.id);
  audit('staff', req.user.id, req.user.name, '修改量表紀錄', String(a.client_id), { id: a.id, scale: a.scale });
  res.json({ ok: true });
});

router.delete('/assessments/:id', requireStaff('assessments'), (req, res) => {
  const a = db.prepare('SELECT * FROM assessments WHERE id = ?').get(req.params.id);
  if (!a) return res.status(404).json({ error: '找不到此紀錄' });
  db.prepare('DELETE FROM assessments WHERE id = ?').run(a.id);
  audit('staff', req.user.id, req.user.name, '刪除量表結果', String(a.client_id), { scale: a.scale });
  res.json({ ok: true });
});

// 同一量表的分數趨勢（處遇成效佐證）
// 核銷用的「附表1」：BSRS-5 與 WHO-5 印在同一張，勾前測／後測。
// 兩份量表各自獨立填寫，這裡依 stage 把同一組的兩份湊起來；沒有的那一份就印空白格。
// 回 HTML 而不是 PDF 檔：瀏覽器列印時選「另存為 PDF」即可，與同意書、報酬單同一套做法。
router.get('/clients/:id/scale-form/print', requireStaff('assessments'), (req, res) => {
  const c = db.prepare('SELECT id, code, name FROM clients WHERE id = ?').get(req.params.id);
  if (!c) return res.status(404).send('找不到此個案');
  const stage = ['pre', 'post'].includes(String(req.query.stage)) ? String(req.query.stage) : '';
  const pick = scale => {
    const row = stage
      ? db.prepare(`SELECT * FROM assessments WHERE client_id = ? AND scale = ? AND stage = ?
          ORDER BY date DESC, id DESC LIMIT 1`).get(c.id, scale, stage)
      // 沒指定前後測時就印最近一次，櫃檯臨時要列印不必先去標記
      : db.prepare(`SELECT * FROM assessments WHERE client_id = ? AND scale = ?
          ORDER BY date DESC, id DESC LIMIT 1`).get(c.id, scale);
    if (!row) return null;
    return { ...row, answers: JSON.parse(row.answers || '[]') };
  };
  const forWord = req.query.format === 'doc';
  const html = scaleFormHtml({ client: c, bsrs: pick('BSRS5'), who: pick('WHO5'), stage, forWord });
  audit('staff', req.user.id, req.user.name, '列印量表附表1', c.code, { stage });
  if (forWord) {
    res.setHeader('Content-Type', 'application/msword; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="scale_form_${c.code || c.id}.doc"`);
  } else {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
  }
  res.send(html);
});

router.get('/clients/:id/assessment-trend', requireStaff('assessments'), (req, res) => {
  const rows = db.prepare('SELECT id, scale, date, total, severity, alert, filled_by FROM assessments WHERE client_id = ? ORDER BY date').all(req.params.id);
  const out = {};
  for (const r of rows) (out[r.scale] = out[r.scale] || []).push(r);
  res.json(out);
});

// ---- 指派量表給個案填寫 ----

router.get('/assessment-tasks', requireStaff('assessments'), (req, res) => {
  const { client_id = '', pending = '' } = req.query;
  const where = [], args = [];
  if (client_id) { where.push('t.client_id = ?'); args.push(Number(client_id)); }
  if (pending) where.push('t.done_id IS NULL');
  res.json(db.prepare(`SELECT t.*, c.name AS client_name, c.code AS client_code, u.name AS assigner_name
    FROM assessment_tasks t JOIN clients c ON c.id = t.client_id
    LEFT JOIN users u ON u.id = t.assigned_by
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY t.done_id IS NOT NULL, t.due_date, t.id DESC`).all(...args));
});

router.post('/assessment-tasks', requireStaff('assessments'), (req, res) => {
  const { client_id, scale, due_date = '', stage = '' } = req.body || {};
  const c = db.prepare('SELECT * FROM clients WHERE id = ?').get(Number(client_id) || 0);
  if (!c) return res.status(400).json({ error: '請選擇個案' });
  if (!SCALE_KEYS.includes(scale)) return res.status(400).json({ error: '未知的量表' });
  if (db.prepare('SELECT 1 FROM assessment_tasks WHERE client_id = ? AND scale = ? AND done_id IS NULL').get(c.id, scale)) {
    return res.status(400).json({ error: '此個案已有相同量表的待填任務' });
  }
  const info = db.prepare('INSERT INTO assessment_tasks (client_id, scale, assigned_by, due_date, stage) VALUES (?,?,?,?,?)')
    .run(c.id, scale, req.user.id, due_date, ['pre', 'post'].includes(stage) ? stage : '');
  audit('staff', req.user.id, req.user.name, '指派量表', c.code, { scale });
  res.json({ id: info.lastInsertRowid });
});

router.delete('/assessment-tasks/:id', requireStaff('assessments'), (req, res) => {
  db.prepare('DELETE FROM assessment_tasks WHERE id = ? AND done_id IS NULL').run(req.params.id);
  res.json({ ok: true });
});

module.exports = router;
