// 方案別（社會局／衛福部補助方案、自費方案、合作單位方案）的取價、額度與抽成計算。
//
// 三個層級由細到粗覆寫：心理師費率（plan_counselors）→ 主題（plan_topics）→ 方案（service_plans）。
// 額度有兩種，兩者互不相干，違反的原因也要分開講清楚：
//   1. 個案額度：某方案每人每年可用幾次（如衛福部青壯年方案一年 3 次）
//   2. 心理師人次上限：某方案每位心理師一週／一月可排幾人次（如一週 6 人次）
// 兩種上限都可在方案設定調整，也可針對個別心理師另訂（plan_counselors.week_limit）。

const { db, getSetting, ageYears } = require('./db');

// 佔用額度的預約狀態：已預約、已報到、已完成都算數；
// 取消不算，未到是否算由所方決定（預設算，因為補助方案的名額實際已被占用）。
const COUNTED_STATUSES = ['booked', 'arrived', 'done', 'no_show'];
const COUNTED_SQL = `('${COUNTED_STATUSES.join("','")}')`;

// 晤談時長只有這一個出處：方案有訂就用方案的，沒有才回到系統設定的預設值。
// 原本這個 fallback 散在十幾個檔案裡各寫一次，改預設值時很容易漏掉一處。
function defaultSessionMinutes() {
  return Number(getSetting('session_minutes', '50')) || 50;
}
function sessionMinutes(plan) {
  const p = plan && typeof plan === 'object' ? plan : getPlan(plan);
  return Number(p && p.session_minutes) || defaultSessionMinutes();
}
// 由開始時間與時長推算結束時間（跨午夜取模，維持 HH:MM）
function endTime(start, minutes) {
  const [h, m] = String(start).split(':').map(Number);
  const t = h * 60 + m + (Number(minutes) || defaultSessionMinutes());
  return `${String(Math.floor(t / 60) % 24).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

function getPlan(id) {
  return db.prepare('SELECT * FROM service_plans WHERE id = ?').get(Number(id) || 0) || null;
}
function getTopic(id) {
  return db.prepare('SELECT * FROM plan_topics WHERE id = ?').get(Number(id) || 0) || null;
}
function getRate(planId, counselorId, topicId) {
  if (!planId || !counselorId) return null;
  // 先找「方案 × 心理師 × 主題」的專屬費率，沒有才用「方案 × 心理師」的通用費率
  return db.prepare(`SELECT * FROM plan_counselors
      WHERE plan_id = ? AND counselor_id = ? AND active = 1 AND topic_id = ?`)
    .get(Number(planId), Number(counselorId), Number(topicId) || 0)
    || db.prepare(`SELECT * FROM plan_counselors
      WHERE plan_id = ? AND counselor_id = ? AND active = 1 AND (topic_id IS NULL OR topic_id = 0)`)
      .get(Number(planId), Number(counselorId))
    || null;
}

// 指定／派案：呼叫端可以直接給 assign_type，或只給 client_id 由這裡查。
// 個案沒註記時（舊資料）一律當成指定案 —— 這是系統原本的行為，不能因為新增欄位就改變舊帳。
function resolveAssignType({ assign_type, client_id }) {
  const given = String(assign_type || '');
  if (given === 'assigned' || given === 'designated') return given;
  if (client_id) {
    const c = db.prepare('SELECT assign_type FROM clients WHERE id = ?').get(Number(client_id) || 0);
    if (c && c.assign_type === 'assigned') return 'assigned';
  }
  return 'designated';
}

function parseOptions(str) {
  return String(str || '').split(',').map(s => Number(String(s).trim())).filter(n => n > 0);
}

// 這一層（方案或心理師費率）在「指定案／派案」下實際生效的報酬設定。
//
// 指定案與派案的抽成常常不一樣：個案自己點名心理師的（指定案），案源算心理師的，抽成通常較高；
// 所方派給他的（派案），案源是所方，抽成較低。
// 派案那組留空（mode 空字串、percent 與 fixed 皆 0）就代表「沒有另訂」，沿用指定案那組 ——
// 這樣既有資料不必動，只有真的要分開的方案才需要填第二個數字。
function shareOf(row, assignType) {
  if (!row) return null;
  const wantAssigned = assignType === 'assigned';
  const hasAssigned = wantAssigned && (row.share_mode_assigned
    || Number(row.share_percent_assigned) > 0 || Number(row.share_fixed_assigned) > 0);
  const mode = hasAssigned
    ? (row.share_mode_assigned || row.share_mode || '')
    : (row.share_mode || '');
  if (!mode) return null;                     // 這一層沒設定報酬方式，交給上層決定
  return {
    mode,
    percent: hasAssigned && Number(row.share_percent_assigned) > 0
      ? Number(row.share_percent_assigned) : Number(row.share_percent) || 0,
    fixed: hasAssigned && Number(row.share_fixed_assigned) > 0
      ? Number(row.share_fixed_assigned) : Number(row.share_fixed) || 0,
    // 這次用的是不是「派案」那組數字，前端要據此標示，帳才看得懂
    assigned: hasAssigned
  };
}

// 取價：回傳這次晤談的總額、個案要付多少、方案給付多少、心理師分得多少。
//
// 金額有三個角色，分開記才不會互相污染：
//   total        方案總額（帳面上這次服務值多少）
//   subsidy      由補助方案／委辦單位支付的部分
//   client_pay   個案實際要付的錢 = total - subsidy（補助方案就是那 200 元場地費）
// 心理師抽成基數是 total 扣掉場地費（venue_fee）——場地費是所方的收入，不參與拆帳。
// fee_override 讓櫃檯在個案有特殊約定時直接指定「個案要付多少」。
//
// assign_type（指定／派案）決定抽成用哪一組數字；只給 client_id 時自動查出來，
// 呼叫端不必每處都先撈一次個案。
function resolveFee({ plan_id, topic_id, counselor_id, fee_choice, fee_override, assign_type, client_id }) {
  const plan = getPlan(plan_id);
  if (!plan) {
    const pay = Number(fee_override) || 0;
    return { plan: null, topic: null, rate: null, fee_options: [],
      total: pay, fee: pay, client_pay: pay, subsidy_amount: 0, self_pay: pay, venue_fee: 0,
      share_base: pay, counselor_share: 0, share_mode: 'percent', share_percent: 0,
      assign_type: resolveAssignType({ assign_type, client_id }), share_from_assigned: false, share_source: 'none',
      session_minutes: Number(getSetting('session_minutes', '50')), subsidy_program: '' };
  }
  const topic = getTopic(topic_id);
  const rate = getRate(plan.id, counselor_id, topic_id);
  const assignKind = resolveAssignType({ assign_type, client_id });

  // 可選金額方案（伴侶／家族）：以預約時挑選的金額為準，但只接受設定裡列出的選項，
  // 避免前端被改參數後送進任意金額。
  const options = parseOptions((topic && topic.fee_options) || plan.fee_options);
  let total = (rate && rate.fee) || (topic && topic.fee) || plan.fee;
  if (plan.fee_mode === 'choice' && options.length) {
    const picked = Number(fee_choice) || 0;
    if (options.includes(picked)) total = picked;
  }
  const subsidy = Math.min(plan.subsidy_amount || 0, total);
  let clientPay = Math.max(0, total - subsidy);
  // 櫃檯手動指定金額時，改的是「個案要付多少」，方案給付不動
  if (fee_override !== undefined && fee_override !== '' && fee_override !== null) {
    clientPay = Math.max(0, Math.round(Number(fee_override) || 0));
    total = subsidy + clientPay;
  }
  total = Math.max(0, Math.round(total));

  // 場地費全額歸所方，不進心理師的抽成基數
  const venue = Math.min(plan.venue_fee || 0, total);
  const shareBase = Math.max(0, total - venue);
  // 心理師費率優先於方案；同一層裡，派案有另訂就用派案的數字
  const eff = shareOf(rate, assignKind) || shareOf(plan, assignKind) || { mode: 'percent', percent: 0, fixed: 0, assigned: false };
  const shareMode = eff.mode;
  const share = shareMode === 'fixed'
    ? Math.round(eff.fixed)
    : Math.round(shareBase * eff.percent);

  return {
    plan, topic, rate,
    fee_options: options,
    total,
    fee: clientPay,            // 對外一律以「個案要付的錢」為準
    client_pay: clientPay,
    self_pay: clientPay,
    subsidy_amount: subsidy,
    venue_fee: venue,
    share_base: shareBase,
    counselor_share: share,
    share_mode: shareMode,
    share_percent: shareMode === 'percent' ? eff.percent : 0,
    // 這次抽成是照哪一組數字算的：designated 指定案／assigned 派案。
    // 帳單與月結算要能回答「為什麼這筆是 70% 那筆是 55%」。
    assign_type: assignKind,
    share_from_assigned: !!eff.assigned,
    share_source: rate && shareOf(rate, assignKind) ? 'counselor' : 'plan',
    session_minutes: plan.session_minutes || Number(getSetting('session_minutes', '50')),
    subsidy_program: plan.subsidy_program || ''
  };
}

// ---- 個案在某方案的年度使用次數 ----
// 「用了幾次」= 本系統該年度的有效預約 + 人工調整（在他所已用過的次數）
function clientUsage(clientId, planId, year) {
  const y = String(year || new Date().getFullYear());
  const used = db.prepare(`SELECT COUNT(*) n FROM appointments
      WHERE client_id = ? AND plan_id = ? AND substr(date,1,4) = ? AND status IN ${COUNTED_SQL}`)
    .get(Number(clientId), Number(planId), y).n;
  const adj = db.prepare('SELECT * FROM plan_usage_adjustments WHERE client_id = ? AND plan_id = ? AND year = ?')
    .get(Number(clientId), Number(planId), y);
  const plan = getPlan(planId);
  const total = used + (adj ? adj.used_offset : 0);
  const quota = plan ? plan.quota_per_year : 0;
  return {
    year: y,
    plan_id: Number(planId),
    plan_name: plan ? plan.name : '',
    quota,
    used_system: used,
    used_offset: adj ? adj.used_offset : 0,
    used: total,
    remaining: quota ? Math.max(0, quota - total) : null,
    over: !!(quota && total >= quota),
    note: adj ? adj.note : ''
  };
}

// 個案所有「有次數限制」方案的使用情形，供個案頁與預約時顯示
function clientUsageAll(clientId, year) {
  const y = String(year || new Date().getFullYear());
  const plans = db.prepare('SELECT * FROM service_plans WHERE quota_per_year > 0 AND active = 1 ORDER BY sort, id').all();
  return plans.map(p => clientUsage(clientId, p.id, y)).filter(u => u.used > 0 || u.quota > 0);
}

// ---- 心理師在某方案的人次負載 ----
// 週以「週一起算」計，與班表、後台週檢視一致。
function weekRange(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  const dow = (d.getDay() + 6) % 7;          // 0 = 週一
  const start = new Date(d); start.setDate(d.getDate() - dow);
  const end = new Date(start); end.setDate(start.getDate() + 6);
  const f = x => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  return { start: f(start), end: f(end) };
}

// 線上預約的最早可約日：除了「最快幾天後」，再加一道「前一天幾點截止」。
// 例如截止 21:00：20:59 還約得到明天，21:00 之後明天就整天關閉，
// 避免有人深夜下訂隔天早上、櫃檯來不及看到，個案卻以為預約成立直接跑來。
function earliestBookableDate(leadDays) {
  const lead = Number(leadDays !== undefined ? leadDays : getSetting('booking_lead_days', '1')) || 0;
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const addD = (d, n) => {
    const x = new Date(d + 'T00:00:00');
    x.setDate(x.getDate() + n);
    return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
  };
  let min = addD(todayStr, lead);
  const cutoff = String(getSetting('booking_cutoff_time', '')).trim();
  if (/^\d{2}:\d{2}$/.test(cutoff)) {
    const nowHm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    // 已過今天的截止時間 → 最早只能約後天（即「隔天」已關閉）
    if (nowHm >= cutoff && min <= addD(todayStr, 1)) min = addD(todayStr, 2);
  }
  return min;
}

// 某個時段是否還收得到線上預約：除了「最早可約日」，再加一道「晤談前至少幾小時」。
// 兩個門檻同時生效，取較嚴格者；回傳空字串表示可以，否則回傳擋下的理由。
function bookingCutoffReason(date, startTime) {
  const min = earliestBookableDate();
  if (date < min) {
    const cutoff = getSetting('booking_cutoff_time', '');
    return `此時段已截止線上預約（最早可約 ${min}`
      + (cutoff ? `；前一天 ${cutoff} 後即關閉隔天時段` : '') + '）';
  }
  const hours = Number(getSetting('booking_cutoff_hours', '0')) || 0;
  if (hours > 0 && /^\d{2}:\d{2}$/.test(String(startTime || ''))) {
    const startAt = new Date(`${date}T${startTime}:00`);
    if (startAt.getTime() - Date.now() < hours * 3600 * 1000) {
      return `線上預約須於晤談開始前 ${hours} 小時完成，此時段已截止`;
    }
  }
  return '';
}

// 未到（no_show）要收多少：所內同意書多半寫「行政規費 X 元」這種固定金額，
// 但也有依比例收的做法。設定了固定金額就以它為準，否則回到比例。
// 回傳 { amount, note, fixed }，各處共用同一套算法，畫面與帳才不會各算各的。
function noShowCharge(fee) {
  const fixed = Math.max(0, Math.round(Number(getSetting('no_show_fee_fixed', '0')) || 0));
  const base = Math.max(0, Math.round(Number(fee) || 0));
  if (fixed > 0) {
    // 原費用低於固定規費時只收原費用，不會出現「收得比原價貴」
    const amount = Math.min(fixed, base || fixed);
    return { amount, fixed: true, rate: base ? amount / base : 0, note: `未到行政規費 ${amount} 元` };
  }
  const rate = Number(getSetting('no_show_fee_rate', '0.5')) || 0;
  return { amount: Math.round(base * rate), fixed: false, rate, note: `原費用 ${base} 之 ${Math.round(rate * 100)}%` };
}

function counselorLoad(counselorId, planId, dateStr, excludeApptId) {
  const plan = getPlan(planId);
  const rate = getRate(planId, counselorId, null);
  const wk = weekRange(dateStr);
  const month = dateStr.slice(0, 7);
  const ex = excludeApptId ? Number(excludeApptId) : 0;

  const weekUsed = db.prepare(`SELECT COUNT(*) n FROM appointments
      WHERE counselor_id = ? AND plan_id = ? AND date BETWEEN ? AND ? AND status IN ${COUNTED_SQL} AND id != ?`)
    .get(Number(counselorId), Number(planId), wk.start, wk.end, ex).n;
  const monthUsed = db.prepare(`SELECT COUNT(*) n FROM appointments
      WHERE counselor_id = ? AND plan_id = ? AND substr(date,1,7) = ? AND status IN ${COUNTED_SQL} AND id != ?`)
    .get(Number(counselorId), Number(planId), month, ex).n;

  // 人工調整的已用人次（他所已接、系統外排的場次），加在系統統計之上
  const adj = (type, key) => (db.prepare(`SELECT used_offset FROM plan_counselor_usage_adj
    WHERE plan_id = ? AND counselor_id = ? AND period_type = ? AND period_key = ?`)
    .get(Number(planId), Number(counselorId), type, key) || {}).used_offset || 0;
  const weekOffset = adj('week', wk.start);
  const monthOffset = adj('month', month);

  // -1 表示沿用方案設定；方案為 0 則再退回系統預設值
  const pick = (rateVal, planVal, settingKey) => {
    if (rateVal !== undefined && rateVal !== null && rateVal >= 0) return rateVal;
    if (planVal > 0) return planVal;
    return Number(getSetting(settingKey, '0')) || 0;
  };
  const weekLimit = pick(rate ? rate.week_limit : -1, plan ? plan.counselor_week_limit : 0, 'plan_default_week_limit');
  const monthLimit = pick(rate ? rate.month_limit : -1, plan ? plan.counselor_month_limit : 0, 'plan_default_month_limit');

  const weekTotal = weekUsed + weekOffset;
  const monthTotal = monthUsed + monthOffset;
  return {
    week_start: wk.start, week_end: wk.end, month,
    week_used: weekTotal, week_limit: weekLimit,
    week_system_used: weekUsed, week_offset: weekOffset,
    week_remaining: weekLimit ? Math.max(0, weekLimit - weekTotal) : null,
    month_used: monthTotal, month_limit: monthLimit,
    month_system_used: monthUsed, month_offset: monthOffset,
    month_remaining: monthLimit ? Math.max(0, monthLimit - monthTotal) : null,
    week_full: !!(weekLimit && weekTotal >= weekLimit),
    month_full: !!(monthLimit && monthTotal >= monthLimit)
  };
}

// 下週同一心理師同方案還剩幾人次：本週滿了要能直接告訴櫃檯「改約下週」
function nextWeekHint(counselorId, planId, dateStr) {
  const wk = weekRange(dateStr);
  const d = new Date(wk.start + 'T00:00:00');
  d.setDate(d.getDate() + 7);
  const next = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const load = counselorLoad(counselorId, planId, next);
  return { date: next, week_start: load.week_start, week_end: load.week_end,
    used: load.week_used, limit: load.week_limit, remaining: load.week_remaining };
}

// 預約前檢查：年齡資格、個案年度額度、心理師人次上限。
// errors 會擋下預約（可由 override 放行並留稽核），warnings 只提醒。
function checkBooking({ plan_id, client, counselor_id, date, appointment_id, birth_date }) {
  const plan = getPlan(plan_id);
  const out = { errors: [], warnings: [], usage: null, load: null, next_week: null };
  if (!plan) return out;

  const bd = (client && client.birth_date) || birth_date || '';
  const age = ageYears(bd, date);
  if ((plan.age_min || plan.age_max) && bd) {
    if (plan.age_min && age < plan.age_min) out.errors.push(`${plan.name}限 ${plan.age_min} 歲以上（目前 ${age} 歲）`);
    if (plan.age_max && age > plan.age_max) out.errors.push(`${plan.name}限 ${plan.age_max} 歲以下（目前 ${age} 歲）`);
  } else if ((plan.age_min || plan.age_max) && !bd) {
    out.warnings.push(`${plan.name}有年齡限制（${plan.age_min || 0}-${plan.age_max || '不限'} 歲），此個案未填生日，請先確認資格`);
  }

  if (client && plan.quota_per_year > 0) {
    const usage = clientUsage(client.id, plan.id, String(date || '').slice(0, 4));
    out.usage = usage;
    // 本筆預約本身要算進去，所以判斷「已用 >= 額度」即為超額
    if (usage.over) {
      out.errors.push(`${client.name} ${usage.year} 年的「${plan.name}」已使用 ${usage.used}/${usage.quota} 次，額度已用完`);
    } else if (usage.remaining === 1) {
      out.warnings.push(`這是 ${client.name} ${usage.year} 年「${plan.name}」的最後 1 次（已用 ${usage.used}/${usage.quota}）`);
    }
  }

  if (counselor_id && date) {
    const load = counselorLoad(counselor_id, plan.id, date, appointment_id);
    out.load = load;
    if (load.week_full) {
      out.next_week = nextWeekHint(counselor_id, plan.id, date);
      out.errors.push(`該心理師本週（${load.week_start}~${load.week_end}）的「${plan.name}」已排滿 ${load.week_used}/${load.week_limit} 人次`);
    }
    if (load.month_full) {
      out.errors.push(`該心理師本月（${load.month}）的「${plan.name}」已排滿 ${load.month_used}/${load.month_limit} 人次`);
    }
  }
  return out;
}

// 未指定諮商室時自動指派：個案端與線上表單一律看不到空間配置，
// 由系統挑一間該時段沒被占用的諮商室（只有 2-3 間，取編號最小的即可）。
// force：個案端與線上預約表單用。那兩條路**看不到也選不了空間**，
// 所以「關閉自動指派」只該管到櫃檯 —— 全域關掉會讓個案端成立一筆沒有場地的約。
// 櫃檯端不帶 force，設定關掉時就回傳 null，由 room_required 擋下，逼櫃檯自己挑一間。
function pickRoom({ date, start_time, end_time, exclude_appointment_id, force }) {
  if (!force && getSetting('room_auto_assign', '1') !== '1') return null;
  const rooms = db.prepare('SELECT * FROM rooms WHERE active = 1 ORDER BY id').all();
  if (!rooms.length) return null;
  const busy = new Set(db.prepare(`SELECT room_id FROM appointments
      WHERE date = ? AND status IN ('booked','arrived') AND start_time < ? AND end_time > ?
        AND room_id IS NOT NULL AND id != ?`)
    .all(date, end_time, start_time, Number(exclude_appointment_id) || 0).map(r => r.room_id));
  // 團體場次也會占用空間，只有 2-3 間時漏算就會兩組人撞在同一間
  for (const r of db.prepare(`SELECT room_id FROM group_sessions
      WHERE date = ? AND status != 'cancelled' AND start_time < ? AND end_time > ? AND room_id IS NOT NULL`)
    .all(date, end_time, start_time)) busy.add(r.room_id);
  const free = rooms.find(r => !busy.has(r.id));
  return free ? free.id : null;
}

// ---- 這場晤談的錢進來了沒有 ----
//
// 兩條路都要認：個案綁了合作單位的，錢走「合作單位與請款」的月結請款單，
// 以請款單「已入帳」為準；其餘（含補助方案）走收費單，以收費單「已收款」為準。
// 機構案在撥款前只要不按「收款」，這裡就會判為未撥款 —— 報酬帶入時可據此排除。
//
// 報酬要不要列入當月付款、明細上顯示什麼狀態，都只用這一個判斷，不要各處各寫一套。
function fundingState(r) {
  // 個案掛在合作單位底下，或這場用的方案指定了合作單位，都算機構案
  const partnerId = r.partner_id || r.plan_partner_id || 0;
  if (partnerId && r.settlement_status) {
    return { channel: 'partner', status: r.settlement_status, settled: r.settlement_status === 'paid' };
  }
  if (partnerId) return { channel: 'partner', status: 'none', settled: false };
  const s = r.invoice_status || '';
  return { channel: 'invoice', status: s || 'none', settled: s === 'paid' };
}

// 一位心理師某個月的每一場晤談，連同金額拆解與撥款狀態。
// 「我的報酬確認」與「報酬帶入時排除未撥款」共用同一份資料，兩邊的數字才不會打架。
function counselorMonthSessions(counselorId, month) {
  const rows = db.prepare(`SELECT a.id, a.date, a.start_time, a.end_time, a.status, a.fee, a.subsidy_amount,
      a.counselor_share, a.plan_id, a.topic_id, a.client_id,
      c.code AS client_code, c.name AS client_name, c.partner_id,
      p.partner_id AS plan_partner_id,
      COALESCE(pt.name, pp.name) AS partner_name,
      p.name AS plan_name, p.kind AS plan_kind, t.name AS topic_name,
      (SELECT i.status FROM invoices i WHERE i.appointment_id = a.id AND i.status != 'void' LIMIT 1) AS invoice_status,
      (SELECT s.status FROM settlements s
        WHERE s.partner_id = COALESCE(c.partner_id, p.partner_id)
        AND s.month = substr(a.date,1,7) LIMIT 1) AS settlement_status
    FROM appointments a
    LEFT JOIN clients c ON c.id = a.client_id
    LEFT JOIN service_plans p ON p.id = a.plan_id
    LEFT JOIN partners pt ON pt.id = c.partner_id
    LEFT JOIN partners pp ON pp.id = p.partner_id
    LEFT JOIN plan_topics t ON t.id = a.topic_id
    WHERE a.counselor_id = ? AND substr(a.date,1,7) = ? AND a.status IN ('done','no_show')
    ORDER BY a.date, a.start_time`).all(Number(counselorId) || 0, month);

  const sessions = rows.map(r => {
    const q = resolveFee({ plan_id: r.plan_id, topic_id: r.topic_id, counselor_id: Number(counselorId) || 0,
      fee_override: r.fee, client_id: r.client_id });
    // 未到只收部分費用：自付、方案給付、場地費與報酬都按同一比例縮放，各項才一致
    const rate = r.status === 'no_show' ? noShowCharge(r.fee).rate : 1;
    const self_pay = Math.round((r.fee || 0) * rate);
    const subsidy = Math.round((r.subsidy_amount || 0) * rate);
    const venue = Math.round((q.venue_fee || 0) * rate);
    const share = Math.round((r.counselor_share || q.counselor_share) * rate);
    const f = fundingState(r);
    return { ...r, self_pay, subsidy, venue, share, gross: self_pay + subsidy,
      funding_channel: f.channel, funding_status: f.status, settled: f.settled };
  });

  // 團體：報酬原本只算一對一晤談，帶了一整期團體卻一毛都不進報酬單。
  // 已結束（點完名）的場次，依團體上設定的每場報酬計入帶領者與協同帶領者。
  // 團體費用是按人向個案收的，心理師拿的是帶領費，與那些收費單無關，
  // 所以撥款狀態一律視為已確定，不會卡在「機構還沒撥款」而被排除。
  return sessions.concat(groupMonthSessions(counselorId, month));
}

function groupMonthSessions(counselorId, month) {
  const id = Number(counselorId) || 0;
  return db.prepare(`SELECT s.id, s.date, s.start_time, s.end_time, s.session_no,
      g.id AS group_id, g.name AS group_name, g.counselor_id, g.co_counselor_id,
      g.lead_fee, g.co_lead_fee, g.lead_fee_mode, g.co_lead_fee_mode, g.fee_per_session,
      (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id AND m.status = 'active') AS member_count,
      -- 實際出席人數：收入要照實際到場的人算，不是照報名人數
      (SELECT COUNT(*) FROM group_attendance a WHERE a.session_id = s.id AND a.attended = 1) AS present,
      -- 向個案收的錢：以這場開出、未作廢的收費單為準（合作單位付費的個案不另開單）
      (SELECT COALESCE(SUM(i.amount),0) FROM invoices i
        WHERE i.group_session_id = s.id AND i.status != 'void') AS invoiced,
      (SELECT COALESCE(SUM(i.amount),0) FROM invoices i
        WHERE i.group_session_id = s.id AND i.status = 'paid') AS invoiced_paid,
      -- 合作單位付費的出席者：沒有個人收費單，那份錢走單位請款
      (SELECT COUNT(*) FROM group_attendance a JOIN clients c ON c.id = a.client_id
        WHERE a.session_id = s.id AND a.attended = 1 AND c.partner_id IS NOT NULL) AS partner_present
    FROM group_sessions s JOIN groups g ON g.id = s.group_id
    WHERE s.status = 'done' AND substr(s.date,1,7) = ?
      AND (g.counselor_id = ? OR g.co_counselor_id = ?)
    ORDER BY s.date, s.start_time`).all(month, id, id)
    .map(r => {
      const isCo = r.co_counselor_id === id && r.counselor_id !== id;
      // 帶領費兩種算法：一場固定，或按實際出席人數乘。按人頭時有人請假那一場就少算
      // 一份 —— 所內的拆法是「少一個人少 300」，固定金額表達不出來。
      const amount = Number(isCo ? r.co_lead_fee : r.lead_fee) || 0;
      const mode = (isCo ? r.co_lead_fee_mode : r.lead_fee_mode) || 'session';
      const share = mode === 'head' ? amount * (Number(r.present) || 0) : amount;
      // 團體這一場替所方收進多少：個案自付（已開單的部分）＋ 合作單位那邊該請的款。
      // 原本這幾欄一律給 0，結果「心理師收支」看不到團體的收入 ——
      // 所方一期團體收了好幾萬，報表上卻像完全沒發生過。
      // 收入只掛在帶領者身上。協同帶領者那一列若也帶同一筆收入，全所合計會把
      // 這場的錢算兩次（實測：十一月各心理師加總 40,000，實際收費單只有 36,000）。
      // 協同的那一列只呈現他自己的帶領費。
      const self_pay = isCo ? 0 : (Number(r.invoiced) || 0);
      const subsidy = isCo ? 0 : (Number(r.partner_present) || 0) * (Number(r.fee_per_session) || 0);
      return {
        id: r.id, group_session: true, group_id: r.group_id,
        date: r.date, start_time: r.start_time, end_time: r.end_time,
        status: 'done', plan_id: null, topic_id: null, client_id: null,
        client_code: '', client_name: `團體 ${r.group_name}（第 ${r.session_no} 場，出席 ${r.present}/${r.member_count} 人）`,
        plan_name: `團體：${r.group_name}`, plan_kind: 'group',
        topic_name: isCo ? '協同帶領' : '帶領',
        fee: self_pay, subsidy_amount: subsidy,
        self_pay, subsidy, venue: 0, gross: self_pay + subsidy,
        counselor_share: share, share,
        present: r.present, member_count: r.member_count,
        // 報酬單與明細要講得出「這個數字怎麼來的」，不然按人頭時每場金額都不一樣
        share_basis: mode === 'head' ? `${amount} × 出席 ${r.present} 人` : '每場固定',
        partner_name: '', invoice_status: '', settlement_status: '',
        funding_channel: 'group', funding_status: 'none',
        // 帶領費由所方直接給付，不等補助單位撥款；收款與否不影響這筆報酬
        settled: true
      };
    })
    // 沒設帶領費、又沒有任何收入的場次就不必列（整列都是 0，只會把報表撐長）
    .filter(r => r.share > 0 || r.gross > 0);
}

// 方案別彙總（心理師本人看的版本：重點在自己的報酬，所方淨收仍列出以便對帳）
function sumByPlan(rows) {
  const map = new Map();
  for (const r of rows) {
    // 團體沒有 plan_id，若一律歸到 key 0，所有團體與「未指定方案」的晤談會被併成
    // 同一行，名稱還是取第一筆的 —— 報表上看起來像只帶了一個團體。各團體自成一列。
    const key = r.group_session ? `group:${r.group_id}` : (r.plan_id || 0);
    if (!map.has(key)) {
      map.set(key, { plan_id: r.plan_id, plan_name: r.plan_name || '未指定方案', plan_kind: r.plan_kind || '',
        sessions: 0, no_shows: 0, gross: 0, subsidy: 0, self_pay: 0, venue: 0, share: 0,
        settled_share: 0, unsettled_share: 0 });
    }
    const p = map.get(key);
    if (r.status === 'no_show') p.no_shows++; else p.sessions++;
    p.gross += r.gross; p.subsidy += r.subsidy; p.self_pay += r.self_pay;
    p.venue += r.venue; p.share += r.share;
    if (r.settled) p.settled_share += r.share; else p.unsettled_share += r.share;
  }
  return [...map.values()].sort((a, b) => b.share - a.share);
}

function sumTotals(rows) {
  const t = { sessions: 0, no_shows: 0, gross: 0, subsidy: 0, self_pay: 0, venue: 0, share: 0,
    settled_share: 0, unsettled_share: 0, unsettled_sessions: 0 };
  for (const r of rows) {
    if (r.status === 'no_show') t.no_shows++; else t.sessions++;
    t.gross += r.gross; t.subsidy += r.subsidy; t.self_pay += r.self_pay;
    t.venue += r.venue; t.share += r.share;
    if (r.settled) t.settled_share += r.share;
    else { t.unsettled_share += r.share; t.unsettled_sessions++; }
  }
  return t;
}

module.exports = {
  defaultSessionMinutes, sessionMinutes, endTime,
  COUNTED_STATUSES, getPlan, getTopic, getRate, parseOptions, resolveFee, resolveAssignType, shareOf,
  clientUsage, clientUsageAll, counselorLoad, nextWeekHint, weekRange, checkBooking, pickRoom, noShowCharge,
  earliestBookableDate, bookingCutoffReason,
  fundingState, counselorMonthSessions, groupMonthSessions, sumByPlan, sumTotals
};
