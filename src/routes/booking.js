// 線上預約表單（公開，免登入）與後台的申請處理。
//
// 設計重點：
//  1. 個案看不到諮商室配置——表單只讓人選方案、主題、心理師與時段，
//     空間由系統在成立預約時自動指派（只有 2-3 間，見 plans.pickRoom）。
//  2. 表單送出的是「預約申請」，不直接寫進排程；櫃檯確認後才成立預約，
//     避免有人在線上把補助方案的名額佔走。方案可個別設定免審（require_review=0）。
//  3. 補助方案的資格（年齡、每年次數）與心理師人次上限在表單端就先擋，
//     個案不會白填一輪才被退。

const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { db, audit, today, addDays, getSetting, nowStamp, ageYears, nextClientCode } = require('../db');
const { requireStaff, rateLimit } = require('../auth');
const plans = require('../plans');
const line = require('../line');
const schedule = require('./schedule');
const { logApptEvent } = require('../appt-events');

const router = express.Router();

// 公開端點的節流：同一 IP 每 10 分鐘最多 20 次查詢、5 次送單
const publicRead = rateLimit({ windowMs: 10 * 60 * 1000, max: 60, prefix: 'bookread:' });
// 送單上限可在系統設定調整（0 = 不限）。同一間公司或同一個電信 NAT 後面的人
// 會共用一個 IP，寫死太低會讓他們互相卡到，設定太高又擋不住灌單。
const publicWrite = rateLimit({ windowMs: 10 * 60 * 1000, prefix: 'bookwrite:',
  max: () => Number(getSetting('booking_rate_limit', '5')) });

function planPublic(p) {
  const topics = db.prepare('SELECT id, name, fee, fee_options FROM plan_topics WHERE plan_id = ? AND active = 1 ORDER BY sort, id')
    .all(p.id);
  // 方案開了「限定心理師」才篩名單（兒青方案只讓兒童心理師接那種）；沒開就全所都列。
  // 判斷與個案專區的 planAllowsCounselor 相同，兩邊不能各判一套。
  const rates = p.restrict_counselors
    ? db.prepare(`SELECT pc.counselor_id, pc.bookable FROM plan_counselors pc
        WHERE pc.plan_id = ? AND pc.active = 1 AND (pc.topic_id IS NULL OR pc.topic_id = 0)`).all(p.id)
    : [];
  const all = db.prepare(`SELECT id, name, title, license_type, specialty, online_only, intro FROM users
    WHERE active = 1 AND portal_bookable = 1 AND role IN ('counselor','supervisor','admin')
    ORDER BY id`).all();
  const counselors = rates.length
    ? all.filter(u => rates.some(r => r.counselor_id === u.id && r.bookable))
    : all;
  return {
    id: p.id, name: p.name, kind: p.kind, appt_type: p.appt_type,
    fee_mode: p.fee_mode,
    // 固定收費的方案送「個案要付的錢」而不是方案總額：補助方案的總額減掉自付額
    // 就是補助金額，等於換個欄位照樣揭露。可選金額的方案本來就是在選民眾自己付多少，
    // 那組數字就是對外價格，照送。
    fee: p.fee_mode === 'choice' ? p.fee : Math.max(0, p.fee - p.subsidy_amount),
    fee_options: plans.parseOptions(p.fee_options),
    session_minutes: plans.sessionMinutes(p),
    age_min: p.age_min, age_max: p.age_max, quota_per_year: p.quota_per_year,
    default_mode: p.default_mode || 'onsite',
    // 只送「有沒有補助」這個旗標，不送補助金額 —— 畫面不顯示它，
    // 但留在公開 API 的回應裡，個案打開開發者工具一樣看得到。
    has_subsidy: p.subsidy_amount > 0,
    // client_pay 才是民眾要付的錢；補助方案就是那筆場地費
    client_pay: Math.max(0, p.fee - p.subsidy_amount),
    self_pay: Math.max(0, p.fee - p.subsidy_amount),
    venue_fee: p.venue_fee || 0,
    intro: p.intro, topics, counselors
  };
}

// ---- 公開：表單設定 ----
router.get('/public/booking-config', publicRead, (req, res) => {
  const enabled = getSetting('booking_form_enabled', '1') === '1';
  const rows = db.prepare('SELECT * FROM service_plans WHERE active = 1 AND portal_visible = 1 ORDER BY sort, id').all();
  res.json({
    enabled,
    center_name: getSetting('center_name'),
    center_phone: getSetting('center_phone'),
    center_address: getSetting('center_address'),
    notice: getSetting('booking_notice'),
    privacy: getSetting('booking_privacy'),
    crisis_note: getSetting('ui_crisis_note'),
    line_add_friend_url: getSetting('line_add_friend_url'),
    line_official_id: getSetting('line_official_id'),
    line_official_name: getSetting('line_official_name'),
    portal_url: require('../line').portalUrl(),
    lead_days: Number(getSetting('booking_lead_days', '1')),
    max_days: Number(getSetting('booking_max_days', '45')),
    require_birth: getSetting('booking_require_birth', '1') === '1',
    plans: rows.map(planPublic)
  });
});

// ---- 公開：可預約時段 ----
// 只回傳「時段」，不含諮商室；心理師該方案本週人次滿了就整週不出時段，
// 並回報下週的剩餘人次，讓個案自己改約下週。
router.get('/public/booking-slots', publicRead, (req, res) => {
  const counselorId = Number(req.query.counselor_id) || 0;
  const planId = Number(req.query.plan_id) || 0;
  if (!counselorId) return res.status(400).json({ error: '請選擇心理師' });
  const plan = planId ? plans.getPlan(planId) : null;
  const minutes = plans.sessionMinutes(plan);
  const max = Number(getSetting('booking_max_days', '45'));
  // 最早可約日已含「前一天幾點截止」的規則
  const minDate = plans.earliestBookableDate();
  const from = req.query.from && req.query.from > minDate ? req.query.from : minDate;
  const days = Math.min(Number(req.query.days) || 21, max);

  const out = [];
  const weekNotes = new Map();
  for (let i = 0; i < days; i++) {
    const date = addDays(from, i);
    if (date > addDays(today(), max)) break;
    let slots = schedule.freeSlots(counselorId, date, minutes)
      .filter(sl => !plans.bookingCutoffReason(date, sl.start_time));
    let full = null;
    if (plan && slots.length) {
      const load = plans.counselorLoad(counselorId, plan.id, date);
      if (load.week_full) {
        full = { reason: `本週此方案已排滿 ${load.week_used}/${load.week_limit} 人次`, next_week: plans.nextWeekHint(counselorId, plan.id, date) };
        weekNotes.set(load.week_start, full);
        slots = [];
      } else if (load.month_full) {
        full = { reason: `本月此方案已排滿 ${load.month_used}/${load.month_limit} 人次` };
        slots = [];
      }
    }
    out.push({ date, slots, full });
  }
  // 一併回報可預約區間，表單與測試都看得出「今天到底能不能約明天」
  res.json({ min_date: minDate, max_date: addDays(today(), max), days: out, notes: [...weekNotes.values()] });
});

// ---- 公開：送出預約申請 ----
router.post('/public/bookings', publicWrite, async (req, res) => {
  if (getSetting('booking_form_enabled', '1') !== '1') {
    return res.status(400).json({ error: '線上預約目前暫停開放，請直接來電預約' });
  }
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const phone = String(b.phone || '').replace(/\s|-/g, '');
  if (!name) return res.status(400).json({ error: '請填寫姓名' });
  if (!/^09\d{8}$/.test(phone)) return res.status(400).json({ error: '請填寫正確的手機號碼（09 開頭共 10 碼）' });
  if (!b.consent) return res.status(400).json({ error: '請先閱讀並同意個人資料蒐集告知事項' });

  const plan = plans.getPlan(b.plan_id);
  if (!plan || !plan.active || !plan.portal_visible) return res.status(400).json({ error: '請選擇方案' });
  const topic = b.topic_id ? plans.getTopic(b.topic_id) : null;
  // 「由諮商所安排合適之心理師」＝不指定心理師，此時只收可配合時段，由櫃檯排
  const counselorId = Number(b.counselor_id) || 0;
  const counselor = counselorId
    ? db.prepare("SELECT * FROM users WHERE id = ? AND active = 1").get(counselorId) : null;
  if (counselorId && !counselor) return res.status(400).json({ error: '請重新選擇心理師' });
  // 只接受線上通訊諮商的心理師，一律以視訊成立
  const mode = counselor && counselor.online_only ? 'online' : (b.mode === 'online' ? 'online' : (plan.default_mode || 'onsite'));
  const date = String(b.date || '').trim();
  const startTime = String(b.start_time || '').trim();

  const birth = String(b.birth_date || '').trim();
  if (getSetting('booking_require_birth', '1') === '1' && !birth) {
    return res.status(400).json({ error: '請填寫出生日期（方案資格核對用）' });
  }
  // 年齡資格在表單就先擋，免得個案白等一輪才被退件
  if (birth) {
    const age = ageYears(birth, date || today());
    if (plan.age_min && age < plan.age_min) return res.status(400).json({ error: `「${plan.name}」限 ${plan.age_min} 歲以上` });
    if (plan.age_max && age > plan.age_max) return res.status(400).json({ error: `「${plan.name}」限 ${plan.age_max} 歲以下` });
  }

  // 已建檔的舊個案：**姓名與手機都相符**才算同一個人。
  // 只比手機的話，媽媽用自己的手機幫孩子預約、再用同一支手機替自己預約時，
  // 會被認成孩子那一筆 —— 申請上是媽媽的名字、編號卻是孩子的，媽媽本人則從沒被建檔。
  // 同手機但不同姓名一律視為新的人，由櫃檯在建檔時決定要不要設成家人。
  const samePhone = db.prepare('SELECT * FROM clients WHERE phone = ? AND active = 1 ORDER BY id DESC').all(phone);
  const normName = v => String(v || '').replace(/\s/g, '');
  const client = samePhone.find(c => normName(c.name) === normName(name)) || null;
  if (date) {
    const minDate = plans.earliestBookableDate();
    const max = Number(getSetting('booking_max_days', '45'));
    const cutoffReason = plans.bookingCutoffReason(date, startTime);
    if (cutoffReason) return res.status(400).json({ error: `${cutoffReason}，請改約其他時間或直接來電。` });
    if (date > addDays(today(), max)) return res.status(400).json({ error: `最遠只能預約 ${max} 天內的時段` });
    const check = plans.checkBooking({ plan_id: plan.id, client, counselor_id: counselorId, date, birth_date: birth });
    if (check.errors.length && getSetting('plan_quota_enforce', '1') === '1') {
      const hint = check.next_week
        ? `　可改約下週（${check.next_week.week_start} 起，尚餘 ${check.next_week.remaining ?? '不限'} 人次）`
        : '';
      return res.status(400).json({ error: check.errors[0] + hint });
    }
  }
  if (counselorId && date && startTime) {
    const minutes = plans.sessionMinutes(plan);
    const taken = !schedule.freeSlots(counselorId, date, minutes).some(s => s.start_time === startTime);
    if (taken) return res.status(400).json({ error: '此時段剛剛已被預約，請另選時段' });
  }

  // 線上預約：個案自己點名心理師的算指定案，否則是所方派案 —— 抽成可能不同，取價時就要分開
  const quote = plans.resolveFee({ plan_id: plan.id, topic_id: topic ? topic.id : null,
    counselor_id: counselorId, fee_choice: b.fee_choice,
    assign_type: counselorId ? 'designated' : 'assigned' });

  // 從 LINE 官方帳號的專屬連結進來的：以 token 換回 userId，不讓 userId 走網址列
  let lineUserId = String(b.line_user_id || '').trim();
  if (b.booking_token) {
    const link = db.prepare('SELECT * FROM booking_links WHERE token = ?').get(String(b.booking_token));
    if (link && (!link.expires_at || link.expires_at >= today())) {
      lineUserId = link.line_user_id;
      db.prepare('UPDATE booking_links SET used_at = ? WHERE id = ?').run(nowStamp(), link.id);
    }
  }
  // 從圖文選單那種固定網址進來的沒有 token（選單對每個人都是同一條網址）。
  // 這時若填的手機對得上已經綁定過的個案，就用他綁定的 userId ——
  // 否則舊個案從選單預約，結果與提醒都推不回去，他只會覺得「系統壞了」。
  if (!lineUserId && client && client.line_user_id) lineUserId = client.line_user_id;
  // 反過來：從 LINE 進來預約、手機也對得上已建檔的個案，但那筆個案還沒綁定 ——
  // 這就是綁定的最好時機，當場補上，之後的提醒才推得回去。
  if (lineUserId && client && !client.line_user_id) {
    db.prepare('UPDATE clients SET line_user_id = ? WHERE id = ?').run(lineUserId, client.id);
    audit('client', client.id, client.name, '線上預約時完成 LINE 綁定', client.code);
  }

  const info = db.prepare(`INSERT INTO booking_requests
    (name, phone, email, gender, birth_date, is_new, client_id, plan_id, topic_id, counselor_id,
     date, start_time, alt_note, mode, fee_choice, partner_name, main_issue, expectation,
     source, line_user_id, consent)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`).run(
    name, phone, String(b.email || '').trim(), String(b.gender || ''), birth,
    client ? 0 : 1, client ? client.id : null, plan.id, topic ? topic.id : null, counselorId || null,
    date, startTime, String(b.alt_note || ''), mode,
    quote.fee, String(b.partner_name || ''), String(b.main_issue || ''), String(b.expectation || ''),
    lineUserId ? 'line' : 'web', lineUserId);
  // 地址、身分證字號與緊急聯絡人：比照原本的紙本／Google 表單，建檔時直接帶入個案資料
  db.prepare(`UPDATE booking_requests SET topic_other = ?, address = ?, id_no = ?,
      emergency_name = ?, emergency_phone = ?, emergency_relationship = ? WHERE id = ?`).run(
    String(b.topic_other || '').slice(0, 100), String(b.address || '').slice(0, 200),
    String(b.id_no || '').trim().toUpperCase().slice(0, 20),
    String(b.emergency_name || '').slice(0, 50), String(b.emergency_phone || '').slice(0, 30),
    String(b.emergency_relationship || '').slice(0, 30), info.lastInsertRowid);

  const id = info.lastInsertRowid;
  audit('client', client ? client.id : null, name, '線上預約申請', String(id), { plan: plan.name, date, startTime });
  // 只記已建檔的舊個案（複診）：初次來的人還沒有個案檔，會出現在「線上預約申請」待處理
  if (client) {
    logApptEvent({ client_id: client.id, counselor_id: counselorId || client.counselor_id || null,
      booking_request_id: id, kind: 'request', date, start_time: startTime, actor_type: 'client',
      actor_name: name, via: lineUserId ? 'LINE' : '線上預約表單', note: plan.name });
  }

  const payload = {
    name, plan_name: plan.name, topic_name: topic ? topic.name : '',
    counselor_name: counselor ? counselor.name : '', date, start_time: startTime,
    alt_note: b.alt_note || '', fee: quote.fee, main_issue: b.main_issue || ''
  };
  // 個案若從 LINE 進來就回推一張「已收到申請」卡片
  if (lineUserId) {
    await line.pushFlex({ to: lineUserId, flex: line.bookingReceivedFlex(payload),
      kind: 'booking', client_id: client ? client.id : null });
  }
  // 心理師端提醒：有人指名預約你。
  // 由櫃檯統一派案的所方可在「LINE 通知設定」關掉這一封 —— 申請都還沒確認，
  // 先通知等於讓心理師以為接了這個案，櫃檯要改派就難了。關掉後改在確認成立時通知。
  if (counselor && counselor.line_user_id && line.counselorBookingNotify()) {
    await line.pushFlex({
      to: counselor.line_user_id,
      flex: line.counselorBookingFlex({ counselor_name: counselor.name, b: payload }),
      kind: 'booking_staff'
    });
  }

  // 預約當下是對方最願意加好友的時候，等櫃檯建檔後再發碼往往已經找不到人。
  // 已經從 LINE 進來（帶得出 userId）的就不必再綁；其餘發一組碼，
  // 加好友後把碼傳進官方帳號即完成綁定 —— 碼掛在這筆申請上，建檔時再帶進個案資料。
  const bindInfo = (() => {
    if (lineUserId || !line.lineEnabled()) return null;
    const code = String(crypto.randomInt(100000, 999999));
    db.prepare('INSERT INTO line_bindings (code, booking_request_id, expires_at) VALUES (?,?,?)')
      .run(code, id, addDays(today(), 7));
    const oaId = getSetting('line_official_id', '');
    return {
      code,
      expires_at: addDays(today(), 7),
      // 帶碼的聊天室連結：對方按下去訊息已經填好，直接送出就綁定完成，不必手動輸入
      message_url: oaId ? `https://line.me/R/oaMessage/${encodeURIComponent(oaId)}/?${encodeURIComponent(code)}` : ''
    };
  })();

  res.json({
    ok: true, id,
    line_bound: !!lineUserId,
    line_bind: bindInfo,
    require_review: !!plan.require_review,
    message: plan.require_review
      ? '已收到您的預約申請，我們確認後會盡快與您聯繫。'
      : '已收到您的預約申請。',
    fee: quote.fee, self_pay: quote.self_pay,
    line_add_friend_url: getSetting('line_add_friend_url'),
    portal_url: require('../line').portalUrl(),
    center_phone: getSetting('center_phone')
  });
});

// ---- 後台：處理申請 ----

const BOOKING_SQL = `SELECT b.*, p.name AS plan_name, p.quota_per_year, t.name AS topic_name,
    u.name AS counselor_name, c.code AS client_code, c.name AS client_db_name
  FROM booking_requests b
  LEFT JOIN service_plans p ON p.id = b.plan_id
  LEFT JOIN plan_topics t ON t.id = b.topic_id
  LEFT JOIN users u ON u.id = b.counselor_id
  LEFT JOIN clients c ON c.id = b.client_id`;

// 申請可能累積上千筆（舊表單一次匯入），因此支援關鍵字、方案、心理師、
// 狀態與送出日期區間的篩選，全部在資料庫端過濾，不把整批資料丟給前端。
router.get('/bookings', requireStaff('bookings'), (req, res) => {
  const { status = '', q = '', plan_id = '', counselor_id = '', from = '', to = '', limit = '' } = req.query;
  const where = [], args = [];
  if (status) { where.push('b.status = ?'); args.push(status); }
  if (q) {
    where.push('(b.name LIKE ? OR b.phone LIKE ? OR b.email LIKE ? OR b.main_issue LIKE ? OR b.alt_note LIKE ?)');
    const like = `%${q}%`;
    args.push(like, like, like, like, like);
  }
  if (plan_id === 'none') where.push('b.plan_id IS NULL');
  else if (plan_id) { where.push('b.plan_id = ?'); args.push(Number(plan_id)); }
  if (counselor_id === 'none') where.push('b.counselor_id IS NULL');
  else if (counselor_id) { where.push('b.counselor_id = ?'); args.push(Number(counselor_id)); }
  if (from) { where.push('date(b.created_at) >= ?'); args.push(from); }
  if (to) { where.push('date(b.created_at) <= ?'); args.push(to); }
  const cap = Math.min(2000, Math.max(50, Number(limit) || 300));
  const rows = db.prepare(`${BOOKING_SQL} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY b.status = 'new' DESC, b.created_at DESC LIMIT ${cap}`).all(...args);
  const total = db.prepare(`SELECT COUNT(*) n FROM booking_requests b
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`).get(...args).n;
  res.set('X-Total-Count', String(total));
  res.json(rows.map(r => ({
    ...r,
    age: ageYears(r.birth_date, r.date || today()),
    // 舊個案：直接把該方案今年用了幾次一起帶出來，櫃檯不必再點進個案頁查
    usage: r.client_id && r.plan_id && r.quota_per_year
      ? plans.clientUsage(r.client_id, r.plan_id, (r.date || today()).slice(0, 4)) : null
  })));
});

// 已建檔的申請移出待處理，但不刪 —— Google 表單的完整原始回答只存在申請上，
// 建檔只帶得走主要欄位，刪了就再也查不到當初「方便時段」「得知來源」這些怎麼填。
// 舊表單匯入的個案多半是在系統外排約的，申請永遠不會走到「成立預約」，
// 不另給一個狀態的話，待處理清單會一直堆著一大半早就處理完的人。
//
// 申請沒對應到個案時，只在「同手機且同姓名」時才自動對應：
// 家人共用一支手機很常見，只比手機會把媽媽的申請掛到孩子的檔上。
function markFiled(r, user) {
  if (r.status === 'confirmed') return { ok: false, why: '已成立預約，不需移出' };
  if (r.status === 'filed') return { ok: false, why: '已是「已建檔」' };
  let client = r.client_id
    ? db.prepare('SELECT * FROM clients WHERE id = ? AND active = 1').get(r.client_id) : null;
  if (!client && !r.client_id && r.phone) {
    client = db.prepare('SELECT * FROM clients WHERE phone = ? AND name = ? AND active = 1').get(r.phone, r.name) || null;
  }
  if (!client) return { ok: false, why: r.client_id ? '對應的個案已停用' : '找不到已建檔的個案（同手機且同姓名），請先建檔' };
  // 申請在匯入時只用手機比對就先掛上了個案；家人共用手機時會掛到別人的檔上（例如孩子的申請掛到媽媽）。
  // 姓名對不起來就不自動移出，請人工確認，免得把孩子的申請當成媽媽已建檔。
  if (client.name !== r.name) {
    return { ok: false, why: `對應的個案是「${client.name}」，與申請姓名不同（可能是家人共用手機），請人工確認` };
  }
  db.prepare(`UPDATE booking_requests SET status = 'filed', client_id = ?, handled_by = ?, handled_at = ?,
      reply_note = CASE WHEN reply_note = '' THEN ? ELSE reply_note END WHERE id = ?`)
    .run(client.id, user ? user.id : null, nowStamp(), `已建檔（${client.code}）`, r.id);
  // 申請上認得出 LINE、個案卻還沒綁的，順手帶過去（與建檔時的規則一致）
  if (r.line_user_id && !client.line_user_id) {
    db.prepare('UPDATE clients SET line_user_id = ? WHERE id = ?').run(r.line_user_id, client.id);
  }
  return { ok: true, client_code: client.code, linked: !r.client_id };
}

// 批次處理：舊表單一次匯入上百筆，一筆一筆開太慢。
// 支援「批次建檔」與「批次退回」；成立預約仍需逐筆確認時段，不做批次。
router.post('/bookings/bulk', requireStaff('bookings'), (req, res) => {
  const b = req.body || {};
  const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Boolean).slice(0, 300);
  const action = b.action;
  if (!ids.length) return res.status(400).json({ error: '請先勾選要處理的申請' });
  if (!['create-client', 'reject', 'delete', 'mark-filed'].includes(action)) {
    return res.status(400).json({ error: '不支援的批次動作' });
  }
  if (action === 'create-client' && req.user.role !== 'admin' && !(req.userModules || []).includes('clients')) {
    return res.status(403).json({ error: '批次建檔需要個案管理權限' });
  }
  const rows = db.prepare(`SELECT * FROM booking_requests
    WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  const done = [], skipped = [];
  const note = String(b.reply_note || '');
  for (const r of rows) {
    try {
      if (action === 'reject') {
        if (r.status === 'confirmed') { skipped.push({ id: r.id, name: r.name, why: '已成立，請改為取消晤談' }); continue; }
        db.prepare(`UPDATE booking_requests SET status = 'rejected', reply_note = ?, handled_by = ?, handled_at = ?
          WHERE id = ?`).run(note, req.user.id, nowStamp(), r.id);
        done.push(r.id);
      } else if (action === 'mark-filed') {
        const m = markFiled(r, req.user);
        if (m.ok) done.push(r.id); else skipped.push({ id: r.id, name: r.name, why: m.why });
      } else if (action === 'delete') {
        if (r.status === 'confirmed') { skipped.push({ id: r.id, name: r.name, why: '已成立，不可刪除' }); continue; }
        db.prepare('DELETE FROM booking_requests WHERE id = ?').run(r.id);
        done.push(r.id);
      } else {
        if (r.client_id) { skipped.push({ id: r.id, name: r.name, why: '已對應個案' }); continue; }
        if (!r.name || !r.phone) { skipped.push({ id: r.id, name: r.name || '(無姓名)', why: '缺姓名或電話' }); continue; }
        const exist = db.prepare('SELECT id FROM clients WHERE phone = ? AND active = 1').get(r.phone);
        if (exist) {
          db.prepare('UPDATE booking_requests SET client_id = ? WHERE id = ?').run(exist.id, r.id);
          done.push(r.id);
          continue;
        }
        const made = createClientFromBooking(r, req.user);
        done.push(r.id);
        if (!made) skipped.push({ id: r.id, name: r.name, why: '建檔失敗' });
      }
    } catch (e) {
      skipped.push({ id: r.id, name: r.name, why: e.message });
    }
  }
  audit('staff', req.user.id, req.user.name, '批次處理預約申請', action, { count: done.length, skipped: skipped.length });
  res.json({ ok: true, done: done.length, skipped });
});

// 重複申請：同電話或同姓名已經有個案／其他申請，先標出來，避免重複建檔
router.get('/bookings/duplicates', requireStaff('bookings'), (req, res) => {
  const rows = db.prepare(`SELECT b.id, b.name, b.phone, b.created_at, b.status,
      (SELECT c.id FROM clients c WHERE c.phone = b.phone AND c.active = 1 LIMIT 1) AS client_match,
      (SELECT COUNT(*) FROM booking_requests x WHERE x.phone = b.phone AND x.id != b.id) AS same_phone,
      (SELECT COUNT(*) FROM booking_requests x WHERE x.name = b.name AND x.phone != b.phone) AS same_name
    FROM booking_requests b WHERE b.status = 'new' AND b.phone != ''
    ORDER BY b.created_at DESC LIMIT 300`).all();
  res.json(rows.filter(r => r.client_match || r.same_phone || r.same_name));
});

router.get('/bookings/:id', requireStaff('bookings'), (req, res) => {
  const b = db.prepare(`${BOOKING_SQL} WHERE b.id = ?`).get(req.params.id);
  if (!b) return res.status(404).json({ error: '找不到此預約申請' });
  const check = b.plan_id
    ? plans.checkBooking({
      plan_id: b.plan_id,
      client: b.client_id ? db.prepare('SELECT * FROM clients WHERE id = ?').get(b.client_id) : null,
      counselor_id: b.counselor_id, date: b.date || today(), birth_date: b.birth_date
    })
    : { errors: [], warnings: [] };
  const slots = b.counselor_id && b.date ? schedule.freeSlots(b.counselor_id, b.date) : [];
  res.json({ ...b, check, slots, age: ageYears(b.birth_date, b.date || today()),
    topic_display: b.topic_name || b.topic_other || '' });
});

// 修正申請內容：電話打錯、方案選錯、主訴要補，成立預約前先改好再確認。
// 已成立的申請不再開放修改，該改的是排程上的那筆晤談。
const BOOKING_EDIT_FIELDS = ['name', 'phone', 'email', 'gender', 'birth_date', 'plan_id', 'topic_id',
  'counselor_id', 'date', 'start_time', 'alt_note', 'mode', 'fee_choice', 'partner_name',
  'main_issue', 'expectation', 'reply_note', 'education', 'guardian_name', 'guardian_phone'];
router.put('/bookings/:id', requireStaff('bookings'), (req, res) => {
  const b = db.prepare('SELECT * FROM booking_requests WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).json({ error: '找不到此預約申請' });
  if (b.status === 'confirmed') {
    return res.status(400).json({ error: '已成立的申請請直接修改排程上的晤談' });
  }
  const body = req.body || {};
  const data = {};
  for (const f of BOOKING_EDIT_FIELDS) {
    if (body[f] === undefined) continue;
    data[f] = ['plan_id', 'topic_id', 'counselor_id'].includes(f)
      ? (Number(body[f]) || null)
      : (f === 'fee_choice' ? Math.max(0, Number(body[f]) || 0) : String(body[f]));
  }
  if (data.name !== undefined && !String(data.name).trim()) {
    return res.status(400).json({ error: '姓名不可空白' });
  }
  if (!Object.keys(data).length) return res.json({ ok: true });
  db.prepare(`UPDATE booking_requests SET ${Object.keys(data).map(k => `${k} = ?`).join(', ')} WHERE id = ?`)
    .run(...Object.values(data), b.id);
  audit('staff', req.user.id, req.user.name, '修改預約申請', b.name, { id: b.id });
  res.json({ ok: true });
});

// 刪除申請：測試資料、重複送出或明顯亂填的可以直接移除。
// 已成立的申請保留，才能追溯這筆晤談是怎麼來的。
router.delete('/bookings/:id', requireStaff('bookings'), (req, res) => {
  const b = db.prepare('SELECT * FROM booking_requests WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).json({ error: '找不到此預約申請' });
  if (b.status === 'confirmed') {
    return res.status(400).json({ error: '已成立的申請不可刪除，請改為取消該筆晤談' });
  }
  db.prepare('DELETE FROM booking_requests WHERE id = ?').run(b.id);
  audit('staff', req.user.id, req.user.name, '刪除預約申請', b.name, { id: b.id, status: b.status });
  res.json({ ok: true });
});

// 由預約申請建檔（單筆與批次共用；回傳 { client_id, code }）
function createClientFromBooking(b, user) {
  const code = nextClientCode();
  const adultAge = Number(getSetting('adult_age', '18'));
  const age = ageYears(b.birth_date, today());
  // 個案端預設密碼為手機末 6 碼、首次登入強制更換（與手動建檔、匯入一致）；
  // 少了這段，從預約申請建檔的個案會沒有密碼，個案專區怎麼按都登不進去。
  const digits = String(b.phone || '').replace(/\D/g, '');
  const pwHash = digits.length >= 6 ? bcrypt.hashSync(digits.slice(-6), 10) : '';
  const info = db.prepare(`INSERT INTO clients
    (code, name, gender, birth_date, phone, email, address, id_no, education,
     emergency_name, emergency_phone, emergency_relationship,
     guardian_name, guardian_phone,
     counselor_id, status, main_issue, note, source, is_minor, intake_date,
     password_hash, must_change_password, assign_type, line_user_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'intake',?,?,?,?,?,?,?,?,?)`).run(
    code, b.name, b.gender || '', b.birth_date || '', b.phone, b.email || '',
    b.address || '', b.id_no || '', b.education || '',
    b.emergency_name || '', b.emergency_phone || '', b.emergency_relationship || '',
    b.guardian_name || '', b.guardian_phone || '',
    b.counselor_id || null, b.main_issue || '',
    // 表單問的「期待得到的幫忙」沒有對應的個案欄位，接進備註才不會在建檔時掉掉
    b.expectation ? `個案於預約表單填寫的期待：${b.expectation}` : '',
    b.source === 'google_form' ? 'Google 預約表單' : '線上預約表單',
    age !== null && age < adultAge ? 1 : 0, today(), pwHash, pwHash ? 1 : 0,
    // 個案在預約表單自己點名心理師的算「指定案」，其餘由所方派案（年報表類別代碼要分）
    b.counselor_id ? 'designated' : 'assigned',
    // 對方在預約時就綁好的 LINE：不帶進來的話，之前的綁定等於白做，
    // 預約成立與晤談提醒都推不回去，他只會覺得「我明明加了好友」。
    b.line_user_id || '');
  db.prepare('UPDATE booking_requests SET client_id = ? WHERE id = ?').run(info.lastInsertRowid, b.id);
  audit('staff', user.id, user.name, '由預約申請建檔', code);
  return { client_id: info.lastInsertRowid, code };
}

// 未建檔者一鍵建檔：把表單資料帶進個案基本資料，省去重打一次
router.post('/bookings/:id/create-client', requireStaff('clients'), (req, res) => {
  const b = db.prepare('SELECT * FROM booking_requests WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).json({ error: '找不到此預約申請' });
  if (b.client_id) return res.status(400).json({ error: '此申請已對應個案' });
  // 用手機比對「這個人是不是已經建過檔」原本只看號碼，於是媽媽用自己的手機幫孩子預約、
  // 再用同一支手機替自己預約時，會被認成孩子那一筆 —— 申請上顯示媽媽的名字、
  // 編號卻是孩子的，而媽媽本人在個案管理裡根本不存在。
  // 比對必須姓名與電話都相符才算同一個人；只有電話相同的列出來讓櫃檯自己決定。
  const samePhone = db.prepare('SELECT * FROM clients WHERE phone = ? AND active = 1 ORDER BY id').all(b.phone);
  const norm = v => String(v || '').replace(/\s/g, '');
  const exist = samePhone.find(c => norm(c.name) === norm(b.name));
  if (exist) {
    db.prepare('UPDATE booking_requests SET client_id = ? WHERE id = ?').run(exist.id, b.id);
    return res.json({ client_id: exist.id, matched: true });
  }
  // 同手機但不同姓名（家人共用一支手機）：除非櫃檯明確指定要掛到誰，否則一律建新檔，
  // 並把同手機的人一併回報，讓櫃檯接著去設「授權家人代訂」。
  const useExisting = Number((req.body || {}).client_id) || 0;
  if (useExisting) {
    const c = db.prepare('SELECT * FROM clients WHERE id = ? AND active = 1').get(useExisting);
    if (!c) return res.status(400).json({ error: '指定的個案不存在或已停用' });
    db.prepare('UPDATE booking_requests SET client_id = ? WHERE id = ?').run(c.id, b.id);
    return res.json({ client_id: c.id, matched: true });
  }
  const created = createClientFromBooking(b, req.user);
  res.json({
    ...created,
    // 同一支手機底下的其他人：多半是家人，提示櫃檯去設代訂授權
    family_candidates: samePhone.map(c => ({ id: c.id, code: c.code, name: c.name }))
  });
});

// 轉為候補：方案名額滿了、或現在排不進去，但人要留著等。
//
// 候補名單是 intakes（status = 'waiting'），所以這裡把申請單的資料搬成一筆候補登記，
// 不另外做一套名單 —— 釋出時段的配對、等候天數示警都直接沿用既有那一套。
// 申請單本身標成 waitlisted，待處理清單就不會一直掛著它。
router.post('/bookings/:id/waitlist', requireStaff('bookings'), (req, res) => {
  const b = db.prepare('SELECT * FROM booking_requests WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).json({ error: '找不到此預約申請' });
  if (b.status === 'confirmed') return res.status(400).json({ error: '此申請已成立預約，不需要排候補' });
  const dup = db.prepare("SELECT id FROM intakes WHERE booking_request_id = ? AND status = 'waiting'").get(b.id);
  if (dup) return res.status(400).json({ error: '這筆申請已經在候補名單裡' });
  const body = req.body || {};
  const info = db.prepare(`INSERT INTO intakes
    (name, phone, gender, birth_date, source, issue, preferred_time, preferred_counselor_id,
     urgency, status, plan_id, booking_request_id, client_id, taken_by, note)
    VALUES (?,?,?,?,?,?,?,?,?,'waiting',?,?,?,?,?)`).run(
    b.name, b.phone, b.gender || '', b.birth_date || '', '線上預約表單',
    b.main_issue || '', String(body.preferred_time || b.alt_note || ''),
    Number(body.counselor_id) || b.counselor_id || null,
    ['low', 'normal', 'high'].includes(body.urgency) ? body.urgency : 'normal',
    Number(body.plan_id) || b.plan_id || null, b.id, b.client_id || null, req.user.id,
    String(body.note || '').slice(0, 500));
  db.prepare("UPDATE booking_requests SET status = 'waitlisted' WHERE id = ?").run(b.id);
  audit('staff', req.user.id, req.user.name, '預約申請轉候補', b.name, { request_id: b.id });
  res.json({ id: info.lastInsertRowid });
});

// 成立預約：寫進排程、指派諮商室、鎖定方案金額與心理師報酬，並以 LINE 通知雙方
router.post('/bookings/:id/confirm', requireStaff('bookings'), async (req, res) => {
  const b = db.prepare('SELECT * FROM booking_requests WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).json({ error: '找不到此預約申請' });
  if (b.status === 'confirmed') return res.status(400).json({ error: '此申請已成立預約' });
  const body = req.body || {};
  const clientId = Number(body.client_id) || b.client_id;
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId || 0);
  if (!client) return res.status(400).json({ error: '請先建立或指定個案' });
  const counselorId = Number(body.counselor_id) || b.counselor_id;
  if (!counselorId) return res.status(400).json({ error: '請指定心理師' });
  const date = String(body.date || b.date || '');
  const startTime = String(body.start_time || b.start_time || '');
  if (!date || !startTime) return res.status(400).json({ error: '請指定日期與時間' });

  const quote = plans.resolveFee({
    plan_id: b.plan_id, topic_id: b.topic_id, counselor_id: counselorId,
    fee_choice: b.fee_choice, fee_override: body.fee,
    client_id: client.id                     // 指定／派案決定抽成用哪一組比例
  });
  const endT = schedule.endTime(startTime, quote.session_minutes);

  const check = plans.checkBooking({ plan_id: b.plan_id, client, counselor_id: counselorId, date });
  if (check.errors.length && !body.override) {
    return res.status(400).json({ error: check.errors.join('；'), errors: check.errors,
      next_week: check.next_week, can_override: true });
  }

  const hit = schedule.conflictOf({ date, start_time: startTime, end_time: endT, counselor_id: counselorId });
  if (hit) return res.status(400).json({ error: `${hit.kind}時段衝突：${hit.row.start_time}-${hit.row.end_time} 已有預約` });

  // 諮商室由系統指派；個案端與表單自始至終都看不到空間配置。
  // 視訊晤談不佔空間（通訊諮商在線上進行），諮商室使用表才不會被灌爆。
  const mode = b.mode || (quote.plan && quote.plan.default_mode) || 'onsite';
  const roomId = mode === 'online'
    ? null
    : (Number(body.room_id) || plans.pickRoom({ date, start_time: startTime, end_time: endT, force: true }));
  // 櫃檯從申請單成立預約時，沒有空房就擋下並講清楚，不要留一筆沒有場地的約
  if (!roomId && mode !== 'online' && getSetting('room_required', '1') === '1') {
    return res.status(400).json({ error: '這個時段的諮商室已經排滿，請改約其他時段或先調整現有排程' });
  }

  const info = db.prepare(`INSERT INTO appointments
    (client_id, counselor_id, room_id, date, start_time, end_time, type, mode, status, fee, subsidy_amount,
     plan_id, topic_id, counselor_share, source, note, booking_request_id, created_by)
    VALUES (?,?,?,?,?,?,?,?,'booked',?,?,?,?,?,'portal',?,?,?)`).run(
    client.id, counselorId, roomId, date, startTime, endT,
    (quote.plan && quote.plan.appt_type) || 'individual',
    mode, quote.fee, quote.subsidy_amount,
    b.plan_id || null, b.topic_id || null, quote.counselor_share,
    b.main_issue ? `線上預約：${b.main_issue}`.slice(0, 300) : '線上預約', b.id, req.user.id);

  db.prepare(`UPDATE booking_requests SET status = 'confirmed', appointment_id = ?, client_id = ?,
      counselor_id = ?, date = ?, start_time = ?, handled_by = ?, handled_at = ?, reply_note = ? WHERE id = ?`)
    .run(info.lastInsertRowid, client.id, counselorId, date, startTime, req.user.id, nowStamp(),
      String(body.reply_note || ''), b.id);

  audit('staff', req.user.id, req.user.name, '線上預約成立', client.code, { date, startTime, override: !!body.override });
  logApptEvent({ appointment_id: info.lastInsertRowid, booking_request_id: b.id, kind: 'booked',
    actor_type: 'staff', actor_name: req.user.name, via: '櫃檯（成立線上申請）' });

  const counselor = db.prepare('SELECT name, line_user_id, meeting_room_url FROM users WHERE id = ?').get(counselorId);
  const payload = {
    client_name: client.name,
    date, start_time: startTime, end_time: endT, counselor_name: counselor ? counselor.name : '',
    plan_name: quote.plan ? quote.plan.name : '', topic_name: quote.topic ? quote.topic.name : '',
    mode: b.mode, fee: quote.fee, self_pay: quote.self_pay, subsidy_amount: quote.subsidy_amount,
    meeting_url: b.mode === 'online' && counselor ? counselor.meeting_room_url : ''
  };
  const notify = await line.pushFlex({
    to: client.line_user_id || b.line_user_id, flex: line.bookingConfirmedFlex(payload),
    kind: 'booking_confirm', client_id: client.id, appointment_id: info.lastInsertRowid, user: req.user
  });
  if (counselor && counselor.line_user_id && line.counselorBookingNotify('confirm')) {
    await line.pushFlex({
      to: counselor.line_user_id, kind: 'booking_staff',
      flex: line.counselorBookingFlex({
        counselor_name: counselor.name, kind: '新排入的晤談',
        b: { name: `${client.name}（${client.code}）`, plan_name: payload.plan_name, topic_name: payload.topic_name,
          date, start_time: startTime, main_issue: b.main_issue }
      })
    });
  }
  // 個案沒綁 LINE、成立通知送不出去時，直接給櫃檯一組可轉傳的連結碼與帶碼連結：
  // 預約當下發的碼還有效就沿用（對方手上可能已經有），過期或沒發過才另產一組掛在個案上。
  // 對方傳出連結碼後，webhook 會自動補送這封預約成立通知。
  let linePending = null;
  if (line.lineEnabled() && !(client.line_user_id || b.line_user_id)) {
    let bind = db.prepare(`SELECT code, expires_at FROM line_bindings
      WHERE status = 'pending' AND expires_at >= ? AND (booking_request_id = ? OR client_id = ?)
      ORDER BY id DESC LIMIT 1`).get(today(), b.id, client.id);
    if (!bind) {
      const code = String(crypto.randomInt(100000, 999999));
      db.prepare('INSERT INTO line_bindings (code, client_id, expires_at) VALUES (?,?,?)')
        .run(code, client.id, addDays(today(), 7));
      bind = { code, expires_at: addDays(today(), 7) };
    }
    const oaId = getSetting('line_official_id', '');
    linePending = {
      code: bind.code, expires_at: bind.expires_at,
      add_friend_url: getSetting('line_add_friend_url', ''),
      message_url: oaId ? `https://line.me/R/oaMessage/${encodeURIComponent(oaId)}/?${encodeURIComponent(bind.code)}` : '',
      phone: client.phone || b.phone || ''
    };
  }
  res.json({ ok: true, appointment_id: info.lastInsertRowid, room_id: roomId,
    warnings: check.warnings, notify, line_pending: linePending });
});

router.post('/bookings/:id/reject', requireStaff('bookings'), async (req, res) => {
  const b = db.prepare('SELECT * FROM booking_requests WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).json({ error: '找不到此預約申請' });
  const reason = String((req.body || {}).reply_note || '').trim();
  db.prepare(`UPDATE booking_requests SET status = 'rejected', reply_note = ?, handled_by = ?, handled_at = ?
    WHERE id = ?`).run(reason, req.user.id, nowStamp(), b.id);
  audit('staff', req.user.id, req.user.name, '線上預約未成立', String(b.id), { reason });
  let notify = null;
  if (b.line_user_id || b.client_id) {
    const c = b.client_id ? db.prepare('SELECT line_user_id FROM clients WHERE id = ?').get(b.client_id) : null;
    const to = (c && c.line_user_id) || b.line_user_id;
    if (to) {
      notify = await line.pushFlex({
        to, kind: 'booking_reject', client_id: b.client_id,
        flex: line.card({
          title: '預約申請未能成立',
          subtitle: getSetting('center_name'),
          altText: '預約申請未能成立',
          body: [
            { type: 'text', size: 'sm', wrap: true, color: '#3b4a55',
              text: reason || '您申請的時段目前無法安排，請來電與我們討論其他時段，謝謝。' },
            line.noteBox(`聯絡電話：${getSetting('center_phone')}`)
          ]
        })
      });
    }
  }
  res.json({ ok: true, notify });
});

module.exports = router;
module.exports.markFiled = markFiled;
