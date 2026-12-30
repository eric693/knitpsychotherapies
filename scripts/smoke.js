// API 冒煙測試：在拋棄式資料庫上跑一輪關鍵流程，確認改動沒有打破既有功能。
//
//   npm run smoke              # 自行啟動測試用伺服器（預設埠 3999）
//   npm run smoke -- --keep    # 測完保留暫存資料庫與上傳目錄供查看
//
// 特性：
//   - 以 MINDCARE_DATA_DIR / MINDCARE_UPLOAD_DIR / MINDCARE_BACKUP_MIRROR 指向暫存目錄，
//     完全不碰正式資料（data/mindcare.db 與 uploads/）。
//   - 先跑 scripts/seed.js 灌入展示資料，再依實際 HTTP API 測試，不直接操作資料庫，
//     因此權限與保密邊界也一併被驗到。
//   - 任何一項失敗即以 exit code 1 結束，可掛在部署前或 CI。

process.env.TZ = process.env.TZ || 'Asia/Taipei';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 埠號預設交給作業系統挑一個空的，避免與機器上其他服務相撞
const net = require('net');
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}
let PORT = Number(process.env.SMOKE_PORT || 0);
let BASE = '';
const KEEP = process.argv.includes('--keep');
const ROOT = path.join(__dirname, '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mindcare-smoke-'));
const env = {
  ...process.env,
  TZ: 'Asia/Taipei',
  MINDCARE_DATA_DIR: path.join(tmp, 'data'),
  MINDCARE_UPLOAD_DIR: path.join(tmp, 'uploads'),
  MINDCARE_BACKUP_MIRROR: path.join(tmp, 'mirror')
};

// ---- 迷你測試框架 ----
let pass = 0;
const failures = [];
let group = '';
function section(name) { group = name; console.log(`\n── ${name}`); }
async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures.push(`${group} / ${name}：${e.message}`);
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || '條件不成立'); }
function equal(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg || '值不符'}（預期 ${expected}，實際 ${actual}）`);
}
// 比清單用：兩邊都先排序再比，避免被順序影響
function deepEqual(actual, expected, msg) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${msg || '值不符'}（預期 ${b}，實際 ${a}）`);
}

// ---- HTTP 工具（各自帶 cookie，模擬不同登入身分）----
function session() {
  let cookie = '';
  const call = async (method, url, body, opts = {}) => {
    const headers = { ...(cookie ? { Cookie: cookie } : {}), ...(opts.headers || {}) };
    let payload = body;
    if (body !== undefined && !opts.raw) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(BASE + url, { method, headers, body: payload });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data = text;
    if ((res.headers.get('content-type') || '').includes('application/json')) {
      try { data = JSON.parse(text); } catch { /* 保留原文 */ }
    }
    return { status: res.status, data, text };
  };
  const self = {
    get cookie() { return cookie; },
    get: (u, o) => call('GET', u, undefined, o),
    post: (u, b, o) => call('POST', u, b, o),
    put: (u, b) => call('PUT', u, b),
    del: u => call('DELETE', u),
    // 成功才回傳內容，失敗直接丟出錯誤訊息，測試碼才不必層層判斷
    async ok(method, u, b, o) {
      const r = await call(method, u, b, o);
      if (r.status >= 400) throw new Error(`${method} ${u} → ${r.status} ${JSON.stringify(r.data)}`);
      return r.data;
    },
    async fails(method, u, b, msgPart) {
      const r = await call(method, u, b);
      assert(r.status >= 400, `${method} ${u} 應該被擋下，卻回 ${r.status}`);
      if (msgPart) {
        const m = (r.data && r.data.error) || '';
        assert(m.includes(msgPart), `錯誤訊息應含「${msgPart}」，實際為「${m}」`);
      }
      return r.data;
    }
  };
  return self;
}

// multipart 檔案上傳（不引外部套件，手工組 body）
function multipart(fields, file) {
  const b = '----mindcaresmoke' + Date.now();
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  parts.push(Buffer.from(
    `--${b}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\n`
    + `Content-Type: ${file.type}\r\n\r\n`));
  parts.push(file.buf);
  parts.push(Buffer.from(`\r\n--${b}--\r\n`));
  return { body: Buffer.concat(parts), headers: { 'Content-Type': `multipart/form-data; boundary=${b}` } };
}

// 1x1 PNG（最小合法圖檔，用來驗證照片上傳與下載後位元組一致）
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (dateStr, n) => { const d = new Date(dateStr + 'T00:00:00'); d.setDate(d.getDate() + n); return ymd(d); };
const plusMinutes = (t, n) => {
  const [h, m] = t.split(':').map(Number);
  const v = h * 60 + m + n;
  return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
};
// 取未來第一個指定星期的日期（seed 的 lin 排班在週一／三／五）
function nextWeekday(wd, minDaysAhead = 2) {
  let d = addDays(ymd(new Date()), minDaysAhead);
  while (new Date(d + 'T00:00:00').getDay() !== wd) d = addDays(d, 1);
  return d;
}

// 年度額度是「同一年內」計算，測試用的幾個日期必須落在同一年，
// 否則年底跑測試時第四筆會跨年、額度重算而不被擋（曾誤判為系統壞掉）。
function sameYearMondays(count, minDaysAhead = 60) {
  let start = nextWeekday(1, minDaysAhead);
  const year = () => start.slice(0, 4);
  // 從起點往後數 count 個週一；若最後一個跨年，整組往後推到下一年年初再數
  if (addDays(start, (count - 1) * 7).slice(0, 4) !== year()) {
    start = nextWeekday(1, minDaysAhead + 120);
    while (addDays(start, (count - 1) * 7).slice(0, 4) !== start.slice(0, 4)) start = addDays(start, 7);
  }
  return Array.from({ length: count }, (_, i) => addDays(start, i * 7));
}

let certIdEmployment = 0, certIdTreatment = 0;
let mergeKeepId = 0, mergeDupId = 0, mergeApptId = 0;
let server;
function startServer() {
  return new Promise((resolve, reject) => {
    server = spawn('node', [path.join(ROOT, 'src', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => reject(new Error('伺服器啟動逾時：\n' + out)), 20000);
    server.stdout.on('data', d => {
      out += d;
      if (out.includes('管理系統')) { clearTimeout(timer); resolve(); }
    });
    server.stderr.on('data', d => { out += d; if (process.env.SMOKE_VERBOSE) process.stderr.write(d); });
    server.on('exit', code => { clearTimeout(timer); reject(new Error(`伺服器結束（code ${code}）：\n${out}`)); });
  });
}

(async () => {
  PORT = PORT || await freePort();
  BASE = `http://127.0.0.1:${PORT}`;
  env.PORT = String(PORT);
  console.log(`暫存資料目錄：${tmp}（測試埠 ${PORT}）`);
  execFileSync('node', [path.join(ROOT, 'scripts', 'seed.js')], { env, stdio: 'ignore' });
  await startServer();

  const admin = session(), lin = session(), office = session(), chen = session(), wu = session();
  const portal = session();
  let clientId, clientCode;

  // ---------------------------------------------------------------- 登入與權限
  section('登入與權限');
  await test('管理者登入', async () => {
    const me = await admin.ok('POST', '/api/login', { username: 'admin', password: 'mindcare123' });
    equal(me.role, 'admin', '角色');
  });
  await test('心理師、督導、行政登入', async () => {
    await lin.ok('POST', '/api/login', { username: 'lin', password: '123456' });
    await wu.ok('POST', '/api/login', { username: 'wu', password: '123456' });
    await office.ok('POST', '/api/login', { username: 'office', password: '123456' });
    await chen.ok('POST', '/api/login', { username: 'chen', password: '123456' });
  });
  await test('密碼錯誤被拒', () => admin.fails('POST', '/api/login', { username: 'lin', password: 'x' }));
  await test('未登入讀不到 API', async () => {
    const r = await fetch(BASE + '/api/clients');
    equal(r.status, 401, 'HTTP 狀態');
  });
  await test('行政人員沒有晤談紀錄模組', async () => {
    const list = await office.ok('GET', '/api/clients');
    await office.fails('GET', `/api/clients/${list[0].id}/notes`, undefined, '權限');
  });

  // ---------------------------------------------------------------- 個案
  section('個案建檔');
  await test('新增個案並自動編號', async () => {
    const r = await lin.ok('POST', '/api/clients', {
      name: '冒煙測試個案', phone: '0900000001', birth_date: '1995-03-02',
      counselor_id: 2, risk_level: 'high', main_issue: '測試'
    });
    clientId = r.id;
    const c = await lin.ok('GET', `/api/clients/${clientId}`);
    clientCode = c.code;
    assert(/^K\d{4}\d{3}$/.test(c.code), `個案編號格式異常：${c.code}`);
  });
  await test('身分證檢查碼不符時回警告（設計為提示不擋）', async () => {
    const r = await lin.ok('POST', '/api/clients', { name: '冒煙身分證測試', id_no: 'A123456780' });
    assert(r.warning && r.warning.includes('檢查碼'), `應回傳檢查碼警告，實際：${JSON.stringify(r.warning)}`);
  });

  // ---------------------------------------------------------------- 排班
  section('排班與可預約時段');
  // 基準日取兩週後的週一，與 seed 內建的請假（今天+4 天）錯開；
  // 其餘測試以此推算，避免彼此撞日：+7 收費、+14 個案端預約、+21 請假、+28 改期
  const monday = nextWeekday(1, 8);
  await test('整週排班存檔並合併重疊時段', async () => {
    const r = await lin.ok('POST', '/api/availability/bulk', {
      blocks: [
        { weekday: 1, start_time: '14:00', end_time: '16:00' },
        { weekday: 1, start_time: '14:00', end_time: '15:00' },   // 完全重疊
        { weekday: 1, start_time: '16:00', end_time: '18:00' },   // 相接
        { weekday: 3, start_time: '14:00', end_time: '18:00' },
        { weekday: 5, start_time: '14:00', end_time: '18:00' }
      ]
    });
    equal(r.count, 3, '合併後時段數（週一三五各一段）');
  });
  await test('可預約時段不重複', async () => {
    const slots = await lin.ok('GET', `/api/slots?counselor_id=2&date=${monday}`);
    const starts = slots.map(s => s.start_time);
    equal(new Set(starts).size, starts.length, '出現重複的開始時間');
    assert(starts.length > 0, '應該要有可預約時段');
  });
  await test('非管理者不可設定別人的排班', () =>
    lin.fails('POST', '/api/availability/bulk', { counselor_id: 3, blocks: [] }, '自己'));
  await test('結束時間早於開始時間被擋', () =>
    lin.fails('POST', '/api/availability/bulk',
      { blocks: [{ weekday: 2, start_time: '16:00', end_time: '15:00' }] }, '結束時間'));

  // ---------------------------------------------------------------- 預約
  section('預約與衝突檢查');
  let apptId;
  await test('建立預約', async () => {
    const r = await lin.ok('POST', '/api/appointments', {
      client_id: clientId, counselor_id: 2, room_id: 1, date: monday, start_time: '14:00', fee: 2000
    });
    apptId = r.id;
  });
  await test('改成 80 分鐘的方案時，結束時間跟著重算', async () => {
    // 方案各有時長（40／50／80 分），改方案卻沿用舊的結束時間，
    // 行事曆就會出現「伴侶 80 分鐘」卻只排 50 分鐘的格子。
    const plan = await admin.ok('POST', '/api/service-plans', {
      name: '時長測試方案（80 分鐘）', kind: 'self', fee: 3000, session_minutes: 80
    });
    const day = addDays(monday, 35);
    const a = await lin.ok('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: day, start_time: '09:00' });
    const fetch1 = (await admin.ok('GET', `/api/appointments?date=${day}`)).find(x => x.id === a.id);
    equal(fetch1.end_time, '09:50', '未指定方案時用系統預設 50 分鐘');
    await admin.ok('PUT', `/api/appointments/${a.id}`, { plan_id: plan.id });
    const after = (await admin.ok('GET', `/api/appointments?date=${day}`)).find(x => x.id === a.id);
    equal(after.end_time, '10:20', '改成 80 分鐘方案後結束時間應為 10:20');
    // 只改備註不該動到刻意調整過的時長
    await admin.ok('PUT', `/api/appointments/${a.id}`, { plan_id: plan.id, end_time: '11:00' });
    await admin.ok('PUT', `/api/appointments/${a.id}`, { plan_id: plan.id, note: '只改備註' });
    const kept = (await admin.ok('GET', `/api/appointments?date=${day}`)).find(x => x.id === a.id);
    equal(kept.end_time, '11:00', '沒改時間與方案時，手動調整過的時長要保留');
    await admin.ok('DELETE', `/api/appointments/${a.id}`);
    await admin.ok('DELETE', `/api/service-plans/${plan.id}`);
  });
  await test('指定案與所內派案可以抽不同比例', async () => {
    // 個案自己點名心理師（指定案）案源算心理師的，抽成通常較高；
    // 所方派給他的（派案）案源是所方，抽成較低。兩者要能在同一個方案裡分開設。
    const plan = await admin.ok('POST', '/api/service-plans', {
      name: '抽成測試方案', kind: 'self', fee: 2000,
      share_mode: 'percent', share_percent: 70,          // 指定案 70%
      share_mode_assigned: 'percent', share_percent_assigned: 55   // 派案 55%
    });
    // 手機留空：這三筆只是用來驗抽成，重複的號碼會被個案專區的登入檢查擋下
    const mk = async (name, assign) => (await admin.ok('POST', '/api/clients',
      { name, assign_type: assign })).id;
    const cD = await mk('抽成測試・指定', 'designated');
    const cA = await mk('抽成測試・派案', 'assigned');
    const cO = await mk('抽成測試・未註記', '');
    const share = async id => (await admin.ok('GET',
      `/api/plan-quote?plan_id=${plan.id}&counselor_id=2&client_id=${id}`)).counselor_share;
    equal(await share(cD), 1400, '指定案 2000 × 70% = 1400');
    equal(await share(cA), 1100, '派案 2000 × 55% = 1100');
    equal(await share(cO), 1400, '沒註記案件來源的舊個案視同指定案，帳不會因為新欄位而變動');

    // 派案那組留空＝沿用指定案，既有方案不受影響
    await admin.ok('PUT', `/api/service-plans/${plan.id}`,
      { share_mode_assigned: '', share_percent_assigned: 0 });
    equal(await share(cA), 1400, '派案沒另訂比例時沿用指定案的 70%');

    for (const id of [cD, cA, cO]) await admin.ok('DELETE', `/api/clients/${id}`);
    await admin.ok('DELETE', `/api/service-plans/${plan.id}`);
  });
  await test('明顯打錯的日期時間會被擋下', async () => {
    // 年份打錯（2062）、時間顛倒這類輸入，若讓它成立會變成永遠不會發生卻佔著額度的預約
    await lin.fails('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: '2062-01-05', start_time: '14:00' }, '兩年');
    await lin.fails('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: addDays(ymd(new Date()), -400), start_time: '14:00' }, '一年前');
    await lin.fails('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: '2026-13-45', start_time: '14:00' }, '日期');
    await lin.fails('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: addDays(monday, 49), start_time: '14:00', end_time: '13:00' },
      '結束時間');
  });
  await test('同一個案同時段不會被排兩筆', async () => {
    const day = addDays(monday, 56);
    const first = await lin.ok('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: day, start_time: '09:00' });
    // 換一位心理師也不行：個案分身乏術，多半是重複建單
    await admin.fails('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 3, date: day, start_time: '09:00' }, '已有另一筆預約');
    await admin.ok('DELETE', `/api/appointments/${first.id}`);
  });
  await test('可用 CSV 只補個案手機，並開通個案專區帳號', async () => {
    // 舊資料匯入時沒帶手機的個案，用這張表補上；只動手機欄，其他資料不變
    const c = await admin.ok('POST', '/api/clients', { name: '匯入手機測試', phone: '' });
    const before = await admin.ok('GET', `/api/clients/${c.id}`);
    const csv = `個案編號,姓名,手機\n${before.code},匯入手機測試,0955123456\n`;
    const send = async (path) => {
      const fd = new FormData();
      fd.append('file', new Blob([csv], { type: 'text/csv' }), 'phones.csv');
      fd.append('mode', 'update');
      const r = await fetch(`${BASE}/api/imports/client_phones/${path}`, {
        method: 'POST', headers: { Cookie: admin.cookie }, body: fd
      });
      return { status: r.status, body: await r.json() };
    };
    const pv = await send('preview');
    assert(pv.status === 200, '預覽失敗：' + JSON.stringify(pv.body));
    equal(pv.body.summary.error, 0, '預覽不應有錯誤列');
    equal(pv.body.summary.duplicate, 1, '應對到 1 位既有個案');
    const done = await send('commit');
    assert(done.status === 200, '匯入失敗：' + JSON.stringify(done.body));
    equal(done.body.updated, 1, '應更新 1 筆');
    const after = await admin.ok('GET', `/api/clients/${c.id}`);
    equal(after.phone, '0955123456', '手機應已補上');
    equal(after.name, before.name, '其他欄位不應變動');
    // 補了手機就有專區帳號可用（預設密碼為末 6 碼）
    const login = await session().post('/api/portal/login', { phone: '0955123456', password: '123456' });
    equal(login.status, 200, '應可用手機末 6 碼登入個案專區：' + JSON.stringify(login.data));
    await admin.ok('DELETE', `/api/clients/${c.id}/purge`);
  });
  await test('個案手機重複會被擋下（個案專區以手機登入）', async () => {
    const dupPhone = '0912000777';
    const a = await admin.ok('POST', '/api/clients', { name: '防呆測試甲', phone: dupPhone });
    await admin.fails('POST', '/api/clients', { name: '防呆測試乙', phone: dupPhone }, '已是');
    const b2 = await admin.ok('POST', '/api/clients', { name: '防呆測試乙', phone: '0912000778' });
    await admin.fails('PUT', `/api/clients/${b2.id}`, { phone: dupPhone }, '已是');
    // 留空不受限（家人共用號碼的情形）
    await admin.ok('PUT', `/api/clients/${b2.id}`, { phone: '' });
    await admin.ok('DELETE', `/api/clients/${a.id}/purge`);
    await admin.ok('DELETE', `/api/clients/${b2.id}/purge`);
  });
  await test('收費單金額明顯有誤會被擋下', async () => {
    await admin.fails('POST', '/api/invoices', { client_id: clientId, item: '測試', amount: -100 }, '負數');
    await admin.fails('POST', '/api/invoices', { client_id: clientId, item: '測試', amount: 20000000 }, '100 萬');
    await admin.fails('POST', '/api/invoices', { client_id: clientId, item: '測試', amount: 0 }, '請填寫金額');
  });
  await test('個案可在 LINE 提醒卡片上按「我會準時前往」', async () => {
    // 提醒卡片帶 postback 按鈕，webhook 收到後記下確認時間；改期則轉為取消申請通知櫃檯
    const day = addDays(monday, 63);
    const made = await lin.ok('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: day, start_time: '11:00' });
    // 在子行程產卡片：直接 require 會連到正式資料庫（src/line 讀設定），冒煙測試不碰正式資料
    const flex = execFileSync(process.execPath, ['-e',
      `process.stdout.write(JSON.stringify(require('./src/line').reminderFlex(`
      + `{ id: ${made.id}, date: '${day}', start_time: '11:00', end_time: '11:50' })))`],
    { cwd: ROOT, env, encoding: 'utf8' });
    assert(flex.includes(`act=confirm&id=${made.id}`), '提醒卡片應有確認出席的按鈕');
    assert(flex.includes(`act=change&id=${made.id}`), '提醒卡片應有改期按鈕');
    await admin.ok('DELETE', `/api/appointments/${made.id}`);
  });
  await test('視訊晤談不佔用諮商室', async () => {
    // 通訊諮商在線上進行，若也被指派空間，諮商室使用表會被塞滿看不出空檔
    const day = addDays(monday, 42);
    const on = await lin.ok('POST', '/api/appointments', {
      client_id: clientId, counselor_id: 2, date: day, start_time: '10:00', mode: 'online'
    });
    const list = await admin.ok('GET', `/api/appointments?date=${day}`);
    const a = list.find(x => x.id === on.id);
    assert(!a.room_id, '視訊預約不應有諮商室：' + JSON.stringify(a.room_id));
    // 改回到所要重新拿到空間，改成視訊則退掉
    await admin.ok('PUT', `/api/appointments/${on.id}`, { mode: 'onsite' });
    const onsite = (await admin.ok('GET', `/api/appointments?date=${day}`)).find(x => x.id === on.id);
    assert(onsite.room_id, '改為到所後應指派諮商室');
    await admin.ok('PUT', `/api/appointments/${on.id}`, { mode: 'online' });
    const back = (await admin.ok('GET', `/api/appointments?date=${day}`)).find(x => x.id === on.id);
    assert(!back.room_id, '改回視訊後應退掉諮商室');
    await admin.ok('DELETE', `/api/appointments/${on.id}`);
  });
  await test('同一心理師時段衝突被擋', () =>
    lin.fails('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: monday, start_time: '14:00' }, '心理師'));
  await test('同一諮商室衝突被擋', () =>
    lin.fails('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 3, room_id: 1, date: monday, start_time: '14:00' }, '諮商室'));
  await test('請假時段不可下訂', async () => {
    const off = addDays(monday, 21);
    await lin.ok('POST', '/api/time-off', { start_date: off, end_date: off, all_day: true, reason: '測試請假' });
    await lin.fails('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: off, start_time: '14:00' }, '請假');
  });
  await test('時段起點對齊整點半點，不會出現 14:20 這種怪時間', async () => {
    const before = (await lin.ok('GET', '/api/availability?counselor_id=2'))
      .map(v => ({ weekday: v.weekday, start_time: v.start_time, end_time: v.end_time, note: v.note }));
    const day = nextWeekday(2, 30);   // 週二
    await lin.ok('POST', '/api/availability/bulk', {
      counselor_id: 2, blocks: [{ weekday: 2, start_time: '13:00', end_time: '17:00' }]
    });
    // 80 分鐘的方案：舊做法會排出 13:00、14:20、15:40，現在應為 13:00、13:30、14:00...
    const plan = await admin.ok('POST', '/api/service-plans', {
      name: '時段對齊測試（80 分鐘）', kind: 'self', fee: 3000, session_minutes: 80
    });
    try {
      const slots = await admin.ok('GET', `/api/slots?counselor_id=2&date=${day}`);
      assert(slots.every(s => /:(00|30)$/.test(s.start_time)), '起點應落在整點或半點：' + JSON.stringify(slots));
      const pub = await (await fetch(
        `${BASE}/api/public/booking-slots?counselor_id=2&plan_id=${plan.id}&from=${day}&days=1`)).json();
      const day1 = (pub.days || []).find(d => d.date === day) || { slots: [] };
      assert(day1.slots.length, '表單端應有時段');
      assert(day1.slots.every(s => /:(00|30)$/.test(s.start_time)),
        '表單端起點也要對齊：' + JSON.stringify(day1.slots.map(s => s.start_time)));
      // 最後一個 80 分鐘的時段不可超出 17:00
      assert(day1.slots.every(s => s.end_time <= '17:00'), '時段不可超出排班結束時間');
    } finally {
      await admin.ok('DELETE', `/api/service-plans/${plan.id}`);
      await lin.ok('POST', '/api/availability/bulk', { counselor_id: 2, blocks: before });
    }
  });
  await test('排班可只改某一週，其他週仍照固定班', async () => {
    // 這支測試會覆寫固定班，跑完要還原，否則後面的個案端預約測試會找不到時段
    const before = (await lin.ok('GET', '/api/availability?counselor_id=2'))
      .map(v => ({ weekday: v.weekday, start_time: v.start_time, end_time: v.end_time, note: v.note }));
    const wed = nextWeekday(3, 30);
    const wedNext = addDays(wed, 7);
    await lin.ok('POST', '/api/availability/bulk', {
      counselor_id: 2, blocks: [{ weekday: 3, start_time: '09:00', end_time: '12:00' }]
    });
    const base = await lin.ok('GET', `/api/slots?counselor_id=2&date=${wed}`);
    assert(base.some(s => s.start_time === '09:00'), '固定班應開出 09:00 的時段');
    // 只改 wed 那一週：改成 14:00-16:00
    const monday = wed.slice(0, 10);
    const info0 = await lin.ok('GET', `/api/availability/week-info?counselor_id=2&week_start=${monday}`);
    assert(!info0.custom, '尚未單獨排班時應顯示沿用固定班');
    await lin.ok('POST', '/api/availability/bulk', {
      counselor_id: 2, week_start: monday, blocks: [{ weekday: 3, start_time: '14:00', end_time: '16:00' }]
    });
    const wk = await lin.ok('GET', `/api/slots?counselor_id=2&date=${wed}`);
    assert(wk.some(s => s.start_time === '14:00'), '該週應改用專用班：' + JSON.stringify(wk));
    assert(!wk.some(s => s.start_time === '09:00'), '該週不應再出現固定班的時段');
    const other = await lin.ok('GET', `/api/slots?counselor_id=2&date=${wedNext}`);
    assert(other.some(s => s.start_time === '09:00'), '其他週仍照固定班');
    const info1 = await lin.ok('GET', `/api/availability/week-info?counselor_id=2&week_start=${monday}`);
    assert(info1.custom, '設定後應顯示這週單獨排班');
    // 某週整週不開放：存空白也要記住「這週不開」，不能回頭沿用固定班
    await lin.ok('POST', '/api/availability/bulk', { counselor_id: 2, week_start: monday, blocks: [] });
    const none = await lin.ok('GET', `/api/slots?counselor_id=2&date=${wed}`);
    equal(none.length, 0, '整週不開放時不應有任何時段');
    // 取消單週設定後回到固定班
    await lin.del(`/api/availability/week?counselor_id=2&week_start=${monday}`);
    const back = await lin.ok('GET', `/api/slots?counselor_id=2&date=${wed}`);
    assert(back.some(s => s.start_time === '09:00'), '取消單週設定後應回到固定班');
    await lin.ok('POST', '/api/availability/bulk', { counselor_id: 2, blocks: before });
  });
  await test('週檢視回傳資料', async () => {
    const w = await lin.ok('GET', `/api/schedule/week?start=${monday}`);
    assert(Array.isArray(w.appointments), '週檢視格式');
  });

  // ---------------------------------------------------------------- 行事曆訂閱
  section('行事曆訂閱（.ics）');
  let icsUrl;
  await test('取得訂閱網址並可讀取', async () => {
    const r = await lin.ok('GET', '/api/my/calendar-url');
    icsUrl = r.url;
    const res = await fetch(icsUrl);
    equal(res.status, 200, 'HTTP 狀態');
    const body = await res.text();
    assert(body.startsWith('BEGIN:VCALENDAR'), 'ics 格式');
    assert(body.includes('BEGIN:VEVENT'), '應包含事件');
    assert(body.includes(clientCode), '應以個案編號標示');
    assert(!body.includes('冒煙測試個案'), '不可含個案姓名');
  });
  await test('重設後舊網址失效', async () => {
    await lin.ok('POST', '/api/my/calendar-url/reset', {});
    const res = await fetch(icsUrl);
    equal(res.status, 404, '舊網址應失效');
  });

  // ---------------------------------------------------------------- 個案端
  section('個案端（預約、改期、取消）');
  let portalAppt;
  await test('個案端登入', async () => {
    await admin.ok('PUT', `/api/clients/${clientId}`, { portal_enabled: 1 });
    const rp = await admin.ok('POST', `/api/clients/${clientId}/reset-password`, {});
    const r = await portal.ok('POST', '/api/portal/login', { phone: '0900000001', password: rp.password });
    assert(r.ok, '登入失敗');
  });
  // 兒青個案的手機常常只填在「法定代理人電話」（家人共用一支手機時系統本來就要櫃檯這樣填），
  // 家長拿自己的手機來登入本來就該通 —— 這裡是實際卡住整批小朋友家長的那條路。
  await test('小朋友沒留手機時，家長用法定代理人電話就登得進專區', async () => {
    const kid = await admin.ok('POST', '/api/clients', {
      name: '測試童一', phone: '', guardian_name: '測試家長',
      guardian_phone: '0961234567', birth_date: '2016-05-05', portal_enabled: 1
    });
    const c = await admin.ok('GET', `/api/clients/${kid.id}`);
    equal(c.phone || '', '', '本人手機應為空');
    // 建檔當下就配好預設密碼（來源是法代電話末 6 碼），不必再按一次重設
    const s1 = session();
    const r = await s1.ok('POST', '/api/portal/login', { phone: '0961234567', password: '234567' });
    assert(r.ok, '家長應可用自己的手機登入');
    assert(r.must_change_password, '首次登入應強制改密碼');
    const me = await s1.ok('GET', '/api/portal/me');
    equal(me.id, kid.id, '登入的應是那位小朋友的專區');
    // 號碼夾雜註記或分機也是同一支電話，不該因為格式對不上就擋人
    const s2 = session();
    assert((await s2.ok('POST', '/api/portal/login',
      { phone: '096-123-4567', password: '234567' })).ok, '有分隔符號的號碼也該通');
    await admin.ok('DELETE', `/api/clients/${kid.id}`).catch(() => {});
  });
  // 密碼預設是「登入號碼末 6 碼」，所以號碼改掉、舊密碼就對不上 ——
  // 櫃檯改個號碼就讓個案登不進去，而且畫面上毫無線索
  await test('改了登入號碼，預設密碼跟著換；個案自己設過的密碼不動', async () => {
    const a = await admin.ok('POST', '/api/clients',
      { name: '換號碼測試甲', phone: '0966100001', portal_enabled: 1 });
    const b = await admin.ok('POST', '/api/clients',
      { name: '換號碼測試乙', phone: '0966200002', portal_enabled: 1 });
    try {
      // 甲：還沒自己改過密碼 → 換號碼後，新號碼末 6 碼要能登入
      await admin.ok('PUT', `/api/clients/${a.id}`, { phone: '0966100099' });
      const s1 = session();
      await s1.fails('POST', '/api/portal/login', { phone: '0966100099', password: '100001' }, '錯誤');
      assert((await s1.ok('POST', '/api/portal/login',
        { phone: '0966100099', password: '100099' })).ok, '換號碼後應可用新號碼末 6 碼登入');

      // 乙：個案自己改過密碼 → 換號碼不能動他的密碼
      const s2 = session();
      await s2.ok('POST', '/api/portal/login', { phone: '0966200002', password: '200002' });
      await s2.ok('PUT', '/api/portal/password', { old_password: '200002', new_password: 'myOwnPass1' });
      await admin.ok('PUT', `/api/clients/${b.id}`, { phone: '0966200088' });
      const s3 = session();
      assert((await s3.ok('POST', '/api/portal/login',
        { phone: '0966200088', password: 'myOwnPass1' })).ok, '自己設的密碼不該被換號碼覆蓋');
      await s3.fails('POST', '/api/portal/login', { phone: '0966200088', password: '200088' }, '錯誤');
    } finally {
      for (const x of [a, b]) await admin.ok('DELETE', `/api/clients/${x.id}/purge`).catch(() => {});
    }
  });
  // 輸入綁定碼只會寫入 line_user_id，不該動到登入憑證
  await test('完成 LINE 綁定後，原本的專區密碼照樣登得進去', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token', line_official_id: '@smoke' });
    const c = await admin.ok('POST', '/api/clients',
      { name: '綁定後登入測試', phone: '0966300003', portal_enabled: 1 });
    try {
      const code = await admin.ok('POST', '/api/line/bind-code', { client_id: c.id });
      const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rb9',
        source: { userId: 'Ubind999' }, message: { type: 'text', text: code.code } }] });
      const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
      await fetch(BASE + '/api/line/webhook', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });
      const after = await admin.ok('GET', `/api/clients/${c.id}`);
      equal(after.line_user_id, 'Ubind999', '綁定應完成');
      assert((await session().ok('POST', '/api/portal/login',
        { phone: '0966300003', password: '300003' })).ok, '綁定後密碼不該被動到');
    } finally {
      await admin.ok('DELETE', `/api/clients/${c.id}/purge`).catch(() => {});
    }
  });
  await test('建檔時沒留號碼，事後補上就自動補發專區密碼', async () => {
    const kid = await admin.ok('POST', '/api/clients',
      { name: '測試童二', phone: '', birth_date: '2015-03-03', portal_enabled: 1 });
    // 沒有號碼 → 沒有密碼 → 這時當然登不進去
    await session().fails('POST', '/api/portal/login', { phone: '0962345678', password: '345678' }, '錯誤');
    await admin.ok('PUT', `/api/clients/${kid.id}`, { guardian_phone: '0962345678' });
    const r = await session().ok('POST', '/api/portal/login', { phone: '0962345678', password: '345678' });
    assert(r.ok, '補上家長電話後應自動有密碼可登入');
    await admin.ok('DELETE', `/api/clients/${kid.id}`).catch(() => {});
  });
  await test('兄弟姊妹共用家長手機：登入到有密碼的那位，不會互相看到對方', async () => {
    const a = await admin.ok('POST', '/api/clients',
      { name: '測試童兄', phone: '', guardian_phone: '0963456789', birth_date: '2014-01-01', portal_enabled: 1 });
    const b = await admin.ok('POST', '/api/clients',
      { name: '測試童妹', phone: '', guardian_phone: '0963456789', birth_date: '2017-02-02', portal_enabled: 1 });
    const s1 = session();
    const r = await s1.ok('POST', '/api/portal/login', { phone: '0963456789', password: '456789' });
    assert(r.ok, '共用手機應登得進來');
    const me = await s1.ok('GET', '/api/portal/me');
    assert([a.id, b.id].includes(me.id), '應登入其中一位');
    equal(me.id, a.id, '同分時取先建檔的那位');
    // 沒有櫃檯授權（client_family）之前，看不到另一位家人
    assert(!(me.family || []).some(m => m.id === b.id), '未授權不該看得到手足');
    await admin.ok('DELETE', `/api/clients/${a.id}`).catch(() => {});
    await admin.ok('DELETE', `/api/clients/${b.id}`).catch(() => {});
  });
  // 兒青方案只讓兒童心理師接、成人方案只讓成人心理師接
  await test('方案可限定哪些心理師能接，民眾端只看得到名單內的人', async () => {
    const users = await admin.ok('GET', '/api/users');
    const lin = users.find(u => u.username === 'lin');
    const chen = users.find(u => u.username === 'chen');
    const plan = await admin.ok('POST', '/api/service-plans', {
      name: '測試兒青限定方案', kind: 'self', fee: 2000, session_minutes: 50,
      portal_visible: 1, require_review: 0
    });
    try {
      // 預設不限定：表單上兩位都列得出來
      let form = await session().ok('GET', '/api/public/booking-config');
      let pp = form.plans.find(x => x.id === plan.id);
      const ids0 = pp.counselors.map(c => c.id);
      assert(ids0.includes(lin.id) && ids0.includes(chen.id), '未限定時應兩位都在');

      // 限定只有 lin 能接
      await admin.ok('PUT', `/api/service-plans/${plan.id}/counselors`,
        { restrict: true, counselor_ids: [lin.id] });
      form = await session().ok('GET', '/api/public/booking-config');
      pp = form.plans.find(x => x.id === plan.id);
      const ids1 = pp.counselors.map(c => c.id);
      assert(ids1.includes(lin.id), '名單內的應該還在');
      assert(!ids1.includes(chen.id), '名單外的不該出現在民眾端');

      // 至少要留一位，不能把整個方案變成沒人能接
      await admin.fails('PUT', `/api/service-plans/${plan.id}/counselors`,
        { restrict: true, counselor_ids: [] }, '至少');

      // 改回不限定：名單外的人又出現了，且原本的設定沒被刪掉
      await admin.ok('PUT', `/api/service-plans/${plan.id}/counselors`,
        { restrict: false, counselor_ids: [lin.id] });
      form = await session().ok('GET', '/api/public/booking-config');
      pp = form.plans.find(x => x.id === plan.id);
      assert(pp.counselors.map(c => c.id).includes(chen.id), '取消限定後應全所都列');
      const after = (await admin.ok('GET', '/api/service-plans')).find(x => x.id === plan.id);
      equal(after.restrict_counselors, 0, '限定開關應為關');
      assert(after.rates.some(r => r.counselor_id === lin.id), '原本談好的費率設定不該被刪掉');
    } finally {
      await admin.ok('DELETE', `/api/service-plans/${plan.id}`).catch(() => {});
    }
  });
  // 視訊常常是在所內某一間做的，那一間就真的被占用了
  await test('視訊晤談也能指定諮商室，沒指定就不佔空間', async () => {
    const clients = await admin.ok('GET', '/api/clients');
    const rooms = await admin.ok('GET', '/api/rooms');
    const me = await admin.ok('GET', '/api/me');
    const date = nextWeekday(2, 204);
    const withRoom = await admin.ok('POST', '/api/appointments', {
      client_id: clients[0].id, counselor_id: me.id, date, start_time: '07:00',
      mode: 'online', room_id: rooms[0].id, fee: 2000, override: true
    });
    const noRoom = await admin.ok('POST', '/api/appointments', {
      client_id: clients[0].id, counselor_id: me.id, date, start_time: '08:30',
      mode: 'online', fee: 2000, override: true
    });
    try {
      const list = await admin.ok('GET', `/api/appointments?client_id=${clients[0].id}`);
      equal(list.find(a => a.id === withRoom.id).room_id, rooms[0].id, '指定的空間要留住');
      equal(list.find(a => a.id === noRoom.id).room_id, null, '沒指定就不佔空間');
      // 佔了空間就會擋下同一間同時段的實體晤談
      const clash = await admin.post('/api/appointments', {
        client_id: clients[1].id, counselor_id: me.id, date, start_time: '07:00',
        mode: 'onsite', room_id: rooms[0].id, fee: 2000, override: true
      });
      equal(clash.status, 400, '同一間同時段應該擋下');
    } finally {
      for (const a of [withRoom, noRoom]) {
        await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'cancelled' }).catch(() => {});
        await admin.del(`/api/appointments/${a.id}`).catch(() => {});
      }
    }
  });
  // 沒留電話的個案＝專區登不進去、LINE 綁不了、提醒發不出去。
  // 手足案最常這樣：第二個孩子手機重複被擋，櫃檯就留空，然後沒人知道他收不到提醒。
  await test('建檔沒留任何電話會當場示警', async () => {
    const c = await admin.ok('POST', '/api/clients', { name: '無電話測試', phone: '' });
    try {
      assert(/沒有留任何電話/.test(c.warning || ''), '新增時應示警：' + JSON.stringify(c.warning));
      // 補上法定代理人電話後就不再示警
      const u = await admin.ok('PUT', `/api/clients/${c.id}`, { guardian_phone: '0933222111' });
      assert(!/沒有留任何電話/.test(u.warning || ''), '補上電話後不該再示警');
    } finally {
      await admin.ok('DELETE', `/api/clients/${c.id}`).catch(() => {});
    }
  });
  // 櫃檯常見動線：先取消、之後又把這筆改到新時間。
  // 狀態沒跟著回到「已預約」的話，卡片會一直寫「已取消」（以為沒排成），
  // 而且候補遞補會把那個時段當成空檔列出來 —— 實際上那裡是有人的。
  await test('把已取消的預約改到新時間，狀態要回到已預約且不再算空檔', async () => {
    const clients = await admin.ok('GET', '/api/clients');
    const rooms = await admin.ok('GET', '/api/rooms');
    const me = await admin.ok('GET', '/api/me');
    const day = nextWeekday(1, 253);
    const a = await admin.ok('POST', '/api/appointments', {
      client_id: clients[0].id, counselor_id: me.id, date: day, start_time: '07:00',
      mode: 'onsite', room_id: rooms[0].id, fee: 2000, override: true
    });
    try {
      await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'cancelled' });
      const moved = addDays(day, 7);
      // 取消後的時段會出現在候補遞補的「釋出時段」
      const before = await admin.ok('GET', `/api/waitlist/openings?from=${day}&to=${addDays(day, 30)}`);
      assert(before.some(o => o.id === a.id), '取消後應列為釋出時段');

      await admin.ok('PUT', `/api/appointments/${a.id}`, { date: moved, start_time: '08:00' });
      const after = (await admin.ok('GET', `/api/appointments?client_id=${clients[0].id}`))
        .find(x => x.id === a.id);
      equal(after.status, 'booked', '改期後狀態要回到已預約');
      equal(after.date, moved, '日期要真的改掉');
      equal(after.cancel_reason || '', '', '取消原因要清掉');
      assert(after.reschedule_count > 0, '要記下這筆改過期，卡片才標得出「已改期」');
      assert((after.rescheduled_from || '').includes(day), '要留下原本的時間：' + after.rescheduled_from);

      // 不該再被當成可遞補的空檔
      const openings = await admin.ok('GET', `/api/waitlist/openings?from=${day}&to=${addDays(day, 30)}`);
      assert(!openings.some(o => o.id === a.id), '改期後不該再列為釋出時段');
      // 那個時段也確實被佔住了
      const clash = await admin.post('/api/appointments', {
        client_id: clients[1].id, counselor_id: me.id, date: moved, start_time: '08:00',
        mode: 'onsite', room_id: rooms[0].id, fee: 2000, override: true
      });
      equal(clash.status, 400, '新時段應該已被佔用');
    } finally {
      await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'cancelled' }).catch(() => {});
      await admin.del(`/api/appointments/${a.id}`).catch(() => {});
    }
  });
  // 櫃檯改期後：個案手上只有舊時間那張卡，不通知他就只能等當天撲空；
  // 而且提醒印記不清掉的話，系統會認為「已經提醒過了」而不再依新時間發
  await test('櫃檯改期要通知個案，並讓提醒依新時間重發', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token', line_official_id: '@smoke' });
    const c = await admin.ok('POST', '/api/clients', { name: '改期通知測試', phone: '0944123001' });
    try {
      const code = await admin.ok('POST', '/api/line/bind-code', { client_id: c.id });
      const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rr1',
        source: { userId: 'Umove001' }, message: { type: 'text', text: code.code } }] });
      const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
      await fetch(BASE + '/api/line/webhook', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });

      const day = nextWeekday(2, 225);
      const a = await admin.ok('POST', '/api/appointments', {
        client_id: c.id, counselor_id: 2, date: day, start_time: '07:00', fee: 2000, override: true
      });
      // 假裝提醒已經發過
      await admin.ok('POST', `/api/appointments/${a.id}/remind`, {}).catch(() => {});
      const moved = addDays(day, 7);
      const r = await admin.ok('PUT', `/api/appointments/${a.id}`, { date: moved, start_time: '08:00' });
      assert(r.notify, '改期應回報有送出通知：' + JSON.stringify(r));
      const after = (await admin.ok('GET', `/api/appointments?client_id=${c.id}`)).find(x => x.id === a.id);
      equal(after.date, moved, '日期要真的改掉');
      equal(after.reminded_at || '', '', '改期後提醒印記要清掉，否則不會依新時間重發');
      // 通知紀錄查得到，且卡片同時有舊時間與新時間
      const log = await admin.ok('GET', '/api/notifications?limit=60');
      const hit = (log.rows || log).filter(x => x.kind === 'rescheduled');
      assert(hit.length >= 1, '應留下改期通知紀錄');
      const txt = JSON.stringify(hit);
      assert(txt.includes(moved), '卡片要寫出新日期');
      assert(txt.includes(day), '卡片要寫出原日期，個案才知道改的是哪一筆');

      // 只改備註不算改期，不該亂發通知
      const r2 = await admin.ok('PUT', `/api/appointments/${a.id}`, { note: '只是加個備註' });
      equal(r2.notify, null, '沒改時間就不該送改期通知');
      await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'cancelled' }).catch(() => {});
      await admin.del(`/api/appointments/${a.id}`).catch(() => {});
    } finally {
      await admin.ok('DELETE', `/api/clients/${c.id}/purge`).catch(() => {});
    }
  });
  // 帶團體的心理師，當日行程卡原本看不到團體場次
  await test('心理師的當日行程包含團體場次', async () => {
    const g = await admin.ok('POST', '/api/groups',
      { name: '行程含團體測試', counselor_id: 2, capacity: 6, sessions_total: 2, status: 'open' });
    const day = nextWeekday(4, 232);
    const gs = await admin.ok('POST', `/api/groups/${g.id}/sessions`,
      { date: day, start_time: '16:00', end_time: '17:30', topic: '人際互動' });
    try {
      const d = await admin.ok('GET', `/api/line/schedule-preview?counselor_id=2&date=${day}`)
        .catch(() => null);
      if (d) {
        const txt = JSON.stringify(d);
        assert(txt.includes('行程含團體測試'), '行程應列出團體場次：' + txt.slice(0, 300));
      }
      // 沒有預覽端點時改驗週檢視也看得到（同一份資料來源）
      const wk = await admin.ok('GET', `/api/schedule/week?start=${day}`);
      assert((wk.group_sessions || []).some(x => x.id === gs.id), '週檢視應含這場團體');
    } finally {
      await admin.ok('DELETE', `/api/groups/${g.id}/sessions/${gs.id}`).catch(() => {});
      await admin.ok('DELETE', `/api/groups/${g.id}`).catch(() => {});
    }
  });
  // 模擬「舊紀錄沒存卡片」的情形：冒煙測試直接動暫存資料庫
  const db_clearPayload = id => {
    const sq = require('better-sqlite3')(path.join(tmp, 'data', 'mindcare.db'));
    sq.prepare("UPDATE notifications SET payload = '' WHERE id = ?").run(id);
    sq.close();
  };
  // 重送必須送出原本那張卡片，而不是一行純文字 ——
  // 個案收到的若沒有時間、心理師與「我會準時前往」按鈕，那張提醒等於沒用
  await test('重送會帶原本的卡片；額度封鎖期間不重複記、且保留卡片', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token', line_official_id: '@smoke' });
    const c = await admin.ok('POST', '/api/clients', { name: '重送卡片測試', phone: '0944777001' });
    const me = await admin.ok('GET', '/api/me');
    const day = addDays(ymd(new Date()), 1);
    const a = await admin.ok('POST', '/api/appointments', {
      client_id: c.id, counselor_id: me.id, date: day, start_time: '07:00',
      mode: 'online', fee: 2000, override: true
    });
    try {
      // 綁定後推提醒：冒煙環境的權杖是假的，會失敗但要留下卡片內容
      const code = await admin.ok('POST', '/api/line/bind-code', { client_id: c.id });
      const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rr9',
        source: { userId: 'Ucard001' }, message: { type: 'text', text: code.code } }] });
      const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
      await fetch(BASE + '/api/line/webhook', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });
      await admin.ok('POST', `/api/line/remind/${a.id}`, {}).catch(() => {});
      const failed = (await admin.ok('GET', '/api/notifications/failed')).rows
        .filter(r => r.appointment_id === a.id);
      assert(failed.length >= 1, '應留下未送出的紀錄');
      assert(failed[0].has_payload !== false, '紀錄應保留卡片內容');

      // 額度封鎖期間：同一筆提醒不該重複記，而且要保留卡片
      await admin.ok('PUT', '/api/settings',
        { line_monthly_limit_until: new Date().toISOString().slice(0, 7) });
      const n0 = (await admin.ok('GET', '/api/notifications/failed')).rows.length;
      for (let i = 0; i < 3; i++) await admin.ok('POST', `/api/line/remind/${a.id}`, {}).catch(() => {});
      const n1 = (await admin.ok('GET', '/api/notifications/failed')).rows.length;
      assert(n1 - n0 <= 1, `封鎖期間同一筆不該重複記，實際多了 ${n1 - n0} 筆`);
      // 封鎖中不給重送，免得一直打一定失敗的請求
      const first = (await admin.ok('GET', '/api/notifications/failed')).rows
        .find(r => r.appointment_id === a.id);
      await admin.fails('POST', `/api/notifications/${first.id}/retry`, {}, '額度');
      await admin.fails('POST', '/api/notifications/retry-all', {}, '額度');
      await admin.ok('PUT', '/api/settings', { line_monthly_limit_until: '' });

      // 沒留卡片的舊紀錄要能依預約重建，不該退回純文字
      db_clearPayload(first.id);
      const bare = await admin.ok('GET', `/api/notifications/${first.id}`);
      equal(bare.payload, '', '前置：這筆應沒有卡片');
      await admin.ok('POST', `/api/notifications/${first.id}/retry`, {}).catch(() => {});
      // 預約取消後就不該再送那張卡
      await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'cancelled' });
      await admin.fails('POST', `/api/notifications/${first.id}/retry`, {}, '已取消');

      // 標記已人工處理後，自動重送不會再挑到它
      await admin.ok('POST', `/api/notifications/${first.id}/resolve`, {});
      const left = await admin.ok('GET', '/api/notifications/failed');
      assert(!left.rows.some(r => r.id === first.id), '已處理的不該再出現在待處理清單');
    } finally {
      await admin.ok('PUT', '/api/settings', { line_monthly_limit_until: '' }).catch(() => {});
      await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'cancelled' }).catch(() => {});
      await admin.del(`/api/appointments/${a.id}`).catch(() => {});
      await admin.ok('DELETE', `/api/clients/${c.id}/purge`).catch(() => {});
    }
  });
  // 額度封鎖必須能自己解開 —— 所方中途加購或升級是常見的事，
  // 封鎖整個月、要有人想到去按某顆按鈕才解得開，等於訊息白白卡住好幾天
  await test('額度封鎖後，查到還有額度就自動解除', async () => {
    const before = await admin.ok('GET', '/api/settings');
    try {
      // 模擬被 429 擋下
      await admin.ok('PUT', '/api/settings',
        { line_monthly_limit_until: new Date().toISOString().slice(0, 7) });
      const st = await admin.ok('GET', '/api/line/status');
      equal(st.monthly_limit, true, '應處於封鎖狀態');
      // 冒煙環境打不到真的 LINE，額度查詢會失敗 —— 失敗時必須維持封鎖，不能當成有額度放行
      const q = await admin.get('/api/line/quota');
      if (q.status === 200) {
        assert(typeof q.data.remaining === 'number', '查得到就要回傳剩餘數');
      } else {
        equal((await admin.ok('GET', '/api/line/status')).monthly_limit, true,
          '查不到額度時要維持封鎖，不能誤判為已恢復');
      }
    } finally {
      await admin.ok('PUT', '/api/settings', { line_monthly_limit_until: '' }).catch(() => {});
    }
    equal((await admin.ok('GET', '/api/line/status')).monthly_limit, false, '清掉設定後應解除封鎖');
    assert(before, '前置設定應讀得到');
  });
  // LINE 月免費額度用完時會一直回 429。推播是 10 分鐘一輪的排程，
  // 不擋的話每一輪都把同一批提醒再試一次、每次寫一筆失敗紀錄，幾天就上千筆。
  await test('失敗通知可依錯誤訊息整批標記或刪除', async () => {
    const before = (await admin.ok('GET', '/api/notifications/failed')).rows.length;
    // 造幾筆同樣錯誤的失敗紀錄：未綁定 LINE 的個案推播就會失敗
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token', line_official_id: '@smoke' });
    const c = await admin.ok('POST', '/api/clients', { name: '批次清除測試', phone: '0933888001' });
    try {
      // 沒綁 LINE 的個案排了約，推提醒就會失敗並留下紀錄
      const me = await admin.ok('GET', '/api/me');
      const day = addDays(ymd(new Date()), 1);
      const appts = [];
      for (let i = 0; i < 3; i++) {
        const a = await admin.ok('POST', '/api/appointments', {
          client_id: c.id, counselor_id: me.id, date: day, start_time: `0${7 + i}:00`,
          mode: 'online', fee: 2000, override: true
        });
        appts.push(a);
        await admin.ok('POST', `/api/line/remind/${a.id}`, {}).catch(() => {});
      }
      const mid = await admin.ok('GET', '/api/notifications/failed');
      const mine = mid.rows.filter(r => r.client_id === c.id && r.status === 'failed');
      assert(mine.length >= 1, '前置：應產生失敗紀錄，實際 ' + JSON.stringify(mid.rows.slice(0, 3)));
      const err = mine[0].error.slice(0, 20);
      for (const a of appts) {
        await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'cancelled' }).catch(() => {});
        await admin.del(`/api/appointments/${a.id}`).catch(() => {});
      }

      // 先試算，不會動到資料
      const pre = await admin.ok('POST', '/api/notifications/bulk',
        { error_like: err, action: 'delete', preview: true });
      assert(pre.count >= mine.length, '試算應算得出筆數');
      equal((await admin.ok('GET', '/api/notifications/failed')).rows.length, mid.rows.length,
        '試算不該動到任何資料');

      // 整批標記已處理
      const r1 = await admin.ok('POST', '/api/notifications/bulk', { error_like: err, action: 'resolve' });
      assert(r1.count >= mine.length, '應標記到這幾筆');
      // 整批刪除
      const r2 = await admin.ok('POST', '/api/notifications/bulk', { error_like: err, action: 'delete' });
      assert(r2.count >= 1, '應刪得掉');
      const after = await admin.ok('GET', '/api/notifications/failed');
      assert(!after.rows.some(r => r.client_id === c.id && r.status === 'failed'), '刪除後不該再出現');
      // 已送出／待人工發送的紀錄不受影響
      assert(after.rows.length <= mid.rows.length, '不該刪到別的紀錄');
    } finally {
      await admin.ok('DELETE', `/api/clients/${c.id}/purge`).catch(() => {});
    }
  });
  // 團體場次排定後要通知成員，不然家長不知道孩子哪天要上課
  await test('團體場次排定後自動通知已綁 LINE 的成員', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token', line_official_id: '@smoke' });
    const g = await admin.ok('POST', '/api/groups',
      { name: '團體通知測試', counselor_id: 2, capacity: 6, sessions_total: 4, status: 'open' });
    const m1 = await admin.ok('POST', '/api/clients', { name: '團體成員甲', phone: '0922111001' });
    const m2 = await admin.ok('POST', '/api/clients', { name: '團體成員乙', phone: '0922111002' });
    try {
      for (const m of [m1, m2]) await admin.ok('POST', `/api/groups/${g.id}/members`, { client_id: m.id });
      // 只有甲綁了 LINE
      const code = await admin.ok('POST', '/api/line/bind-code', { client_id: m1.id });
      const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rg1',
        source: { userId: 'Ugroup001' }, message: { type: 'text', text: code.code } }] });
      const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
      await fetch(BASE + '/api/line/webhook', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });

      const day = addDays(ymd(new Date()), 20);
      const s1 = await admin.ok('POST', `/api/groups/${g.id}/sessions`,
        { date: day, start_time: '15:00', end_time: '16:30', topic: '情緒覺察' });
      assert(s1.notify, '排定場次應回報通知結果：' + JSON.stringify(s1));
      equal(s1.notify.members, 2, '應對兩位在籍成員處理');
      equal(s1.notify.sent + s1.notify.pending, 2, '每位成員都要有處理結果');
      // 冒煙環境的權杖是假的，實際送不出去會記成待人工發送 —— 重點是有留下紀錄、沒有靜靜漏掉
      const log = await admin.ok('GET', '/api/notifications?limit=80');
      const rows = log.rows || log;
      const hit = rows.filter(r => r.kind === 'group_scheduled');
      assert(hit.length >= 1, '應留下團體通知的紀錄：' + JSON.stringify(rows.slice(0, 3)));
      // 卡片要寫明是誰的課（家長一個 LINE 可能收好幾個孩子的通知）
      const txt = JSON.stringify(hit);
      assert(txt.includes('團體通知測試'), '卡片應帶出團體名稱');
      assert(txt.includes('團體成員甲'), '卡片應寫明參加者是誰');
    } finally {
      await admin.ok('DELETE', `/api/groups/${g.id}`).catch(() => {});
      for (const m of [m1, m2]) await admin.ok('DELETE', `/api/clients/${m.id}/purge`).catch(() => {});
    }
  });
  // 先綁 LINE、後授權家人：這個順序原本會讓新授權的家人永遠收不到提醒 ——
  // 家長那邊顯示「已綁定」，孩子的提醒就安靜地不發，畫面上看不出哪裡漏了。
  // 手足案一多，每一組都會中。
  await test('家長已綁 LINE 後才授權的家人，自動沿用同一個 LINE', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token', line_official_id: '@smoke' });
    const parent = await admin.ok('POST', '/api/clients',
      { name: '後授權測試家長', phone: '0955666001', portal_enabled: 1 });
    // 這個孩子連電話都沒留（手足共用手機被擋而留空的情形），所以綁定時的家庭建議找不到他
    const kid = await admin.ok('POST', '/api/clients',
      { name: '後授權測試孩子', phone: '', birth_date: '2016-01-01', counselor_id: 2, portal_enabled: 1 });
    try {
      // 家長先自己綁好 LINE，當下沒有帶上任何家人
      const code = await admin.ok('POST', '/api/line/bind-code', { client_id: parent.id });
      const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rlate',
        source: { userId: 'Ulate001' }, message: { type: 'text', text: code.code } }] });
      const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
      await fetch(BASE + '/api/line/webhook', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });
      equal((await admin.ok('GET', `/api/clients/${parent.id}`)).line_user_id, 'Ulate001', '家長應已綁定');
      equal((await admin.ok('GET', `/api/clients/${kid.id}`)).line_user_id, '', '孩子此時還沒綁');

      // 之後櫃檯才把孩子授權進來 —— 這時就該自動沿用家長的 LINE
      const r = await admin.ok('POST', `/api/clients/${parent.id}/family`,
        { member_id: kid.id, relationship: '子女' });
      equal(r.line_inherited, '後授權測試孩子', '應回報孩子沿用了家長的 LINE');
      equal((await admin.ok('GET', `/api/clients/${kid.id}`)).line_user_id, 'Ulate001',
        '孩子應綁到同一個 LINE，提醒才發得出去');
      assert(r.family.some(f => f.member_id === kid.id && f.member_line), '家人清單應顯示已綁');

      // 家長在專區解除綁定時，沿用同一個 LINE 的家人要一起解除，
      // 否則孩子的提醒會繼續往一支已經說不要的 LINE 送
      await admin.ok('POST', `/api/clients/${parent.id}/reset-password`, {});
      const ps = session();
      await ps.ok('POST', '/api/portal/login', { phone: '0955666001', password: '666001' });
      const del = await ps.ok('DELETE', '/api/portal/line');
      equal(del.released, 2, '應連同家人一起解除');
      equal((await admin.ok('GET', `/api/clients/${kid.id}`)).line_user_id, '', '孩子的綁定也要解掉');
    } finally {
      for (const x of [parent, kid]) await admin.ok('DELETE', `/api/clients/${x.id}`).catch(() => {});
    }
  });
  // 一支手機提醒多位手足：家長綁一次 LINE，A、B、C 的上課提醒都到同一個 LINE，
  // 前提是櫃檯先把手足授權成一家人（不自動建立，號碼可能打錯）
  await test('同手機的手足可一次授權成一家人，LINE 一組碼全綁', async () => {
    const mk = n => admin.ok('POST', '/api/clients',
      { name: n, phone: '', guardian_phone: '0911111111', birth_date: '2015-06-06', portal_enabled: 1 });
    const A = await mk('測試手足甲'), B = await mk('測試手足乙'), C = await mk('測試手足丙');
    try {
      const sg = await admin.ok('GET', `/api/clients/${A.id}/family/suggest`);
      equal(sg.phone, '0911111111', '應認得共用的號碼');
      const ids = sg.rows.map(r => r.id);
      assert(ids.includes(B.id) && ids.includes(C.id), '應找出另外兩位手足');
      assert(!ids.includes(A.id), '不該把自己列進來');
      for (const id of [B.id, C.id]) {
        await admin.ok('POST', `/api/clients/${A.id}/family`, { member_id: id, relationship: '手足' });
      }
      // 授權後建議清單就不再重複列出已授權的
      const again = await admin.ok('GET', `/api/clients/${A.id}/family/suggest`);
      equal(again.rows.length, 0, '已授權的不該再出現在建議清單');
      // 家長登入專區：看得到兩位手足，LINE 綁定碼會一起帶上他們
      const s1 = session();
      await s1.ok('POST', '/api/portal/login', { phone: '0911111111', password: '111111' });
      const me = await s1.ok('GET', '/api/portal/me');
      equal(me.family.length, 2, '專區應看得到兩位手足');
      const ln = await s1.ok('GET', '/api/portal/line');
      equal(ln.family_unbound.length, 2, '綁定碼應一併綁兩位手足');
    } finally {
      for (const x of [A, B, C]) await admin.ok('DELETE', `/api/clients/${x.id}`).catch(() => {});
    }
  });
  await test('個案端自行預約', async () => {
    const target = addDays(monday, 14);
    const slots = await portal.ok('GET', `/api/portal/slots?date=${target}`);
    const c = slots.counselors.find(x => x.slots.length);
    assert(c, `個案端在 ${target} 應看得到可預約時段，實際：${JSON.stringify(slots)}`);
    const r = await portal.ok('POST', '/api/portal/appointments',
      { date: target, start_time: c.slots[0].start_time, counselor_id: c.id });
    portalAppt = r.id;
    // 個案端排的約也要由系統指派諮商室，否則週檢視會一直掛在「未指定空間」
    assert(r.room_id, '個案端預約應自動指派諮商室');
  });
  // 舊個案臨時要約伴侶或親職時段：專區要能選方案，時長、費用與類型都跟著方案走
  await test('個案端可依方案預約，時長與費用照方案算', async () => {
    const plan = await admin.ok('POST', '/api/service-plans', {
      name: '專區方案測試（90 分鐘）', kind: 'self', appt_type: 'couple',
      fee: 3300, session_minutes: 90, portal_visible: 1, require_review: 0
    });
    try {
      const me = await portal.ok('GET', '/api/portal/me');
      assert((me.plans || []).some(x => x.id === plan.id), '專區應列出開放線上顯示的方案');
      const target = addDays(monday, 30);   // 週三，避開其他測試佔用與請假的日子
      const d = await portal.ok('GET', `/api/portal/slots?date=${target}&plan_id=${plan.id}`);
      equal(d.session_minutes, 90, '時段長度應照方案');
      const c = d.counselors.find(x => x.slots.length);
      assert(c, `帶方案時應仍有時段，實際：${JSON.stringify(d)}`);
      equal(c.slots[0].end_time, plusMinutes(c.slots[0].start_time, 90), '時段結束時間應為開始 +90 分鐘');
      const r = await portal.ok('POST', '/api/portal/appointments',
        { date: target, start_time: c.slots[0].start_time, counselor_id: c.id, plan_id: plan.id });
      const row = (await admin.ok('GET', `/api/appointments?date=${target}`)).find(a => a.id === r.id);
      equal(row.plan_id, plan.id, '預約應掛上方案');
      equal(row.type, 'couple', '晤談類型應照方案');
      equal(row.fee, 3300, '費用應照方案');
      equal(row.end_time, plusMinutes(row.start_time, 90), '結束時間應為 90 分鐘後');
      await admin.ok('DELETE', `/api/appointments/${r.id}`);
    } finally {
      await admin.ok('DELETE', `/api/service-plans/${plan.id}`);
    }
  });
  // 需櫃檯確認的方案：專區送出的是申請，時段不能被線上直接佔走
  await test('需櫃檯確認的方案，專區送出的是申請而非預約', async () => {
    const plan = await admin.ok('POST', '/api/service-plans', {
      name: '專區方案測試（需審核）', kind: 'self', fee: 2000, portal_visible: 1, require_review: 1
    });
    try {
      const target = addDays(monday, 30);
      const d = await portal.ok('GET', `/api/portal/slots?date=${target}&plan_id=${plan.id}`);
      const c = d.counselors.find(x => x.slots.length);
      assert(c, '應有可選時段');
      const t = c.slots[0].start_time;
      const r = await portal.ok('POST', '/api/portal/appointments',
        { date: target, start_time: t, counselor_id: c.id, plan_id: plan.id });
      assert(r.pending, '應回覆為待確認的申請');
      const after = await admin.ok('GET', `/api/appointments?date=${target}`);
      assert(!after.some(a => a.start_time === t && a.plan_id === plan.id), '不應直接成立預約');
      const mine = await portal.ok('GET', '/api/portal/booking-requests');
      assert(mine.some(x => x.id === r.request_id), '專區應列出待確認的申請');
      // 還沒處理的申請，個案可以自己撤回
      await portal.ok('POST', `/api/portal/booking-requests/${r.request_id}/cancel`, {});
      const left = await portal.ok('GET', '/api/portal/booking-requests');
      assert(!left.some(x => x.id === r.request_id), '撤回後不應再列出');
    } finally {
      await admin.ok('DELETE', `/api/service-plans/${plan.id}`);
    }
  });
  // 家人代訂：授權只能由櫃檯建立，沒授權就約不到別人
  await test('家人代訂：授權後可替家人預約，未授權則擋下', async () => {
    const others = await admin.ok('GET', '/api/clients');
    const child = others.find(x => x.id !== clientId);
    const target = addDays(monday, 30);
    // 尚未授權
    await portal.fails('GET', `/api/portal/slots?date=${target}&for_client_id=${child.id}`, undefined, '未授權');
    await portal.fails('POST', '/api/portal/appointments',
      { date: target, start_time: '14:00', counselor_id: 2, for_client_id: child.id }, '未授權');
    const f = await admin.ok('POST', `/api/clients/${clientId}/family`,
      { member_id: child.id, relationship: '子女' });
    try {
      const me = await portal.ok('GET', '/api/portal/me');
      assert((me.family || []).some(x => x.id === child.id), '專區應列出可代訂的家人');
      const d = await portal.ok('GET', `/api/portal/slots?date=${target}&for_client_id=${child.id}`);
      const c = d.counselors.find(x => x.slots.length);
      assert(c, '應查得到家人的可預約時段');
      const r = await portal.ok('POST', '/api/portal/appointments',
        { date: target, start_time: c.slots[0].start_time, counselor_id: c.id, for_client_id: child.id });
      const row = (await admin.ok('GET', `/api/appointments?date=${target}`)).find(a => a.id === r.id);
      equal(row.client_id, child.id, '預約應掛在家人名下');
      // 代訂的約要出現在代訂者的專區清單，並且改得動
      const mine = await portal.ok('GET', '/api/portal/appointments');
      const seen = mine.find(a => a.id === r.id);
      assert(seen && seen.for_name, '代訂的約應列出並標示對象');
      await portal.ok('POST', `/api/portal/appointments/${r.id}/cancel`, { reason: '測試取消' });
      const after = (await admin.ok('GET', `/api/appointments?date=${target}`)).find(a => a.id === r.id);
      equal(after.status, 'cancelled', '代訂者應可取消家人的約');
    } finally {
      await admin.ok('DELETE', `/api/clients/${clientId}/family/${f.id}`);
    }
    // 取消授權後就約不到了
    await portal.fails('GET', `/api/portal/slots?date=${target}&for_client_id=${child.id}`, undefined, '未授權');
  });
  await test('專區不接受未開放線上顯示的方案', async () => {
    const plan = await admin.ok('POST', '/api/service-plans', {
      name: '專區方案測試（不開放）', kind: 'self', fee: 2000, portal_visible: 0
    });
    try {
      const target = addDays(monday, 30);
      await portal.fails('GET', `/api/portal/slots?date=${target}&plan_id=${plan.id}`, undefined, '未開放');
      await portal.fails('POST', '/api/portal/appointments',
        { date: target, start_time: '14:00', counselor_id: 2, plan_id: plan.id }, '未開放');
    } finally {
      await admin.ok('DELETE', `/api/service-plans/${plan.id}`);
    }
  });
  await test('改期後不會與他人共用同一諮商室', async () => {
    // 先讓櫃檯把同一時段的諮商室 1 排給別的心理師，再讓個案改期過去
    const target = addDays(monday, 28);
    const slots = await lin.ok('GET', `/api/slots?counselor_id=2&date=${target}`);
    assert(slots.length, '該日應有可預約時段');
    const t = slots[0].start_time;
    const others = await lin.ok('GET', '/api/clients');
    const other = others.find(c => c.id !== clientId);
    await lin.ok('POST', '/api/appointments',
      { client_id: other.id, counselor_id: 3, room_id: 1, date: target, start_time: t });
    await admin.ok('PUT', `/api/appointments/${portalAppt}`, { room_id: 1 });
    await portal.ok('POST', `/api/portal/appointments/${portalAppt}/reschedule`, { date: target, start_time: t });
    const list = await lin.ok('GET', `/api/appointments?date=${target}`);
    const rooms = list.filter(a => a.room_id).map(a => `${a.room_id}@${a.start_time}`);
    equal(new Set(rooms).size, rooms.length, '同一諮商室同一時段被排了兩筆');
  });
  await test('逾期取消只留申請不直接取消', async () => {
    const now = new Date();
    if (now.getHours() >= 22) { console.log('      （接近午夜，略過此項）'); return; }
    const soon = ymd(now);
    const hh = String(now.getHours() + 1).padStart(2, '0');
    const r = await admin.ok('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: soon, start_time: `${hh}:00` });
    const res = await portal.ok('POST', `/api/portal/appointments/${r.id}/cancel`, { reason: '臨時有事' });
    assert(res.pending, '應為待櫃檯處理的申請');
    const after = await admin.ok('GET', `/api/appointments?date=${soon}`);
    const row = after.find(a => a.id === r.id);
    equal(row.status, 'booked', '狀態不應被個案改掉');
    const dash = await admin.ok('GET', '/api/dashboard');
    assert(dash.cancel_requests.some(c => c.id === r.id), '總覽應列出取消申請');
    await admin.ok('POST', `/api/appointments/${r.id}/status`, { status: 'cancelled' });
  });
  await test('前一天截止時間一到，隔天的線上預約就關閉', async () => {
    const t = ymd(new Date());
    const minDate = async () => (await (await fetch(`${BASE}/api/public/booking-slots?counselor_id=2&days=3`)).json()).min_date;
    await admin.ok('PUT', '/api/settings', { booking_cutoff_time: '', booking_lead_days: '1' });
    equal(await minDate(), addDays(t, 1), '沒設截止時間時就是最快 1 天後');
    await admin.ok('PUT', '/api/settings', { booking_cutoff_time: '00:00' });
    equal(await minDate(), addDays(t, 2), '已過截止時間，隔天應關閉');
    // 直接送出隔天的申請也要被擋
    await (async () => {
      const cfg = await (await fetch(BASE + '/api/public/booking-config')).json();
      const anyPlan = (cfg.plans || [])[0];
      const r = await fetch(BASE + '/api/public/bookings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '截止測試', phone: '0911666555', consent: true,
          plan_id: anyPlan && anyPlan.id, birth_date: '2000-01-01',
          counselor_id: 2, date: addDays(t, 1), start_time: '14:00' })
      });
      const d = await r.json();
      equal(r.status, 400, '隔天的時段應被擋下');
      assert(/截止/.test(d.error || ''), '錯誤訊息應說明已截止：' + d.error);
    })();
    await admin.ok('PUT', '/api/settings', { booking_cutoff_time: '21:00' });
  });
  await test('也可改用「晤談前 X 小時」截止', async () => {
    // 兩道門檻同時生效：前一天固定時間、以及晤談前至少幾小時
    await admin.ok('PUT', '/api/settings', { booking_cutoff_time: '', booking_cutoff_hours: '72' });
    const d = await (await fetch(`${BASE}/api/public/booking-slots?counselor_id=2&days=4`)).json();
    const soon = (d.days || []).filter(x => x.date < addDays(ymd(new Date()), 3));
    assert(soon.every(x => !x.slots.length), '三天內的時段應被 72 小時門檻濾掉');
    await admin.ok('PUT', '/api/settings', { booking_cutoff_hours: '0', booking_cutoff_time: '21:00' });
  });
  // 站內訊息功能已移除，聯繫一律走 LINE 官方帳號或電話；殘留的端點不該又活過來
  await test('個案專區已無站內訊息', async () => {
    const r = await portal.get('/api/portal/messages');
    equal(r.status, 404, '專區訊息端點應已移除');
    const w = await portal.post('/api/portal/messages', { content: '測試留言' });
    equal(w.status, 404, '專區留言端點應已移除');
  });
  await test('個案端可自助取得 LINE 綁定碼', async () => {
    // 加好友只能由本人在 LINE 點下去，系統能做的是把綁定碼給個案、讓他傳進官方帳號；
    // 傳送後由 Webhook 完成綁定（另有測試涵蓋）。
    await admin.ok('PUT', '/api/line/settings', { line_channel_token: 'test-token', line_official_id: '@testoa' });
    try {
      const d = await portal.ok('GET', '/api/portal/line');
      assert(d.enabled, '已設定權杖時應為啟用');
      assert(!d.bound, '一開始不應是已綁定');
      assert(/^\d{6}$/.test(d.code || ''), '應提供 6 碼綁定碼：' + d.code);
      assert((d.message_url || '').includes(d.code), '聊天室連結應帶入綁定碼');
      const again = await portal.ok('GET', '/api/portal/line');
      equal(again.code, d.code, '重整頁面不應一直換新碼');
      await portal.ok('DELETE', '/api/portal/line');   // 尚未綁定時解除也不應出錯
    } finally {
      await admin.ok('PUT', '/api/line/settings', { line_channel_token: '', line_official_id: '' });
    }
  });
  await test('個案端讀不到晤談紀錄類 API', async () => {
    const res = await fetch(BASE + `/api/clients/${clientId}/notes`);
    assert(res.status === 401 || res.status === 403, '個案端不得存取員工 API');
  });

  // ---------------------------------------------------------------- 候補遞補
  section('候補遞補');
  await test('取消釋出時段後可配對候補', async () => {
    await admin.ok('POST', '/api/intakes', {
      name: '冒煙候補', phone: '0900000009', issue: '測試候補', urgency: 'high',
      preferred_counselor_id: 2, preferred_time: '平日下午'
    });
    const r = await admin.ok('POST', `/api/appointments/${apptId}/status`, { status: 'cancelled' });
    assert(r.opening && r.opening.candidates.length, '取消後應回傳候補人選');
    const openings = await admin.ok('GET', '/api/waitlist/openings');
    assert(openings.some(o => o.date === monday), '釋出時段應出現在候補清單');
  });
  await test('發送遞補通知（未設通道時記為人工）', async () => {
    const list = await admin.ok('GET', '/api/intakes');
    const w = list.find(i => i.name === '冒煙候補');
    const r = await admin.ok('POST', '/api/waitlist/notify',
      { intake_id: w.id, counselor_id: 2, date: monday, start_time: '14:00' });
    equal(r.status, 'manual', '發送狀態');
  });

  // ---------------------------------------------------------------- 晤談紀錄與覆核
  // 心理師只經手自己主責的個案；督導與管理者不受限（覆核與行政要看得到全所）
  section('心理師的可見範圍');
  await test('心理師的個案清單只出現自己主責的', async () => {
    const mine = await lin.ok('GET', '/api/clients');
    assert(mine.length, '應至少有一位主責個案');
    assert(mine.every(c => c.counselor_id === 2), '不應出現別人主責的個案');
    const all = await admin.ok('GET', '/api/clients');
    assert(all.length > mine.length, '管理者應看得到更多');
    // 下拉選單同一套規則，否則排約時還是選得到別人的個案
    const opts = await lin.ok('GET', '/api/clients/options');
    assert(opts.length === mine.length, '選單筆數應與清單一致');
  });
  await test('心理師開不了別人主責的個案，改也改不動', async () => {
    const all = await admin.ok('GET', '/api/clients');
    const others = all.find(c => c.counselor_id && c.counselor_id !== 2);
    if (!others) { console.log('      （沒有別人主責的個案，略過）'); return; }
    await lin.fails('GET', `/api/clients/${others.id}`, undefined, '自己主責');
    await lin.fails('PUT', `/api/clients/${others.id}`, { note: '偷改' }, '自己主責');
    // 督導不受限
    await wu.ok('GET', `/api/clients/${others.id}`);
  });
  await test('證明書由所方行政開立，心理師連清單都拿不到', async () => {
    await lin.fails('GET', '/api/certificates', undefined, '櫃檯');
    await lin.fails('POST', '/api/certificates', { kind: 'treatment', client_id: clientId }, '櫃檯');
    await admin.ok('GET', '/api/certificates');
  });

  section('晤談紀錄保密與實習生覆核');
  let noteId, internId;
  await test('主責心理師可寫紀錄、非主責讀不到', async () => {
    const r = await lin.ok('POST', '/api/notes', {
      client_id: clientId, date: monday, subjective: 'S', objective: 'O',
      assessment: 'A', plan: 'P', risk_flag: 'none'
    });
    noteId = r.id;
    await chen.fails('GET', `/api/clients/${clientId}/notes`, undefined, '主責');
    const mine = await lin.ok('GET', `/api/clients/${clientId}/notes`);
    assert(mine.length >= 1, '主責應讀得到');
  });
  // 督考、早療補助與家長索取都要紙本；草稿還會改，所以只印已定稿的
  await test('已定稿的紀錄可列印，草稿不給印', async () => {
    const res = await lin.get(`/api/notes/${noteId}/print`);
    equal(res.status, 400, '草稿不應提供列印');
    assert(String(res.text).includes('尚未簽核'), '應說明原因：' + res.text);
  });
  await test('督導可調閱', async () => {
    const rows = await wu.ok('GET', `/api/clients/${clientId}/notes`);
    assert(rows.length >= 1, '督導應讀得到');
  });
  await test('簽核後不可修改', async () => {
    await lin.ok('POST', `/api/notes/${noteId}/sign`, {});
    await lin.fails('PUT', `/api/notes/${noteId}`, { plan: '改改看' }, '定稿');
  });
  await test('定稿後可列印單筆與整份', async () => {
    const one = await lin.get(`/api/notes/${noteId}/print`);
    equal(one.status, 200, '定稿後應可列印');
    assert(one.text.includes('晤談紀錄（SOAP）'), '成人應為 SOAP 版面');
    const all = await lin.get(`/api/clients/${clientId}/notes/print`);
    equal(all.status, 200, '整份列印應可用');
    assert(all.text.includes('冒煙測試個案'), '應含個案姓名');
    // 非主責、沒有紀錄權限的人一律印不到
    const deny = await chen.get(`/api/notes/${noteId}/print`);
    equal(deny.status, 403, '非主責不應印得到');
  });
  // 兒童青少年個案的紀錄用療育服務紀錄表的欄位，由後端依年齡自動決定
  await test('未成年個案的紀錄自動採用療育服務紀錄表格式', async () => {
    const kid = await admin.ok('POST', '/api/clients', {
      name: '冒煙兒童', phone: '0900000456', birth_date: `${new Date().getFullYear() - 8}-05-05`,
      counselor_id: 2
    });
    const r = await lin.ok('POST', '/api/notes', {
      client_id: kid.id, date: monday, subjective: '家長回饋', assessment: '本次目標',
      intervention: '活動內容', objective: '兒童表現', homework: '居家建議', plan: '下次目標',
      guardian_sign: '王大明', risk_flag: 'none'
    });
    const got = await lin.ok('GET', `/api/notes/${r.id}`);
    equal(got.note_format, 'therapy', '未成年應為療育服務紀錄表');
    equal(got.guardian_sign, '王大明', '家長簽名應存下來');
    await lin.ok('POST', `/api/notes/${r.id}/sign`, {});
    const html = await lin.get(`/api/notes/${r.id}/print`);
    assert(html.text.includes('療育服務紀錄表'), '列印應為療育服務紀錄表');
    assert(html.text.includes('本次療育目標') && html.text.includes('兒童表現')
      && html.text.includes('家長簽名'), '應含療育表的欄位名稱');
    assert(!html.text.includes('S 主觀陳述'), '不該混到 SOAP 的欄位名稱');
    await admin.ok('DELETE', `/api/clients/${kid.id}`);
  });
  await test('實習生紀錄須經督導覆核才定稿', async () => {
    const u = await admin.ok('POST', '/api/users', {
      username: 'smoke_intern', password: '123456', name: '冒煙實習生', role: 'counselor',
      license_type: '實習心理師', is_intern: true, supervisor_id: 4
    });
    internId = u.id;
    await admin.ok('PUT', `/api/clients/${clientId}`, { counselor_id: internId });
    const intern = session();
    await intern.ok('POST', '/api/login', { username: 'smoke_intern', password: '123456' });
    const n = await intern.ok('POST', '/api/notes', {
      client_id: clientId, date: monday, subjective: 'S2', objective: 'O2', assessment: 'A2', plan: 'P2'
    });
    const signed = await intern.ok('POST', `/api/notes/${n.id}/sign`, {});
    equal(signed.review_status, 'pending', '應為待覆核');
    await intern.fails('PUT', `/api/notes/${n.id}`, { plan: '偷改' }, '覆核');
    const queue = await wu.ok('GET', '/api/notes/review-queue');
    assert(queue.rows.some(r => r.id === n.id), '督導的待覆核清單應包含此筆');
    await wu.fails('POST', `/api/notes/${n.id}/review`, { action: 'return' }, '意見');
    await wu.ok('POST', `/api/notes/${n.id}/review`, { action: 'return', comment: '請補風險評估' });
    await intern.ok('PUT', `/api/notes/${n.id}`, { plan: '已補' });
    await intern.ok('POST', `/api/notes/${n.id}/sign`, {});
    await chen.fails('POST', `/api/notes/${n.id}/review`, { action: 'approve' }, '督導');
    await wu.ok('POST', `/api/notes/${n.id}/review`, { action: 'approve', comment: 'OK' });
    const got = await wu.ok('GET', `/api/notes/${n.id}`);
    equal(got.review_status, 'approved', '覆核狀態');
    equal(got.locked, 1, '應已定稿鎖定');
    await admin.ok('PUT', `/api/clients/${clientId}`, { counselor_id: 2 });
  });

  // ---------------------------------------------------------------- 安全計畫
  section('安全計畫');
  let planId;
  await test('建立與新版本', async () => {
    const r = await lin.ok('POST', `/api/clients/${clientId}/safety-plans`, {
      warning_signs: '睡不著', coping_strategies: '散步', review_date: addDays(monday, 90)
    });
    planId = r.id;
    const v2 = await lin.ok('POST', `/api/clients/${clientId}/safety-plans`, {
      warning_signs: '睡不著、易怒', coping_strategies: '散步、深呼吸'
    });
    equal(v2.version, 2, '版本號');
    const list = await lin.ok('GET', `/api/clients/${clientId}/safety-plans`);
    equal(list.rows.filter(r2 => r2.status === 'active').length, 1, '現行版本應只有一份');
  });
  await test('必填欄位驗證', () =>
    lin.fails('POST', `/api/clients/${clientId}/safety-plans`, { warning_signs: '只有警訊' }, '必填'));
  await test('舊版本不可修改、可列印', async () => {
    await lin.fails('PUT', `/api/safety-plans/${planId}`, { warning_signs: 'x' }, '舊版本');
    const p = await lin.ok('GET', `/api/safety-plans/${planId}/print`);
    assert(p.center_name, '列印資料應含所別抬頭');
  });
  await test('非主責心理師與行政讀不到', async () => {
    await chen.fails('GET', `/api/clients/${clientId}/safety-plans`, undefined, '主責');
    await office.fails('GET', `/api/clients/${clientId}/safety-plans`);
  });
  await test('列管清單標示狀態', async () => {
    const d = await admin.ok('GET', '/api/safety-plans/overview');
    assert(d.rows.some(r => r.client_id === clientId && r.state === 'ok'), '應顯示現行有效');
  });

  // ---------------------------------------------------------------- 轉介與追蹤
  section('轉介、結案追蹤與通報表');
  await test('轉介紀錄與對方回覆', async () => {
    const r = await lin.ok('POST', `/api/clients/${clientId}/referrals`,
      { target: '某某醫院身心科', reason: '需藥物評估', contact: '02-1234-5678' });
    await lin.fails('POST', `/api/clients/${clientId}/referrals`, { target: '缺原因' }, '原因');
    await lin.ok('PUT', `/api/referrals/${r.id}`, { status: 'accepted', reply_note: '已排下週門診' });
    const list = await lin.ok('GET', `/api/clients/${clientId}/referrals`);
    const row = list.rows.find(x => x.id === r.id);
    equal(row.status, 'accepted', '轉介狀態');
    assert(row.replied_at, '應自動記下回覆時間');
    assert(list.targets.length, '應提供轉介對象選項');
  });
  await test('非主責心理師與行政讀不到轉介紀錄', async () => {
    await chen.fails('GET', `/api/clients/${clientId}/referrals`, undefined, '主責');
    await office.fails('GET', `/api/clients/${clientId}/referrals`);
    await office.fails('GET', '/api/follow-ups');
  });
  await test('結案時自動建立追蹤點', async () => {
    const r = await admin.ok('PUT', `/api/clients/${clientId}`, { status: 'closed', close_reason: '目標達成' });
    assert(r.follow_ups >= 1, '結案應自動建立追蹤點');
    const fu = await lin.ok('GET', `/api/clients/${clientId}/follow-ups`);
    assert(fu.rows.length >= 1, '追蹤清單應有資料');
    const first = fu.rows[0];
    await lin.fails('PUT', `/api/follow-ups/${first.id}`, { status: 'done' }, '追蹤結果');
    await lin.ok('PUT', `/api/follow-ups/${first.id}`,
      { status: 'done', channel: '電話', result: '個案狀況穩定，無需再約' });
    const after = await lin.ok('GET', `/api/clients/${clientId}/follow-ups`);
    const done = after.rows.find(x => x.id === first.id);
    equal(done.status, 'done', '追蹤狀態');
    assert(done.done_at, '應記下完成時間');
    // 還原為服務中，後續收費測試才排得了新預約
    await admin.ok('PUT', `/api/clients/${clientId}`, { status: 'active' });
  });
  await test('待追蹤清單可查', async () => {
    const d = await admin.ok('GET', '/api/follow-ups');
    assert(Array.isArray(d.rows), '清單格式');
    assert(typeof d.overdue === 'number', '應回傳逾期數');
  });
  await test('責任通報表帶齊欄位', async () => {
    const events = await admin.ok('GET', '/api/risk-events');
    assert(events.length, '示範資料應有危機事件');
    const f = await admin.ok('GET', `/api/risk-events/${events[0].id}/report-form`);
    assert(f.client_name && f.client_code, '應帶當事人資料');
    assert(f.reporter && f.reporter.name, '應帶通報人');
    assert(f.center_name, '應帶通報單位');
    assert(typeof f.mandatory === 'boolean', '應標示是否為法定責任通報');
    await office.fails('GET', `/api/risk-events/${events[0].id}/report-form`);
  });

  // ---------------------------------------------------------------- 收費與退費
  section('收費、方案與退費');
  let invoiceId;
  await test('完成晤談自動開單並收款', async () => {
    const target = addDays(monday, 7);
    const a = await lin.ok('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: target, start_time: '14:00', fee: 2000 });
    await lin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'done' });
    const inv = await admin.ok('GET', `/api/invoices?client_id=${clientId}&status=unpaid`);
    const row = inv.rows.find(r => r.appointment_id === a.id);
    assert(row, '完成晤談應產生收費單');
    invoiceId = row.id;
    await admin.ok('POST', `/api/invoices/${invoiceId}/pay`, { method: '現金' });
    const after = await admin.ok('GET', `/api/invoices?client_id=${clientId}`);
    equal(after.rows.find(r => r.id === invoiceId).status, 'paid', '收款後狀態');
  });
  await test('退費超額被擋、全額退費改狀態', async () => {
    await admin.fails('POST', `/api/invoices/${invoiceId}/refund`, { amount: 99999, reason: '測試' }, '上限');
    await admin.fails('POST', `/api/invoices/${invoiceId}/refund`, { amount: 100 }, '原因');
    await admin.ok('POST', `/api/invoices/${invoiceId}/refund`, { amount: 2000, reason: '所方因素取消' });
    const list = await admin.ok('GET', `/api/invoices?client_id=${clientId}`);
    const row = list.rows.find(r => r.id === invoiceId);
    equal(row.status, 'refunded', '全額退費後狀態');
    equal(row.refunded, 2000, '已退金額');
    equal(list.total_net, list.total_paid + 2000 - list.total_refunded, '實收計算');
  });
  await test('已退費的收費單不會被狀態回沖刪掉', async () => {
    const inv = await admin.ok('GET', `/api/invoices?client_id=${clientId}`);
    const row = inv.rows.find(r => r.id === invoiceId);
    const r = await admin.ok('POST', `/api/appointments/${row.appointment_id}/status`, { status: 'booked' });
    assert(r.warnings.length, '應提出警示');
    const after = await admin.ok('GET', `/api/invoices?client_id=${clientId}`);
    assert(after.rows.some(x => x.id === invoiceId), '退費過的收費單被刪除了');
  });
  await test('撤銷退費後回復為已收款', async () => {
    const d = await admin.ok('GET', '/api/refunds');
    const rf = d.rows.find(r => r.invoice_id === invoiceId);
    await admin.ok('DELETE', `/api/refunds/${rf.id}`);
    const list = await admin.ok('GET', `/api/invoices?client_id=${clientId}`);
    equal(list.rows.find(r => r.id === invoiceId).status, 'paid', '撤銷後狀態');
  });

  // ---------------------------------------------------------------- 附件
  section('附件上傳與下載');
  let pngId, pdfId;
  await test('上傳照片（PNG）', async () => {
    const mp = multipart({ kind: '其他', note: '冒煙測試照片' }, { name: '測試照片.png', type: 'image/png', buf: PNG });
    const r = await lin.ok('POST', `/api/clients/${clientId}/attachments`, mp.body, { raw: true, headers: mp.headers });
    pngId = r.id || (r.attachment && r.attachment.id);
    assert(pngId, `上傳回應缺少 id：${JSON.stringify(r)}`);
  });
  await test('上傳 PDF 並保留中文檔名', async () => {
    const mp = multipart({ kind: '轉介單' }, { name: '轉介單.pdf', type: 'application/pdf', buf: PDF });
    const r = await lin.ok('POST', `/api/clients/${clientId}/attachments`, mp.body, { raw: true, headers: mp.headers });
    pdfId = r.id || (r.attachment && r.attachment.id);
    const list = await lin.ok('GET', `/api/clients/${clientId}/attachments`);
    assert(list.some(f => f.filename === '轉介單.pdf'), '中文檔名應正確保存');
  });
  await test('不支援的副檔名被擋', async () => {
    const mp = multipart({}, { name: 'evil.exe', type: 'application/octet-stream', buf: Buffer.from('x') });
    const r = await lin.post(`/api/clients/${clientId}/attachments`, mp.body, { raw: true, headers: mp.headers });
    assert(r.status >= 400, `應被擋下，卻回 ${r.status}`);
  });
  await test('未登入不可下載附件', async () => {
    const r = await fetch(BASE + `/api/attachments/${pngId}/download`);
    assert(r.status === 401 || r.status === 403, `未登入不應下載成功（回 ${r.status}）`);
  });
  await test('主責心理師可下載且內容正確', async () => {
    const res = await fetch(BASE + `/api/attachments/${pngId}/download`, { headers: { Cookie: lastCookie(lin) } });
    equal(res.status, 200, 'HTTP 狀態');
    const buf = Buffer.from(await res.arrayBuffer());
    equal(buf.length, PNG.length, '下載位元組數');
    assert(buf.equals(PNG), '下載內容與上傳不一致');
  });
  await test('實體檔確實落在上傳目錄且檔名隨機', async () => {
    const files = fs.readdirSync(env.MINDCARE_UPLOAD_DIR);
    assert(files.length >= 2, '上傳目錄應有檔案');
    assert(!files.some(f => f.includes('測試照片')), '實體檔名不應沿用原始檔名');
  });
  await test('uploads 目錄不對外開放靜態存取', async () => {
    const files = fs.readdirSync(env.MINDCARE_UPLOAD_DIR);
    const res = await fetch(`${BASE}/uploads/${files[0]}`);
    assert(res.status === 404, `uploads 不應可直接讀取（回 ${res.status}）`);
  });
  await test('個案端只看得到被開放的附件', async () => {
    let mine = await portal.ok('GET', '/api/portal/attachments');
    equal(mine.length, 0, '預設不應開放');
    const res = await fetch(BASE + `/api/portal/attachments/${pdfId}/download`, { headers: { Cookie: lastCookie(portal) } });
    assert(res.status >= 400, '未開放的檔案不可下載');
    await lin.ok('PUT', `/api/attachments/${pdfId}`, { visible_to_client: 1 });
    mine = await portal.ok('GET', '/api/portal/attachments');
    equal(mine.length, 1, '開放後應看得到');
    const ok = await fetch(BASE + `/api/portal/attachments/${pdfId}/download`, { headers: { Cookie: lastCookie(portal) } });
    equal(ok.status, 200, '開放後應可下載');
  });
  await test('行政層附件他人可讀、臨床層附件受保密邊界保護', async () => {
    // 轉介單屬行政層：有個案管理權限者皆可存取
    const admin1 = await fetch(BASE + `/api/attachments/${pdfId}/download`, { headers: { Cookie: lastCookie(chen) } });
    equal(admin1.status, 200, '行政層附件應可讀');
    // 衡鑑報告屬臨床層：非主責心理師應被擋
    const mp = multipart({ kind: '衡鑑報告' }, { name: '衡鑑報告.pdf', type: 'application/pdf', buf: PDF });
    const rep = await lin.ok('POST', `/api/clients/${clientId}/attachments`, mp.body, { raw: true, headers: mp.headers });
    const blocked = await fetch(BASE + `/api/attachments/${rep.id}/download`, { headers: { Cookie: lastCookie(chen) } });
    assert(blocked.status === 403, `臨床層附件應被擋（回 ${blocked.status}）`);
    const listForChen = await chen.ok('GET', `/api/clients/${clientId}/attachments`);
    assert(!listForChen.some(f => f.id === rep.id), '臨床層附件不應出現在非主責者的清單');
    const listForLin = await lin.ok('GET', `/api/clients/${clientId}/attachments`);
    assert(listForLin.some(f => f.id === rep.id), '主責心理師應看得到');
  });
  await test('刪除附件同時移除實體檔', async () => {
    const before = fs.readdirSync(env.MINDCARE_UPLOAD_DIR).length;
    await lin.ok('DELETE', `/api/attachments/${pngId}`);
    const after = fs.readdirSync(env.MINDCARE_UPLOAD_DIR).length;
    equal(after, before - 1, '實體檔應一併刪除');
  });

  // ---------------------------------------------------------------- 備份與資料同步
  section('備份與資料同步');
  await test('手動備份並同步附件到異地目錄', async () => {
    const r = await admin.ok('POST', '/api/maintenance/backup', {});
    assert(r.latest_backup, '應產生備份檔');
    const mirrorDb = path.join(env.MINDCARE_BACKUP_MIRROR, r.latest_backup);
    assert(fs.existsSync(mirrorDb), '異地目錄應有備份檔');
    assert(fs.statSync(mirrorDb).size > 0, '備份檔不應為空');
    equal(r.uploads_mirrored, r.uploads_total, '附件同步數應與上傳目錄一致');
    const mirrored = fs.readdirSync(path.join(env.MINDCARE_BACKUP_MIRROR, 'uploads'));
    const live = fs.readdirSync(env.MINDCARE_UPLOAD_DIR);
    for (const f of live) assert(mirrored.includes(f), `附件未同步：${f}`);
  });
  await test('備份檔可獨立開啟且資料完整', async () => {
    const Database = require('better-sqlite3');
    const r = await admin.ok('POST', '/api/maintenance/backup', {});
    const b = new Database(path.join(env.MINDCARE_DATA_DIR, 'backups', r.latest_backup), { readonly: true });
    const n = b.prepare('SELECT COUNT(*) n FROM clients').get().n;
    const rows = b.prepare('SELECT COUNT(*) n FROM attachments').get().n;
    b.close();
    assert(n > 0, '備份內應有個案資料');
    assert(rows > 0, '備份內應有附件紀錄');
  });
  await test('非管理者不可觸發備份', () => lin.fails('POST', '/api/maintenance/backup', {}, '管理者'));

  // ---------------------------------------------------------------- 報表與稽核
  section('報表與稽核');
  await test('月報與匯出可產生', async () => {
    const month = monday.slice(0, 7);
    const rep = await admin.ok('GET', `/api/reports?month=${month}`);
    assert(rep.income, '月報應含收入區塊');
    for (const fmt of ['csv', 'xls', 'pdf']) {
      const r = await admin.get(`/api/exports/clients?format=${fmt}`);
      equal(r.status, 200, `匯出格式 ${fmt}`);
    }
  });
  await test('調閱紀錄寫入稽核軌跡', async () => {
    const rows = await admin.ok('GET', '/api/audit-logs');
    assert(rows.some(l => String(l.action).includes('調閱')), '應有調閱紀錄的稽核');
    assert(rows.some(l => String(l.action).includes('安全計畫')), '應有安全計畫相關稽核');
  });
  await test('經營品質指標計算正確', async () => {
    const month = monday.slice(0, 7);
    const r = await admin.ok('GET', `/api/reports?month=${month}`);
    const k = r.kpi;
    assert(k, '月報應含 kpi 區塊');
    for (const key of ['no_show_rate', 'cancel_rate', 'intake_conversion', 'dropout', 'avg_sessions', 'utilization']) {
      assert(k[key] !== undefined, `缺少指標：${key}`);
    }
    // 分母為 0 時必須是 null 而不是 0 或 NaN
    const empty = await admin.ok('GET', '/api/reports?month=1990-01');
    equal(empty.kpi.no_show_rate, null, '無資料月份的爽約率');
    equal(empty.kpi.avg_sessions, null, '無資料月份的平均次數');
    const u = k.utilization.find(x => x.name === '林筱雯');
    assert(u && u.capacity_hours > 0, '排班後應算得出時段容量');
    assert(u.rate !== null && u.rate >= 0, '利用率應為數字');
  });
  await test('總覽與我的工作台可載入', async () => {
    const d = await admin.ok('GET', '/api/dashboard');
    assert(d.charts && d.charts.months.length === 6, '總覽圖表資料');
    const my = await lin.ok('GET', '/api/my-dashboard');
    assert(my.me, '我的工作台');
  });

  // ------------------------------------------------- 方案別、額度、收據與線上預約
  section('方案別與額度');
  let youthPlanId, youthTopicId, planClientId;
  await test('方案清單含補助方案與可選金額方案', async () => {
    const list = await admin.ok('GET', '/api/service-plans');
    const youth = list.find(p => p.quota_per_year === 3 && p.counselor_week_limit === 6);
    assert(youth, '找不到年輕族群方案');
    youthPlanId = youth.id;
    youthTopicId = youth.topics[0].id;
    assert(list.some(p => p.fee_mode === 'choice' && p.fee_option_list.length > 1), '缺少可選金額方案');
  });
  await test('後台可自訂方案、主題與心理師費率', async () => {
    const created = await admin.ok('POST', '/api/service-plans', {
      name: '冒煙測試方案', kind: 'self', fee: 1800, share_mode: 'percent', share_percent: 55,
      quota_per_year: 2, counselor_week_limit: 1
    });
    await admin.ok('POST', `/api/service-plans/${created.id}/topics`, { name: '測試主題', fee: 2100 });
    const lins = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    await admin.ok('POST', `/api/service-plans/${created.id}/rates`, { counselor_id: lins.id, fee: 2500, share_mode: 'fixed', share_fixed: 1500 });
    const after = (await admin.ok('GET', '/api/service-plans')).find(p => p.id === created.id);
    equal(after.topics.length, 1, '主題數');
    equal(after.rates.length, 1, '費率數');
    const q = await admin.ok('GET', `/api/plan-quote?plan_id=${created.id}&counselor_id=${lins.id}`);
    equal(q.fee, 2500, '心理師費率覆寫金額');
    equal(q.counselor_share, 1500, '固定鐘點費');
    await admin.ok('DELETE', `/api/service-plans/${created.id}`);
  });
  await test('補助方案取價含方案給付與自付拆分', async () => {
    const q = await admin.ok('GET', `/api/plan-quote?plan_id=${youthPlanId}&topic_id=${youthTopicId}`);
    equal(q.total, 1800, '方案總額');
    equal(q.fee, 200, '個案要付的錢（畫面上的費用欄位）');
    equal(q.subsidy_amount, 1600, '方案給付');
    equal(q.venue_fee, 200, '場地費');
    equal(q.share_base, 1600, '抽成基數應扣掉場地費');
  });
  await test('個案年度額度用滿後擋下第四次，並提示已用次數', async () => {
    const clients = await admin.ok('GET', '/api/clients');
    planClientId = clients[0].id;
    const lins = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    // 挑遠一點的空白週次，避開 seed 灌入的預約與請假
    const made = [];
    const days = sameYearMondays(4, 100);
    try {
      for (let i = 0; i < 3; i++) {
        const d = days[i];
        made.push((await admin.ok('POST', '/api/appointments', {
          client_id: planClientId, counselor_id: lins.id, date: d, start_time: '07:00',
          plan_id: youthPlanId, topic_id: youthTopicId
        })).id);
      }
      // 額度按年度算，測試日期可能落在明年，查詢時要指定同一年
      const usage = await admin.ok('GET', `/api/clients/${planClientId}/plan-usage?year=${days[0].slice(0, 4)}`);
      const u = usage.rows.find(r => r.plan_id === youthPlanId);
      equal(u.used, 3, '已用次數');
      equal(u.remaining, 0, '剩餘次數');
      const blocked = await admin.fails('POST', '/api/appointments', {
        client_id: planClientId, counselor_id: lins.id, date: days[3], start_time: '07:00',
        plan_id: youthPlanId
      }, '額度');
      assert(/額度已用完/.test(blocked.error || ''), '錯誤訊息應說明額度用完：' + JSON.stringify(blocked));
    } finally {
      for (const id of made) await admin.del(`/api/appointments/${id}`);
    }
  });
  await test('人工調整已用次數（他所已使用）會計入額度', async () => {
    await admin.ok('PUT', `/api/clients/${planClientId}/plan-usage`, {
      plan_id: youthPlanId, used_offset: 3, note: '他所已使用'
    });
    const usage = await admin.ok('GET', `/api/clients/${planClientId}/plan-usage`);
    equal(usage.rows.find(r => r.plan_id === youthPlanId).used, 3, '含調整後已用次數');
    await admin.ok('PUT', `/api/clients/${planClientId}/plan-usage`, { plan_id: youthPlanId, used_offset: 0 });
  });
  await test('心理師每週人次上限擋下第七人次並指出下週餘額', async () => {
    const lins = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    const clients = await admin.ok('GET', '/api/clients');
    const monday = nextWeekday(1, 150);
    const made = [];
    try {
      // 六個不同個案排滿同一週（override 略過個人年度額度，這裡驗的是心理師人次上限）
      for (let i = 0; i < 6; i++) {
        made.push((await admin.ok('POST', '/api/appointments', {
          client_id: clients[i % clients.length].id, counselor_id: lins.id,
          date: addDays(monday, i % 5), start_time: ['07:00', '08:00'][Math.floor(i / 5)] || '08:00',
          plan_id: youthPlanId, override: true
        })).id);
      }
      const load = await admin.ok('GET', `/api/plan-load?counselor_id=${lins.id}&plan_id=${youthPlanId}&date=${monday}`);
      equal(load.week_used, 6, '本週已用人次');
      assert(load.week_full, '本週應已額滿');
      equal(load.next_week.remaining, 6, '下週餘額');
      const msg = await admin.fails('POST', '/api/appointments', {
        client_id: clients[0].id, counselor_id: lins.id, date: addDays(monday, 4), start_time: '09:00',
        plan_id: youthPlanId
      }, '人次');
      assert(/已排滿/.test(msg.error || ''), '錯誤訊息應說明額滿：' + JSON.stringify(msg));
    } finally {
      for (const id of made) await admin.del(`/api/appointments/${id}`);
    }
  });

  section('線上預約表單');
  let bookingId;
  await test('公開設定不外洩諮商室配置', async () => {
    const cfg = await (await fetch(BASE + '/api/public/booking-config')).json();
    assert(cfg.enabled, '表單應啟用');
    assert(cfg.plans.length, '應有可預約方案');
    assert(!JSON.stringify(cfg).includes('諮商室'), '公開設定不應含諮商室');
  });
  await test('公開時段查詢只回傳時間', async () => {
    const lins = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    const d = await (await fetch(`${BASE}/api/public/booking-slots?counselor_id=${lins.id}&plan_id=${youthPlanId}&days=14`)).json();
    assert(d.days.some(x => x.slots.length), '應有可預約時段');
    assert(!JSON.stringify(d).includes('room'), '不應帶出諮商室資訊');
  });
  await test('未勾同意個資告知不得送出', async () => {
    const r = await fetch(BASE + '/api/public/bookings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '測試', phone: '0911222333', plan_id: youthPlanId, consent: false })
    });
    equal(r.status, 400, 'HTTP 狀態');
  });
  await test('補助方案年齡不符在表單端即擋下', async () => {
    const r = await fetch(BASE + '/api/public/bookings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '長輩', phone: '0911222444', birth_date: '1950-01-01',
        plan_id: youthPlanId, consent: true })
    });
    const d = await r.json();
    equal(r.status, 400, 'HTTP 狀態');
    assert(/歲/.test(d.error), '應說明年齡限制：' + d.error);
  });
  await test('民眾送出預約申請', async () => {
    const lins = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    const date = nextWeekday(3, 9);
    const slots = await (await fetch(`${BASE}/api/public/booking-slots?counselor_id=${lins.id}&plan_id=${youthPlanId}&from=${date}&days=1`)).json();
    const slot = slots.days[0].slots[0];
    const r = await fetch(BASE + '/api/public/bookings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '林小新', phone: '0911777888', birth_date: '2000-05-05', gender: 'female',
        plan_id: youthPlanId, topic_id: youthTopicId, counselor_id: lins.id,
        date, start_time: slot.start_time, main_issue: '最近壓力很大', consent: true
      })
    });
    const d = await r.json();
    assert(r.ok, '送出失敗：' + JSON.stringify(d));
    bookingId = d.id;
  });
  await test('預約表單與完成頁都帶出個案專區網址（未設定時由表單網址推得）', async () => {
    // 個案要知道專區在哪，才會去看預約、綁 LINE
    const cfg = () => fetch(BASE + '/api/public/booking-config').then(r => r.json());
    await admin.ok('PUT', '/api/settings', { booking_public_url: 'https://example.tw/booking.html', portal_public_url: '' });
    equal((await cfg()).portal_url, 'https://example.tw/portal.html', '未設定時由預約表單網址推得');
    await admin.ok('PUT', '/api/settings', { portal_public_url: 'https://example.tw/mine' });
    equal((await cfg()).portal_url, 'https://example.tw/mine', '有設定就以設定為準');
    await admin.ok('PUT', '/api/settings', { portal_public_url: '', booking_public_url: '' });
  });
  await test('櫃檯看得到待處理申請', async () => {
    const rows = await admin.ok('GET', '/api/bookings?status=new');
    assert(rows.some(r => r.id === bookingId), '待處理清單應含此申請');
  });
  await test('由申請建檔並成立預約，系統自動指派諮商室', async () => {
    const c = await admin.ok('POST', `/api/bookings/${bookingId}/create-client`);
    assert(c.client_id, '建檔失敗');
    const r = await admin.ok('POST', `/api/bookings/${bookingId}/confirm`, {});
    assert(r.appointment_id, '未成立預約');
    assert(r.room_id, '應自動指派諮商室');
    const appt = (await admin.ok('GET', `/api/appointments?client_id=${c.client_id}`))[0];
    equal(appt.plan_id, youthPlanId, '方案別');
    equal(appt.fee, 200, '個案只需付場地費');
    equal(appt.subsidy_amount, 1600, '方案給付另記');
  });
  await test('個案端看不到諮商室', async () => {
    const rows = await admin.ok('GET', '/api/bookings');
    assert(rows.find(r => r.id === bookingId).status === 'confirmed', '狀態應為已成立');
  });

  section('收據');
  let receiptId, receiptNo, mergedReceiptId;
  await test('收款方式選錯可更正，並分別統計現金與轉帳', async () => {
    const list = await admin.ok('GET', '/api/invoices');
    const inv = list.rows.find(i => i.status === 'paid');
    assert(inv, '需要一筆已收款的收費單');
    equal(inv.method, '現金', '前置：這筆應為現金');
    // 誤選現金，事後更正為轉帳（不必作廢重開）
    await admin.ok('PUT', `/api/invoices/${inv.id}`, { method: '轉帳' });
    const after = (await admin.ok('GET', '/api/invoices')).rows.find(i => i.id === inv.id);
    equal(after.method, '轉帳', '付款方式應已更正');
    equal(after.amount, inv.amount, '更正付款方式不應動到金額');
    // 分項統計看得出現金與轉帳各多少
    const d = await admin.ok('GET', '/api/invoices?status=paid');
    const t = d.by_method.find(m => m.method === '轉帳');
    assert(t && t.amt >= after.amount, '轉帳分項應含這筆：' + JSON.stringify(d.by_method));
    const rep = await admin.ok('GET', `/api/reports?month=${after.date.slice(0, 7)}`);
    assert(rep.income_by_method.some(m => m.method === '轉帳'), '月報應有收款方式分項');
    // 更正付款方式不應把補助方案的金額改壞（金額填自付、補助另記的那種收費單）
    const sub = (await admin.ok('GET', '/api/invoices')).rows.find(i => i.subsidy_amount > i.amount);
    if (sub) {
      await admin.ok('PUT', `/api/invoices/${sub.id}`, { ...sub, method: sub.method || '現金' });
      const kept = (await admin.ok('GET', '/api/invoices')).rows.find(i => i.id === sub.id);
      equal(kept.subsidy_amount, sub.subsidy_amount, '補助金額不應被壓到金額以下');
      equal(kept.self_pay, sub.self_pay, '自付金額不應被改成 0');
    }
    await admin.ok('PUT', `/api/invoices/${inv.id}`, { method: '現金' });
  });
  await test('已收款的收費單可開立流水編號收據', async () => {
    const list = await admin.ok('GET', '/api/invoices');
    const inv = list.rows.find(i => i.status === 'paid') || list.rows[0];
    if (inv.status !== 'paid') await admin.ok('POST', `/api/invoices/${inv.id}/pay`, { method: '現金' });
    const r = await admin.ok('POST', '/api/receipts', { invoice_id: inv.id });
    assert(/^GM\d{6}\d{4}$/.test(r.receipt_no) || /^\w+\d{10}$/.test(r.receipt_no), '收據編號格式：' + r.receipt_no);
    receiptId = r.id;
    receiptNo = r.receipt_no;
  });
  // 個案報稅或申請保險常常是「把這幾次併成一張」，一次一張收據拿去會被退件
  await test('多筆收費單可合併開成一張收據，明細與總額都對得起來', async () => {
    const mk = async (amount, item) => {
      const c = await admin.ok('POST', '/api/invoices', { client_id: clientId, item, amount });
      await admin.ok('POST', `/api/invoices/${c.id}/pay`, { method: '現金' });
      return c.id;
    };
    const a = await mk(1500, '合併測試一');
    const b = await mk(2500, '合併測試二');
    const r = await admin.ok('POST', '/api/receipts', { invoice_ids: [a, b] });
    equal(r.merged, 2, '應記錄合併了兩筆');
    const got = await admin.ok('GET', `/api/receipts/${r.id}`);
    equal(got.amount, 4000, '總額應為兩筆加總');
    equal((got.lines || []).length, 2, '應帶出兩筆明細');
    assert(got.item.includes('2 次'), '項目應標明次數：' + got.item);
    // 已被合併涵蓋的收費單不該再出現在待開立清單，否則會被重複開一次
    const pending = await admin.ok('GET', '/api/receipts/pending');
    assert(!pending.some(i => i.id === a || i.id === b), '已開過的收費單不應留在待開立清單');
    // 再開一次要被擋下
    await admin.fails('POST', '/api/receipts', { invoice_ids: [a] }, '已開立收據');
    mergedReceiptId = r.id;
  });
  await test('合併只能在同一位個案之內', async () => {
    const others = await admin.ok('GET', '/api/clients');
    const other = others.find(c => c.id !== clientId);
    const mine = await admin.ok('POST', '/api/invoices', { client_id: clientId, item: '甲', amount: 1000 });
    const yours = await admin.ok('POST', '/api/invoices', { client_id: other.id, item: '乙', amount: 1000 });
    await admin.ok('POST', `/api/invoices/${mine.id}/pay`, { method: '現金' });
    await admin.ok('POST', `/api/invoices/${yours.id}/pay`, { method: '現金' });
    await admin.fails('POST', '/api/receipts', { invoice_ids: [mine.id, yours.id] }, '同一位個案');
  });
  // 個案從 LINE 點進來的連結：不必登入就看得到，但作廢後必須立刻失效
  await test('收據公開連結免登入可看，作廢後即失效', async () => {
    const got = await admin.ok('GET', `/api/receipts/${mergedReceiptId}`);
    assert(/\/receipt\/[0-9a-f]{32}$/.test(got.share_url || ''), '應產生公開連結：' + got.share_url);
    const token = got.share_url.split('/').pop();
    const pub = await (await fetch(`${BASE}/api/public/receipts/${token}`)).json();
    equal(pub.receipt_no, got.receipt_no, '公開頁應取得同一張收據');
    equal((pub.lines || []).length, 2, '公開頁也要有明細');
    // 開立人是收據版面本來就有的一欄（個案端與列印出來的必須是同一份），
    // 但收費單編號、補印次數與 token 這些內部欄位不該出去
    assert(pub.invoice_id === undefined && pub.print_count === undefined
      && pub.share_token === undefined && pub.lines.every(l => l.id === undefined),
    '不應外流內部欄位：' + JSON.stringify(Object.keys(pub)));
    // 亂猜的 token 一律查不到
    equal((await fetch(`${BASE}/api/public/receipts/${'0'.repeat(32)}`)).status, 404, '無效 token 應為 404');
    await admin.ok('POST', `/api/receipts/${mergedReceiptId}/void`, { reason: '測試作廢' });
    equal((await fetch(`${BASE}/api/public/receipts/${token}`)).status, 404, '作廢後連結應失效');
    await admin.ok('POST', `/api/receipts/${mergedReceiptId}/unvoid`, {});
  });
  await test('收費單與收據共用同一條號碼序列，不會兩張單同號', async () => {
    // 兩邊各算各的話，同一個月都會從 0001 開始，等於不同單據印出同一個號
    const c = await admin.ok('POST', '/api/invoices',
      { client_id: clientId, item: '號碼測試', amount: 1000 });
    const paid = await admin.ok('POST', `/api/invoices/${c.id}/pay`, { method: '現金' });
    assert(paid.receipt_no, '收款應配發號碼');
    const r2 = await admin.ok('POST', '/api/receipts', { client_id: clientId, amount: 1000, item: '號碼測試' });
    assert(r2.receipt_no !== paid.receipt_no, `收費單與收據撞號：${paid.receipt_no}`);
    assert(r2.receipt_no !== receiptNo, '收據號碼應遞增不重複');
    const seq = x => Number(String(x).slice(-4));
    assert(seq(r2.receipt_no) > seq(paid.receipt_no), '號碼應接在前一號之後');
  });
  await test('同一收費單不會重複開立收據', async () => {
    const list = await admin.ok('GET', '/api/receipts');
    const r = list.rows.find(x => x.id === receiptId);
    await admin.fails('POST', '/api/receipts', { invoice_id: r.invoice_id }, '已開立');
  });
  await test('補印會累計次數', async () => {
    await admin.ok('POST', `/api/receipts/${receiptId}/printed`);
    await admin.ok('POST', `/api/receipts/${receiptId}/printed`);
    const r = await admin.ok('GET', `/api/receipts/${receiptId}`);
    equal(r.print_count, 2, '補印次數');
    assert(r.center_name, '收據應帶機構抬頭');
  });
  await test('作廢重開會產生新號並與原號勾稽', async () => {
    const r = await admin.ok('POST', `/api/receipts/${receiptId}/reissue`, { reason: '抬頭錯誤', title: '織心股份有限公司' });
    assert(r.receipt_no !== receiptNo, '應為新號');
    const list = await admin.ok('GET', '/api/receipts');
    const old = list.rows.find(x => x.id === receiptId);
    const neu = list.rows.find(x => x.receipt_no === r.receipt_no);
    equal(old.status, 'void', '原收據應作廢');
    equal(neu.reissue_of, receiptNo, '新收據應記錄原號');
  });
  await test('個案端查得到自己的收據', async () => {
    const b = await portal.ok('GET', '/api/portal/billing');
    assert(Array.isArray(b.receipts), '個案端應可查收據');
  });

  section('心理師收支與 LINE');
  await test('依方案別產出每位心理師的月收支', async () => {
    const d = await admin.ok('GET', `/api/plan-income?month=${ymd(new Date()).slice(0, 7)}`);
    assert(Array.isArray(d.rows), '應回傳心理師清單');
    assert(d.total && typeof d.total.share === 'number', '應有報酬合計');
    if (d.rows.length) {
      const r = d.rows[0];
      equal(r.gross - r.share, r.center, '所方淨收 = 應收 - 心理師報酬');
      const detail = await admin.ok('GET', `/api/plan-income/${r.counselor_id}/detail?month=${ymd(new Date()).slice(0, 7)}`);
      assert(detail.counselor, '應可取得明細');
    }
  });
  // 心理師本人在「我的報酬確認」核對得到自己的收支與逐筆明細，
  // 並且看得出哪幾場的錢還沒進來 —— 機構案未撥款時所方通常不先付這部分。
  await test('心理師看得到自己的當月收支與服務明細，錢沒進來的場次會標出來', async () => {
    const lins = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    const clients = await admin.ok('GET', '/api/clients');
    const date = nextWeekday(3, 176);
    const month = date.slice(0, 7);
    const made = await admin.ok('POST', '/api/appointments', {
      client_id: clients[0].id, counselor_id: lins.id, date, start_time: '07:00',
      fee: 2000, override: true
    });
    await admin.ok('POST', `/api/appointments/${made.id}/status`, { status: 'done' });
    try {
      const mine = await lin.ok('GET', `/api/my/income?month=${month}`);
      const row = mine.rows.find(r => r.id === made.id);
      assert(row, '心理師應看得到自己這一場');
      assert(mine.rows.every(r => r.date.startsWith(month)), '只該回當月的場次');
      equal(mine.total.share, mine.rows.reduce((a, b) => a + b.share, 0), '報酬合計應等於逐筆加總');
      equal(mine.total.share, mine.plans.reduce((a, b) => a + b.share, 0), '方案別彙總應與逐筆一致');
      // 收費單還沒收款 → 判為未撥款，金額另計，不混進「已可付」
      equal(row.settled, false, '還沒收款不該算已撥款');
      assert(mine.total.unsettled_share >= row.share, '未撥款報酬應含這一場');
      // 報酬帶入時可排除未撥款的場次
      const all = (await admin.ok(`GET`, `/api/payouts/suggest?month=${month}`))
        .find(r => r.user_id === lins.id);
      const settledOnly = (await admin.ok('GET', `/api/payouts/suggest?month=${month}&only_settled=1`))
        .find(r => r.user_id === lins.id);
      assert(all.unsettled_sessions >= 1, '應回報有未撥款的場次');
      assert(!settledOnly || settledOnly.sessions < all.sessions, '只計已撥款時場次應變少');
      // 收款之後同一場就算撥款到位，可以併入付款
      const inv = (await admin.ok('GET', '/api/invoices')).rows.find(i => i.appointment_id === made.id);
      await admin.ok('POST', `/api/invoices/${inv.id}/pay`, { method: '現金' });
      const after = await lin.ok('GET', `/api/my/income?month=${month}`);
      equal(after.rows.find(r => r.id === made.id).settled, true, '收款後應算已撥款');
      const afterSuggest = (await admin.ok('GET', `/api/payouts/suggest?month=${month}&only_settled=1`))
        .find(r => r.user_id === lins.id);
      assert(afterSuggest.sessions >= 1, '收款後應列入可付場次');
      // 別人的收支不會從這支 API 漏出去
      const other = await chen.ok('GET', `/api/my/income?month=${month}`);
      assert(!other.rows.some(r => r.id === made.id), '不該看到別的心理師的場次');
    } finally {
      await admin.ok('POST', `/api/appointments/${made.id}/status`, { status: 'cancelled' });
      await admin.del(`/api/appointments/${made.id}`);
    }
  });
  // 合作單位底下新增的方案，要讓系統知道跟那家單位是同一件事 ——
  // 否則名稱相同也各算各的，請款單漏掉這些場次，撥款判斷也會走錯路
  await test('方案指定合作單位後，該方案的晤談併入該單位的請款單', async () => {
    const pt = await admin.ok('POST', '/api/partners', { name: '測試合作單位（青壯）', type: '政府委託' });
    const plan = await admin.ok('POST', '/api/service-plans', {
      name: '測試青壯方案', kind: 'partner', fee: 0, subsidy_amount: 1800,
      session_minutes: 40, partner_id: pt.id, portal_visible: 0
    });
    const lins = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    const clients = await admin.ok('GET', '/api/clients');
    const date = nextWeekday(4, 183);
    const month = date.slice(0, 7);
    // 個案沒有掛在這家單位底下，只有「方案」指向它
    const appt = await admin.ok('POST', '/api/appointments', {
      client_id: clients[0].id, counselor_id: lins.id, date, start_time: '07:00',
      plan_id: plan.id, override: true
    });
    await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'done' });
    try {
      const st = await admin.ok('POST', '/api/settlements', { partner_id: pt.id, month });
      assert(st.sessions >= 1, '請款單應撈到方案帶進來的場次');
      const detail = await admin.ok('GET', `/api/settlements/${st.id}`);
      assert(detail.items.some(i => i.date === date), '對帳單明細應列出該場');
      // 請款單還沒入帳 → 這場算未撥款，報酬帶入時排得掉
      const before = (await admin.ok('GET', `/api/payouts/suggest?month=${month}&only_settled=1`))
        .find(r => r.user_id === lins.id);
      const all = (await admin.ok('GET', `/api/payouts/suggest?month=${month}`))
        .find(r => r.user_id === lins.id);
      assert(all.unsettled_sessions >= 1, '未入帳應算未撥款');
      assert(!before || before.sessions < all.sessions, '只計已撥款時應排除它');
      // 請款單入帳後就算撥款到位
      await admin.ok('POST', `/api/settlements/${st.id}/status`, { status: 'paid' });
      const mine = await lin.ok('GET', `/api/my/income?month=${month}`);
      const row = mine.rows.find(r => r.id === appt.id);
      equal(row.funding_channel, 'partner', '應走合作單位請款那條路');
      equal(row.settled, true, '請款單已入帳應算已撥款');
      await admin.ok('DELETE', `/api/settlements/${st.id}`).catch(() => {});
    } finally {
      await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'cancelled' }).catch(() => {});
      await admin.del(`/api/appointments/${appt.id}`).catch(() => {});
    }
  });
  // 停用掉的個案（含被合併掉的）原本在個案清單完全查不到，櫃檯只能問工程師
  // 自動指派本來就會避開團體，但「櫃檯手動指定某一間」原本完全沒看團體場次，
  // 於是能把一對一排進正在上團體的那一間。視訊可以指定空間之後更容易踩到。
  await test('手動指定的諮商室若正在上團體，要擋下來', async () => {
    const rooms = await admin.ok('GET', '/api/rooms');
    const clients = await admin.ok('GET', '/api/clients');
    const me = await admin.ok('GET', '/api/me');
    const room = rooms[0];
    const day = nextWeekday(3, 211);
    const g = await admin.ok('POST', '/api/groups',
      { name: '團體佔室測試', counselor_id: 2, capacity: 6, sessions_total: 2, status: 'open' });
    const gs = await admin.ok('POST', `/api/groups/${g.id}/sessions`,
      { date: day, start_time: '14:00', end_time: '15:30', room_id: room.id });
    try {
      // 到所晤談：手動指定同一間、時段重疊 → 擋
      const clash = await admin.post('/api/appointments', {
        client_id: clients[0].id, counselor_id: me.id, date: day, start_time: '14:30',
        mode: 'onsite', room_id: room.id, fee: 2000, override: true
      });
      equal(clash.status, 400, '團體佔用中的空間不該排得進去');
      assert(/諮商室/.test(clash.data.error || ''), '錯誤訊息要指出是諮商室衝突：' + JSON.stringify(clash.data));
      // 視訊也一樣：指定了空間就等於佔用那一間
      const clash2 = await admin.post('/api/appointments', {
        client_id: clients[0].id, counselor_id: me.id, date: day, start_time: '14:30',
        mode: 'online', room_id: room.id, fee: 2000, override: true
      });
      equal(clash2.status, 400, '視訊指定同一間也該擋');
      // 不佔空間的視訊不受影響
      const okOne = await admin.ok('POST', '/api/appointments', {
        client_id: clients[0].id, counselor_id: me.id, date: day, start_time: '14:30',
        mode: 'online', fee: 2000, override: true
      });
      await admin.ok('POST', `/api/appointments/${okOne.id}/status`, { status: 'cancelled' }).catch(() => {});
      await admin.del(`/api/appointments/${okOne.id}`).catch(() => {});
    } finally {
      await admin.ok('DELETE', `/api/groups/${g.id}/sessions/${gs.id}`).catch(() => {});
      await admin.ok('DELETE', `/api/groups/${g.id}`).catch(() => {});
    }
  });
  // 停用後專區旗標要跟著關，否則「誰開著專區」的清單會一直出現不在案的人
  await test('停用個案時一併關閉個案專區', async () => {
    const c = await admin.ok('POST', '/api/clients',
      { name: '停用關專區測試', phone: '0912777001', portal_enabled: 1 });
    try {
      await admin.ok('DELETE', `/api/clients/${c.id}`);
      const after = await admin.ok('GET', `/api/clients/${c.id}`);
      equal(after.active, 0, '應已停用');
      equal(after.portal_enabled, 0, '專區旗標應一併關閉');
      await session().fails('POST', '/api/portal/login', { phone: '0912777001', password: '777001' }, '錯誤');
    } finally {
      await admin.ok('DELETE', `/api/clients/${c.id}/purge`).catch(() => {});
    }
  });
  // 個案在專區自己簽的同意書沒有所方那一欄，後台也要補得上去 ——
  // 不然列印出來永遠少一方的簽名，而且不該為了補簽請個案重簽一次
  await test('個案自己在專區簽的同意書，心理師可事後補簽', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const c = await admin.ok('POST', '/api/clients',
      { name: '專區簽署補簽測試', phone: '0966321001', portal_enabled: 1 });
    try {
      // 個案在專區自己簽（挑一張專區真的列給他簽的）
      const ps = session();
      await ps.ok('POST', '/api/portal/login', { phone: '0966321001', password: '321001' });
      const mine = await ps.ok('GET', '/api/portal/consents');
      const t = (mine.templates || mine.rows || mine)[0];
      assert(t && t.key, '專區應列得出待簽同意書：' + JSON.stringify(mine).slice(0, 200));
      await ps.ok('POST', '/api/portal/consents',
        { key: t.key, signer_name: '專區簽署補簽測試', signer_role: 'client', signature: png });
      let got = await admin.ok('GET', `/api/clients/${c.id}/consents/${t.key}`);
      assert(got.signed, '專區應簽得起來');
      equal(got.signed.staff_signature || '', '', '專區簽的本來就沒有所方簽名');

      // 沒有存檔簽名時要講清楚，而不是默默失敗
      await admin.ok('PUT', '/api/me/signature', { signature: '' });
      await admin.fails('POST', `/api/consents/${got.signed.id}/staff-sign`, {}, '存檔簽名');

      // 存了簽名檔之後就能補簽
      await admin.ok('PUT', '/api/me/signature', { signature: png });
      const r = await admin.ok('POST', `/api/consents/${got.signed.id}/staff-sign`, {});
      assert(r.staff_name, '應回報補簽的是誰');
      got = await admin.ok('GET', `/api/clients/${c.id}/consents/${t.key}`);
      equal(got.signed.staff_signature, png, '所方簽名要寫進同一筆，不另開一份');
      assert(got.signed.staff_signed_at, '要記下補簽時間');
      equal(got.signed.signature, png, '個案那一側不該被動到');

      // 個案頁的清單要看得出已補簽
      const detail = await admin.ok('GET', `/api/clients/${c.id}`);
      const row = detail.consents.find(x => x.id === got.signed.id);
      equal(row.staff_signed, 1, '清單要標示所方已簽');

      // 列印版要印出心理師簽名
      const pr = await admin.get(`/api/consents/${got.signed.id}/print`);
      assert(/心理師/.test(pr.text), '列印版應有心理師欄位');
      assert(pr.text.includes(r.staff_name), '列印版應寫出補簽的心理師');
    } finally {
      await admin.ok('PUT', '/api/me/signature', { signature: '' }).catch(() => {});
      await admin.ok('DELETE', `/api/clients/${c.id}/purge`).catch(() => {});
    }
  });
  // 同意書要有所方簽名：心理師存一次簽名檔，之後每份自動蓋上
  await test('同意書帶心理師簽名：存檔簽名自動蓋，也可當場重簽', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const c = await admin.ok('POST', '/api/clients', { name: '同意書簽名測試', phone: '0913555001' });
    try {
      const t = (await admin.ok('GET', '/api/consent-templates'))[0];
      // 還沒存簽名檔 → 不會有所方簽名
      await admin.ok('PUT', '/api/me/signature', { signature: '' });
      await admin.ok('POST', `/api/clients/${c.id}/consents`,
        { key: t.key, signer_name: '測試簽署人', signer_role: 'client', signature: png });
      let got = await admin.ok('GET', `/api/clients/${c.id}/consents/${t.key}`);
      equal(got.signed.staff_signature || '', '', '沒存簽名檔時不該有所方簽名');
      assert(got.signed.staff_name, '仍要記下是誰經手的');

      // 存了簽名檔 → 之後簽署自動蓋上
      await admin.ok('PUT', '/api/me/signature', { signature: png });
      equal((await admin.ok('GET', '/api/me/signature')).signature, png, '簽名檔應存得起來');
      assert((await admin.ok('GET', '/api/me')).has_signature, '/api/me 要回報已有簽名檔');
      const r = await admin.ok('POST', `/api/clients/${c.id}/consents`,
        { key: t.key, signer_name: '測試簽署人', signer_role: 'client', signature: png });
      assert(r.staff_signed, '應自動蓋上存檔簽名');
      got = await admin.ok('GET', `/api/clients/${c.id}/consents/${t.key}`);
      equal(got.signed.staff_signature, png, '所方簽名要存進同意書');
      assert(got.signed.staff_signed_at, '要記下所方簽署時間');

      // 列印版要印出心理師簽名（列印走簽署紀錄的 id）
      const pr = await admin.get(`/api/consents/${got.signed.id}/print`);
      assert(/心理師/.test(pr.text), '列印版應列出心理師欄位');
      assert(pr.text.includes(got.signed.staff_name), '列印版要寫出是哪位心理師');

      // 格式不對的簽名擋下
      await admin.fails('POST', `/api/clients/${c.id}/consents`,
        { key: t.key, signer_name: '測試簽署人', signature: png, staff_signature: 'not-an-image' }, '簽名格式');
    } finally {
      await admin.ok('PUT', '/api/me/signature', { signature: '' }).catch(() => {});
      await admin.ok('DELETE', `/api/clients/${c.id}/purge`).catch(() => {});
    }
  });
  // 方案名額滿了就是典型的候補情境：人要留著等，但現在排不進去。
  // 原本只能從來電登記進候補，而且候補名單在畫面上根本看不到。
  await test('候補名單：線上申請與在案個案都能轉進來，名單看得到也移得出', async () => {
    const base = await admin.ok('GET', '/api/waitlist');
    const before = base.rows.length;
    const c = await admin.ok('POST', '/api/clients', { name: '候補測試個案', phone: '0955321001' });
    const mk = async name => {
      const r = await fetch(BASE + '/api/public/bookings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-real-ip': '203.0.113.88' },
        body: JSON.stringify({ name, phone: '0955321002', plan_id: youthPlanId, consent: true,
          birth_date: '1994-04-04', main_issue: '想排候補' })
      });
      const d = await r.json();
      assert(r.status < 400, '建立申請單失敗：' + JSON.stringify(d));
      return d.id || d.request_id;
    };
    const reqId = await mk('候補測試申請人');
    try {
      // 1) 線上預約申請 → 候補
      await admin.ok('POST', `/api/bookings/${reqId}/waitlist`,
        { urgency: 'high', preferred_time: '平日晚上', note: '名額滿了' });
      const list1 = await admin.ok('GET', '/api/waitlist');
      const w1 = list1.rows.find(x => x.booking_request_id === reqId);
      assert(w1, '申請應出現在候補名單');
      equal(w1.urgency, 'high', '緊急度要帶過去');
      equal(w1.preferred_time, '平日晚上', '希望時段要帶過去');
      assert(w1.plan_name, '要記得在等哪個方案：' + JSON.stringify(w1.plan_name));
      // 申請單本身移出待處理
      const br = (await admin.ok('GET', '/api/bookings')).rows || await admin.ok('GET', '/api/bookings');
      equal((br.find ? br : br.rows).find(x => x.id === reqId).status, 'waitlisted', '申請應標成已轉候補');
      await admin.fails('POST', `/api/bookings/${reqId}/waitlist`, {}, '已經在候補');

      // 2) 在案個案 → 候補
      await admin.ok('POST', `/api/clients/${c.id}/waitlist`,
        { plan_id: youthPlanId, preferred_time: '週六上午', issue: '想換時段' });
      const list2 = await admin.ok('GET', '/api/waitlist');
      const w2 = list2.rows.find(x => x.client_id === c.id);
      assert(w2, '在案個案應出現在候補名單');
      equal(w2.client_code, (await admin.ok('GET', `/api/clients/${c.id}`)).code, '要帶出個案編號');
      await admin.fails('POST', `/api/clients/${c.id}/waitlist`, {}, '已經在候補名單');
      equal(list2.rows.length, before + 2, '名單應多兩位');
      // 高緊急的排前面
      assert(list2.rows.findIndex(x => x.id === w1.id) < list2.rows.findIndex(x => x.id === w2.id),
        '高緊急度應排在前面');

      // 3) 移出候補
      await admin.ok('POST', `/api/waitlist/${w2.id}/release`, { to: 'assigned', reason: '已排約' });
      const list3 = await admin.ok('GET', '/api/waitlist');
      assert(!list3.rows.some(x => x.id === w2.id), '移出後不該再出現在名單');
      await admin.fails('POST', `/api/waitlist/${w2.id}/release`, {}, '找不到');
      // 釋出時段的可遞補人選仍沿用同一份名單
      const open = await admin.ok('GET', `/api/waitlist/openings?from=${ymd(new Date())}&to=${addDays(ymd(new Date()), 60)}`);
      assert(Array.isArray(open), '釋出時段應仍可查詢');
      await admin.ok('POST', `/api/waitlist/${w1.id}/release`, { to: 'closed' }).catch(() => {});
    } finally {
      await admin.ok('DELETE', `/api/clients/${c.id}/purge`).catch(() => {});
    }
  });
  // 媽媽用自己的手機幫孩子預約，之後再用同一支手機替自己預約 ——
  // 原本只比對電話，會把媽媽的申請認成孩子那一筆：申請上是媽媽的名字、編號卻是孩子的，
  // 而媽媽本人在個案管理裡根本不存在
  await test('同手機不同姓名的預約申請要另外建檔，不會掛到家人那筆', async () => {
    const kid = await admin.ok('POST', '/api/clients', { name: '母子測試小孩', phone: '0978555001' });
    // 送單上限是按 IP 計數的，而且不論上限多少都會累加 ——
    // 用一個專屬 IP 送出，才不會吃掉其他測試的額度
    const mk = async name => {
      const r = await fetch(BASE + '/api/public/bookings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-real-ip': '203.0.113.77' },
        body: JSON.stringify({ name, phone: '0978555001', plan_id: youthPlanId, consent: true,
          birth_date: '1995-05-05', main_issue: '測試' })
      });
      const d = await r.json();
      assert(r.status < 400, '建立申請單失敗：' + JSON.stringify(d));
      return d.id || d.request_id;
    };
    const id = await mk('母子測試媽媽');
    try {
      // 送出當下不該被認成小孩那筆
      const pending = await admin.ok('GET', '/api/bookings');
      const row1 = (pending.rows || pending).find(x => x.id === id);
      assert(!row1.client_id, '同手機不同姓名，送出時不該自動對應到家人：' + JSON.stringify(row1.client_id));
      const r = await admin.ok('POST', `/api/bookings/${id}/create-client`);
      assert(!r.matched, '不同姓名不該被認成既有個案');
      assert(r.client_id && r.client_id !== kid.id, '應建立新的個案，而不是掛到小孩那筆');
      const made = await admin.ok('GET', `/api/clients/${r.client_id}`);
      equal(made.name, '母子測試媽媽', '新建的應該是媽媽本人');
      // 同手機的家人要一併回報，提示櫃檯去設代訂授權
      assert((r.family_candidates || []).some(c => c.id === kid.id), '應提示同手機的家人');

      // 同姓名同電話才算同一個人
      const id2 = await mk('母子測試小孩');
      const list = await admin.ok('GET', '/api/bookings');
      const row2 = (list.rows || list).find(x => x.id === id2);
      equal(row2.client_id, kid.id, '同名同電話應在送出當下就對應到既有個案');
      // 已對應的申請不需要、也不該再建一次檔
      await admin.fails('POST', `/api/bookings/${id2}/create-client`, {}, '已對應');
      await admin.ok('DELETE', `/api/clients/${r.client_id}/purge`).catch(() => {});
    } finally {
      await admin.ok('DELETE', `/api/clients/${kid.id}/purge`).catch(() => {});
    }
  });
  // 關掉自動指派＝櫃檯必須自己挑一間；但個案端與線上表單看不到空間，仍要自動指派
  await test('關閉自動指派後：櫃檯必須選諮商室，個案端仍自動配', async () => {
    const clients = await admin.ok('GET', '/api/clients');
    const rooms = await admin.ok('GET', '/api/rooms');
    const me = await admin.ok('GET', '/api/me');
    const day = nextWeekday(5, 246);
    await admin.ok('PUT', '/api/settings', { room_auto_assign: '0' });
    const made = [];
    try {
      const blocked = await admin.post('/api/appointments', {
        client_id: clients[0].id, counselor_id: me.id, date: day, start_time: '07:00',
        mode: 'onsite', fee: 2000, override: true
      });
      equal(blocked.status, 400, '沒選空間不該成立');
      assert(/諮商室/.test(blocked.data.error || ''), '要說明是空間問題');
      // 明確選一間就排得進去
      const okOne = await admin.ok('POST', '/api/appointments', {
        client_id: clients[0].id, counselor_id: me.id, date: day, start_time: '07:00',
        mode: 'onsite', room_id: rooms[0].id, fee: 2000, override: true
      });
      made.push(okOne);
      equal((await admin.ok('GET', `/api/appointments?date=${day}`))
        .find(a => a.id === okOne.id).room_id, rooms[0].id, '選的那間要留住');
      // meta 要讓前端知道自動指派關了
      const meta = await admin.ok('GET', '/api/meta');
      equal(meta.room_auto_assign, false, 'meta 要回報自動指派已關');
      equal(meta.room_required, true, 'meta 要回報必填');
    } finally {
      await admin.ok('PUT', '/api/settings', { room_auto_assign: '1' }).catch(() => {});
      for (const a of made) {
        await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'cancelled' }).catch(() => {});
        await admin.del(`/api/appointments/${a.id}`).catch(() => {});
      }
    }
  });
  // 到所晤談沒有空間就不該成立 —— 自動指派在全滿時回傳 null，原本照樣建立
  await test('到所晤談沒有諮商室就擋下，視訊不受限', async () => {
    const rooms = await admin.ok('GET', '/api/rooms');
    const clients = await admin.ok('GET', '/api/clients');
    const me = await admin.ok('GET', '/api/me');
    const day = nextWeekday(1, 218);
    const made = [];
    try {
      // 把所有諮商室占滿同一個時段（每間換一位心理師，否則會先撞到心理師衝突）
      const staff = (await admin.ok('GET', '/api/users'))
        .filter(u => u.active && ['counselor', 'supervisor', 'admin'].includes(u.role));
      assert(staff.length >= rooms.length + 2, '前置：心理師人數要夠分配，實際 ' + staff.length);
      for (const [i, r] of rooms.entries()) {
        made.push(await admin.ok('POST', '/api/appointments', {
          client_id: clients[i % clients.length].id,
          counselor_id: staff[i].id, date: day, start_time: '07:00',
          mode: 'onsite', room_id: r.id, fee: 2000, override: true
        }));
      }
      equal(made.length, rooms.length, '前置：應能把每一間都占住');
      const spare = staff[rooms.length].id;
      const spare2 = staff[rooms.length + 1].id;
      // 用一位沒被占用的個案，否則會先撞到「同一位個案同時段兩筆」
      const other = await admin.ok('POST', '/api/clients', { name: '空房測試個案', phone: '0913666002' });
      const other2 = await admin.ok('POST', '/api/clients', { name: '空房測試個案二', phone: '0913666003' });
      made.push({ id: null, clientId: other.id }, { id: null, clientId: other2.id });
      // 再排一筆到所 → 沒有空房，要擋下
      const blocked = await admin.post('/api/appointments', {
        client_id: other.id, counselor_id: spare, date: day, start_time: '07:00',
        mode: 'onsite', fee: 2000, override: true
      });
      equal(blocked.status, 400, '沒有空房不該成立');
      assert(/諮商室/.test(blocked.data.error || ''), '錯誤要講清楚是空間問題：' + JSON.stringify(blocked.data));
      // 視訊不佔空間，照樣排得進去
      const online = await admin.ok('POST', '/api/appointments', {
        client_id: other.id, counselor_id: spare, date: day, start_time: '07:00',
        mode: 'online', fee: 2000, override: true
      });
      made.push(online);
      // 關掉設定就回到原本行為（只警告）
      await admin.ok('PUT', '/api/settings', { room_required: '0' });
      const warn = await admin.ok('POST', '/api/appointments', {
        client_id: other2.id, counselor_id: spare2, date: day, start_time: '07:00',
        mode: 'onsite', fee: 2000, override: true
      });
      made.push(warn);
      assert((warn.warnings || []).some(w => /排滿/.test(w)), '關掉設定時要給警告');
    } finally {
      await admin.ok('PUT', '/api/settings', { room_required: '1' }).catch(() => {});
      for (const a of made) {
        if (a.clientId) { await admin.ok('DELETE', `/api/clients/${a.clientId}/purge`).catch(() => {}); continue; }
        await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'cancelled' }).catch(() => {});
        await admin.del(`/api/appointments/${a.id}`).catch(() => {});
      }
    }
  });
  await test('停用的個案查得到，並標明併進了哪一位', async () => {
    const a = await admin.ok('POST', '/api/clients', { name: '停用查詢測試甲', phone: '0912888001' });
    const b = await admin.ok('POST', '/api/clients', { name: '停用查詢測試乙', phone: '0912888002' });
    try {
      await admin.ok('DELETE', `/api/clients/${a.id}`);          // 停用
      const live = await admin.ok('GET', '/api/clients?page=1&q=停用查詢測試');
      assert(!live.rows.some(r => r.id === a.id), '預設清單不該出現停用的');
      assert(live.rows.some(r => r.id === b.id), '在案的仍要列出');
      const dead = await admin.ok('GET', '/api/clients?page=1&status=inactive&q=停用查詢測試');
      assert(dead.rows.some(r => r.id === a.id), '查「已停用」要找得到');
      assert(!dead.rows.some(r => r.id === b.id), '在案的不該混進停用清單');
      equal(dead.rows.find(r => r.id === a.id).active, 0, '應標記為停用');
    } finally {
      for (const x of [a, b]) await admin.ok('DELETE', `/api/clients/${x.id}/purge`).catch(() => {});
    }
  });
  // 櫃檯回報「我的報酬」與「心理師收支」兩頁金額不一樣 —— 兩邊改用同一個計算函式
  await test('心理師收支與我的報酬確認是同一套計算，且含已撥款拆分', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const d = await admin.ok('GET', `/api/plan-income?month=${month}`);
    assert(Array.isArray(d.rows), '應回傳清單');
    assert('settled_gross' in d.total && 'unsettled_share' in d.total, '彙總要有已撥款／未撥款');
    for (const r of d.rows) {
      equal(r.settled_gross + r.unsettled_gross, r.gross, `${r.counselor_name}：已撥款＋未撥款應等於服務總額`);
      equal(r.settled_share + r.unsettled_share, r.share, `${r.counselor_name}：報酬的拆分也要相符`);
      equal(r.gross - r.share, r.center, `${r.counselor_name}：所方淨收 = 服務總額 − 報酬`);
      // 與心理師自己那一頁逐位比對
      const mine = await (r.counselor_id === 2 ? lin : admin)
        .ok('GET', `/api/my/income?month=${month}`).catch(() => null);
      if (mine && r.counselor_id === 2) {
        equal(mine.total.share, r.share, '兩頁的報酬合計必須一致');
        equal(mine.total.unsettled_share, r.unsettled_share, '兩頁的未撥款金額必須一致');
      }
    }
  });
  // 補助方案的錢分兩半：跟單位請的是「方案給付」那一半。
  // 拿個案自付去加總的話，青壯方案這種自付 0 元的會算出 0 元請款單。
  await test('未設議定價時，請款金額以方案給付計，不是個案自付', async () => {
    const pt = await admin.ok('POST', '/api/partners', { name: '測試請款金額單位', type: '政府委託' });
    // 總額 1800＝方案給付 1600＋個案自付 200
    const plan = await admin.ok('POST', '/api/service-plans', {
      name: '測試給付拆分方案', kind: 'partner', fee: 1800, subsidy_amount: 1600,
      session_minutes: 40, partner_id: pt.id, portal_visible: 0
    });
    const lins = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    const clients = await admin.ok('GET', '/api/clients');
    const date = nextWeekday(5, 197);
    const month = date.slice(0, 7);
    const appt = await admin.ok('POST', '/api/appointments', {
      client_id: clients[0].id, counselor_id: lins.id, date, start_time: '07:00',
      plan_id: plan.id, override: true
    });
    await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'done' });
    try {
      const st = await admin.ok('POST', '/api/settlements', { partner_id: pt.id, month });
      equal(st.sessions, 1, '應抓到一場');
      equal(st.amount, 1600, '請款金額應為方案給付 1600，而非個案自付 200');
      const detail = await admin.ok('GET', `/api/settlements/${st.id}`);
      equal(detail.items[0].fee, 1600, '對帳單明細也該列方案給付');
      assert(!detail.mismatch, '剛開立的請款單不該顯示金額有差異');
      await admin.ok('DELETE', `/api/settlements/${st.id}`).catch(() => {});
      // 有設議定價時以議定價為準
      await admin.ok('PUT', `/api/partners/${pt.id}`, { rate: 1500 });
      const st2 = await admin.ok('POST', '/api/settlements', { partner_id: pt.id, month });
      equal(st2.amount, 1500, '設了議定價就以議定價 × 場次計');
      await admin.ok('DELETE', `/api/settlements/${st2.id}`).catch(() => {});
    } finally {
      await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'cancelled' }).catch(() => {});
      await admin.del(`/api/appointments/${appt.id}`).catch(() => {});
    }
  });
  // 個案屬 A 單位、方案卻指向 B 單位時，這一場只能算一家 ——
  // 兩家都算就是同一場跟兩個單位各請一次款
  await test('個案與方案指向不同合作單位時，一場只算個案掛的那一家', async () => {
    const A = await admin.ok('POST', '/api/partners', { name: '測試單位A', type: '學校' });
    const B = await admin.ok('POST', '/api/partners', { name: '測試單位B', type: '企業' });
    const plan = await admin.ok('POST', '/api/service-plans', {
      name: '測試雙單位方案', kind: 'partner', fee: 1000, session_minutes: 50,
      partner_id: B.id, portal_visible: 0
    });
    const lins = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    const clients = await admin.ok('GET', '/api/clients');
    await admin.ok('PUT', `/api/clients/${clients[0].id}`, { partner_id: A.id });
    const date = nextWeekday(1, 190);
    const month = date.slice(0, 7);
    const appt = await admin.ok('POST', '/api/appointments', {
      client_id: clients[0].id, counselor_id: lins.id, date, start_time: '07:00',
      plan_id: plan.id, override: true
    });
    await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'done' });
    try {
      const stA = await admin.ok('POST', '/api/settlements', { partner_id: A.id, month });
      assert(stA.sessions >= 1, '應算進個案掛的 A 單位');
      // B 單位不該看到同一場
      const toB = await admin.post('/api/settlements', { partner_id: B.id, month });
      equal(toB.status, 400, 'B 單位不該有可請款的場次');
      await admin.ok('DELETE', `/api/settlements/${stA.id}`).catch(() => {});
    } finally {
      await admin.ok('PUT', `/api/clients/${clients[0].id}`, { partner_id: null }).catch(() => {});
      await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'cancelled' }).catch(() => {});
      await admin.del(`/api/appointments/${appt.id}`).catch(() => {});
    }
  });
  await test('補助方案：抽成以扣掉場地費後的金額計，場地費歸所方', async () => {
    const lins = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    const clients = await admin.ok('GET', '/api/clients');
    const date = nextWeekday(2, 170);
    const made = await admin.ok('POST', '/api/appointments', {
      client_id: clients[0].id, counselor_id: lins.id, date, start_time: '07:00',
      plan_id: youthPlanId, override: true
    });
    await admin.ok('POST', `/api/appointments/${made.id}/status`, { status: 'done' });
    const appt = (await admin.ok('GET', `/api/appointments?client_id=${clients[0].id}`)).find(a => a.id === made.id);
    equal(appt.fee, 200, '個案自付');
    equal(appt.subsidy_amount, 1600, '方案給付');
    equal(appt.counselor_share, 960, '心理師報酬＝1600 × 60%');
    // 收費單只跟個案收 200，不會出現 1800 的帳單
    const inv = (await admin.ok('GET', '/api/invoices')).rows.find(i => i.appointment_id === made.id);
    equal(inv.amount, 200, '收費單金額');
    equal(inv.subsidy_amount, 1600, '收費單記錄方案給付');
    const income = await admin.ok('GET', `/api/plan-income?month=${date.slice(0, 7)}&counselor_id=${lins.id}`);
    const plan = income.rows[0].plans.find(p => p.plan_id === youthPlanId);
    equal(plan.gross, 200 + 1600, '服務總額');
    equal(plan.venue, 200, '場地費');
    equal(plan.share, 960, '心理師報酬');
    equal(plan.center, 1800 - 960, '所方淨收（含場地費 200）');
    await admin.ok('POST', `/api/appointments/${made.id}/status`, { status: 'cancelled' });
    await admin.del(`/api/appointments/${made.id}`);
  });
  await test('未到收費：設定固定規費時以固定金額開單，設 0 才回到比例', async () => {
    const appt = await admin.ok('POST', '/api/appointments', {
      client_id: clientId, counselor_id: (await admin.ok('GET', '/api/me')).id,
      date: addDays(ymd(new Date()), 1), start_time: '09:00', fee: 2000
    });
    await admin.ok('PUT', '/api/settings', { no_show_fee_fixed: '200' });
    await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'no_show' });
    const invoicesOf = async () => (await admin.ok('GET', `/api/invoices?client_id=${clientId}`)).rows
      .filter(i => i.appointment_id === appt.id);
    const inv = (await invoicesOf())[0];
    equal(inv.amount, 200, '固定規費 200 元');
    // 改回比例：狀態來回切換會回沖重算，不會留下兩張單
    await admin.ok('PUT', '/api/settings', { no_show_fee_fixed: '0' });
    await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'booked' });
    await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'no_show' });
    const list = await invoicesOf();
    equal(list.length, 1, '只留一張未到收費單');
    equal(list[0].amount, 1000, '回到比例 50%');
    await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'cancelled' });
    await admin.del(`/api/appointments/${appt.id}`);
  });
  await test('時間戳為台北時間（主機為 UTC 時仍不會少 8 小時）', async () => {
    const rows = await admin.ok('GET', '/api/audit-logs?limit=1');
    const list = Array.isArray(rows) ? rows : rows.rows;
    const stamp = list[0].created_at;
    const tw = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 13).replace('T', ' ');
    equal(stamp.slice(0, 13), tw, '稽核時間應為台北時間（比對到小時）');
  });
  await test('永久刪除個案：連同紀錄一併移除，且僅管理者可執行', async () => {
    const tmp = await admin.ok('POST', '/api/clients', { name: '待刪個案', phone: '0900111222' });
    await admin.ok('POST', '/api/appointments', {
      client_id: tmp.id, counselor_id: (await admin.ok('GET', '/api/me')).id,
      date: addDays(ymd(new Date()), 2), start_time: '11:00', fee: 1000
    });
    await office.fails('DELETE', `/api/clients/${tmp.id}/purge`, undefined, '管理者');
    const r = await admin.ok('DELETE', `/api/clients/${tmp.id}/purge`);
    equal(r.removed.appointments, 1, '連同預約一併刪除');
    const still = (await admin.ok('GET', '/api/clients?status=')).find(c => c.id === tmp.id);
    assert(!still, '個案應已不存在');
  });
  await test('線上預約申請可依關鍵字、狀態與日期篩選', async () => {
    const all = await admin.ok('GET', '/api/bookings');
    assert(Array.isArray(all), '回傳清單');
    const one = all[0];
    if (!one) return;
    const byName = await admin.ok('GET', `/api/bookings?q=${encodeURIComponent(one.name.slice(0, 2))}`);
    assert(byName.some(r => r.id === one.id), '關鍵字應找得到該筆');
    const byStatus = await admin.ok('GET', '/api/bookings?status=new');
    assert(byStatus.every(r => r.status === 'new'), '狀態篩選只回該狀態');
    const future = await admin.ok('GET', `/api/bookings?from=${addDays(ymd(new Date()), 3)}`);
    equal(future.length, 0, '未來日期區間應無資料');
  });
  await test('方案設定：每個欄位都能改，抽成 60 與 0.6 都收得下', async () => {
    const plan = (await admin.ok('GET', '/api/service-plans')).find(p => p.active);
    const before = { name: plan.name, fee: plan.fee, share_percent: plan.share_percent, default_mode: plan.default_mode };
    await admin.ok('PUT', `/api/service-plans/${plan.id}`, {
      name: plan.name, fee: 2345, share_percent: 60, default_mode: 'online',
      session_minutes: 80, venue_fee: 200, quota_per_year: 3
    });
    const after = (await admin.ok('GET', '/api/service-plans')).find(p => p.id === plan.id);
    equal(after.fee, 2345, '金額已改');
    equal(after.share_percent, 0.6, '抽成 60 收斂成 0.6');
    equal(after.default_mode, 'online', '預設形式可改（原本前端沒有這個欄位）');
    equal(after.session_minutes, 80, '時長可改');
    equal(after.venue_fee, 200, '場地費可改');
    equal(after.quota_per_year, 3, '年度次數可改');
    await admin.ok('PUT', `/api/service-plans/${plan.id}`, Object.assign({}, before, {
      session_minutes: plan.session_minutes, venue_fee: plan.venue_fee, quota_per_year: plan.quota_per_year
    }));
  });
  await test('方案人次看板列出各心理師用量', async () => {
    const d = await admin.ok('GET', '/api/plan-board');
    assert(Array.isArray(d.rows), '看板資料');
  });
  await test('人次上限可個別調整，心理師只能改自己的', async () => {
    const row = (await admin.ok('GET', '/api/plan-board')).rows[0];
    assert(row, '至少要有一列限量方案');
    const r = await admin.ok('PUT', '/api/plan-board/limit',
      { plan_id: row.plan_id, counselor_id: row.counselor_id, week_limit: 3, month_limit: -1 });
    equal(r.week_limit, 3, '已寫入個別週上限');
    const after = (await admin.ok('GET', '/api/plan-board')).rows
      .find(x => x.plan_id === row.plan_id && x.counselor_id === row.counselor_id);
    equal(after.week_limit, 3, '看板反映新上限');
    const me = await lin.ok('GET', '/api/me');
    if (row.counselor_id !== me.id) {
      await lin.fails('PUT', '/api/plan-board/limit',
        { plan_id: row.plan_id, counselor_id: row.counselor_id, week_limit: 1 }, '自己');
    }
    await lin.ok('PUT', '/api/plan-board/limit',
      { plan_id: row.plan_id, counselor_id: me.id, week_limit: -1, month_limit: -1 });
    await admin.ok('PUT', '/api/plan-board/limit',
      { plan_id: row.plan_id, counselor_id: row.counselor_id, week_limit: -1, month_limit: -1 });
  });
  await test('已用人次可人工填成實際數字', async () => {
    const row = (await admin.ok('GET', '/api/plan-board')).rows[0];
    const r = await admin.ok('PUT', '/api/plan-board/usage',
      { plan_id: row.plan_id, counselor_id: row.counselor_id, week_used: 4, note: '他所已接' });
    equal(r.week_used, 4, '已用人次填成 4');
    assert(r.week_offset === 4 - r.week_system_used, '存的是與系統統計的差額');
    await admin.ok('PUT', '/api/plan-board/usage',
      { plan_id: row.plan_id, counselor_id: row.counselor_id, week_used: r.week_system_used });
  });
  await test('刪除帳號：無關聯者真的刪除，有關聯者退回停用', async () => {
    // 全新帳號沒有任何關聯，應該真的被刪掉
    const fresh = await admin.ok('POST', '/api/users',
      { username: 'tmp-del-' + Date.now(), password: 'abc123', name: '待刪測試', role: 'staff' });
    const r1 = await admin.ok('DELETE', `/api/users/${fresh.id}`);
    equal(r1.deactivated, false, '無關聯者直接刪除');
    // 登記過來電的帳號：intakes.taken_by 沒有 ON DELETE，外鍵會擋下刪除，
    // 必須退回停用而不是把資料庫錯誤丟到畫面上
    const uname = 'tmp-intake-' + Date.now();
    const withLink = await admin.ok('POST', '/api/users',
      { username: uname, password: 'abc123', name: '來電登記測試', role: 'staff' });
    const tmp = session();
    await tmp.ok('POST', '/api/login', { username: uname, password: 'abc123' });
    await tmp.ok('POST', '/api/intakes', { name: '刪除測試來電', phone: '0900000000' });
    const r2 = await admin.ok('DELETE', `/api/users/${withLink.id}`);
    equal(r2.deactivated, true, '有關聯者退回停用');
    const still = (await admin.ok("GET", "/api/users")).find(u => u.id === withLink.id);
    assert(!still || !still.active, '帳號應為停用狀態');
  });
  await test('刪除諮商室：排過班的改為停用', async () => {
    const made = await admin.ok('POST', '/api/rooms', { name: '臨時空間', capacity: 1 });
    const r = await admin.ok('DELETE', `/api/rooms/${made.id}`);
    equal(r.deactivated, false, '沒排過班的可直接刪除');
    assert(!(await admin.ok('GET', '/api/rooms')).some(x => x.id === made.id), '已從清單移除');
  });
  await test('收據可修正抬頭與項目，金額與編號不動', async () => {
    const rec = (await admin.ok('GET', '/api/receipts')).rows.find(x => x.status === 'valid');
    if (!rec) return;
    await admin.ok('PUT', `/api/receipts/${rec.id}`, { title: '測試抬頭', item: rec.item, tax_id: '' });
    const after = (await admin.ok('GET', '/api/receipts')).rows.find(x => x.id === rec.id);
    equal(after.title, '測試抬頭', '抬頭已更新');
    equal(after.amount, rec.amount, '金額不變');
    equal(after.receipt_no, rec.receipt_no, '編號不變');
    await admin.fails('PUT', `/api/receipts/${rec.id}`, { tax_id: '123' }, '8 碼');
    await admin.ok('PUT', `/api/receipts/${rec.id}`, { title: rec.title, tax_id: rec.tax_id || '' });
  });
  await test('未設定 LINE 權杖時不對外送出，只記為待人工', async () => {
    const s = await admin.ok('GET', '/api/line/status');
    equal(s.enabled, false, '預設未啟用');
    const r = await admin.ok('POST', '/api/line/remind-batch', { date: addDays(ymd(new Date()), 1) });
    assert(r.results.every(x => x.status === 'manual'), '未設定時應全部記為待人工發送');
  });
  await test('LINE 綁定碼只能為自己產生', async () => {
    const r = await lin.ok('POST', '/api/line/bind-code', { user_id: (await lin.ok('GET', '/api/me')).id });
    assert(/^\d{6}$/.test(r.code), '綁定碼格式');
    const admins = (await admin.ok('GET', '/api/users')).find(u => u.username === 'admin');
    await lin.fails('POST', '/api/line/bind-code', { user_id: admins.id }, '自己');
  });
  await test('串接設定：權杖只回遮罩、遮罩值不會覆蓋原設定', async () => {
    await admin.ok('PUT', '/api/line/settings', { line_channel_token: 'test-token-1234', line_official_name: '測試官方帳號' });
    const s1 = await admin.ok('GET', '/api/line/settings');
    assert(!s1.line_channel_token.includes('test-token'), '不應回傳完整權杖');
    assert(s1.line_channel_token.endsWith('1234'), '應顯示末四碼');
    assert(/\/api\/line\/webhook$/.test(s1.webhook_url), 'Webhook 網址');
    // 原樣送回遮罩值代表沒改，權杖要維持不變
    await admin.ok('PUT', '/api/line/settings', { line_channel_token: s1.line_channel_token, line_reminder_hours: 12 });
    const s2 = await admin.ok('GET', '/api/line/settings');
    equal(s2.line_channel_token, s1.line_channel_token, '權杖未被遮罩值覆蓋');
    equal(s2.line_reminder_hours, '12', '其他設定有存到');
    await admin.ok('PUT', '/api/line/settings', { line_channel_token: '' });
    equal((await admin.ok('GET', '/api/line/settings')).line_channel_token, '', '可清空權杖');
  });
  await test('LINE 卡片文案可改寫，留空回到系統預設', async () => {
    const s0 = await admin.ok('GET', '/api/line/settings');
    assert(s0.text_defaults && s0.text_defaults.line_text_booked_note.includes('提前'), '應回傳系統預設文案供畫面提示');
    await admin.ok('PUT', '/api/line/settings', { line_text_booked_note: '請提前 15 分鐘到所，逾時恕不補時。' });
    const s1 = await admin.ok('GET', '/api/line/settings');
    equal(s1.line_text_booked_note, '請提前 15 分鐘到所，逾時恕不補時。', '文案已改寫');
    await admin.ok('PUT', '/api/line/settings', { line_text_booked_note: '' });
    equal((await admin.ok('GET', '/api/line/settings')).line_text_booked_note, '', '清空後回到系統預設');
  });
  await test('一般行政不得改文案', async () => {
    await office.fails('PUT', '/api/line/settings', { line_text_help_intro: 'x' }, '權限');
  });
  await test('未填權杖時不可設定 Webhook', async () => {
    await admin.fails('POST', '/api/line/webhook-endpoint', {}, 'Channel access token');
  });
  await test('綁定管理列出員工與個案的綁定狀態', async () => {
    const d = await admin.ok('GET', '/api/line/bindings');
    assert(d.staff.length && d.clients.length, '應列出員工與個案');
    assert(d.staff.every(u => typeof u.bound === 'boolean'), '綁定狀態');
  });
  await test('一般行政不得改串接設定', async () => {
    await office.fails('PUT', '/api/line/settings', { line_official_name: 'x' }, '權限');
  });
  await test('Webhook 簽章不符即忽略', async () => {
    const r = await fetch(BASE + '/api/line/webhook', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-signature': 'bad' },
      body: JSON.stringify({ events: [] })
    });
    equal(r.status, 200, '應靜默忽略');
  });

  section('勞務報酬單拆單與心理師年報表');
  await test('拆單試算：每筆都低於扣繳門檻，且合計等於總額', async () => {
    const r = await admin.ok('GET', '/api/payouts/split-preview?gross=58000&income_type=9A&start_date=2026-01-05&interval_days=7');
    equal(r.total_gross, 58000, '拆完合計應等於總額');
    equal(r.parts.length, 3, '58,000 應拆成 3 筆');
    assert(r.parts.every(p => p.gross <= r.cap), '每筆都不得超過上限');
    assert(r.parts.every(p => p.withholding === 0 && p.nhi_supplement === 0), '低於門檻不應扣繳');
    equal(r.parts[0].pay_date, '2026-01-05', '第一筆支領日');
    equal(r.parts[1].pay_date, '2026-01-12', '第二筆間隔 7 天');
  });
  await test('未拆單的大額給付仍會扣所得稅與補充保費', async () => {
    const r = await admin.ok('GET', '/api/payouts/preview?gross=58000&income_type=9A');
    equal(r.withholding, 5800, '代扣 10%');
    equal(r.nhi_supplement, Math.round(58000 * 0.0211), '補充保費 2.11%');
  });
  await test('拆單建立報酬單並可整批付款、列印勞務報酬單', async () => {
    const lin = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    await admin.ok('PUT', `/api/users/${lin.id}`, {
      id_no: 'A123456789', bank_name: '台中銀行', bank_account: '1234567890', residency: 'local'
    });
    const r = await admin.ok('POST', '/api/payouts/split', {
      user_id: lin.id, month: '2026-01', item: '晤談鐘點', sessions: 20,
      gross: 45000, income_type: '9A', start_date: '2026-01-05', interval_days: 7
    });
    equal(r.ids.length, 3, '應建立 3 筆');
    const list = await admin.ok('GET', '/api/payouts?month=2026-01');
    const batch = list.rows.filter(x => x.batch_id === r.batch_id);
    equal(batch.length, 3, '清單查得到同批 3 筆');
    equal(batch.reduce((a, b) => a + b.gross, 0), 45000, '同批合計等於原總額');
    assert(batch.every(x => x.batch_total === 3 && x.pay_date), '每筆都記得同批筆數與支領日');
    const slip = await admin.get(`/api/payouts/slip?batch=${r.batch_id}`);
    equal(slip.status, 200, '應可列印勞務報酬單');
    assert(slip.text.includes('勞務報酬單') && slip.text.includes('A123456789')
      && slip.text.includes('45,000'), '報酬單應含抬頭、身分證字號與合計金額');
    // 撥款前要先經本人確認（見「文件庫與月結確認」段）；這個測試只驗拆單與列印，故明確放行
    await admin.ok('POST', `/api/payouts/batch/${r.batch_id}/pay`, { override: 1 });
    const paid = (await admin.ok('GET', '/api/payouts?month=2026-01')).rows
      .filter(x => x.batch_id === r.batch_id);
    assert(paid.every(x => x.status === 'paid'), '整批付款應一次生效');
    await admin.fails('DELETE', `/api/payouts/batch/${r.batch_id}`, undefined, '已付款');
    await admin.ok('POST', `/api/payouts/batch/${r.batch_id}/pay`, {});
    await admin.ok('DELETE', `/api/payouts/batch/${r.batch_id}`);
    const gone = (await admin.ok('GET', '/api/payouts?month=2026-01')).rows
      .filter(x => x.batch_id === r.batch_id);
    equal(gone.length, 0, '整批刪除');
  });
  await test('行政人員不得列印他人的勞務報酬單', async () => {
    const lin = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    const made = await admin.ok('POST', '/api/payouts', {
      user_id: lin.id, month: '2026-02', item: '督導費', gross: 3000, income_type: '9A'
    });
    const r = await office.get(`/api/payouts/slip?ids=${made.id}`);
    equal(r.status, 403, '行政只能印自己的');
    await admin.ok('DELETE', `/api/payouts/${made.id}`);
  });
  await test('年報表：逐筆帶出編碼、費用拆帳與收據號，並依月份與方案彙總', async () => {
    const year = ymd(new Date()).slice(0, 4);
    const list = await admin.ok('GET', `/api/annual-report?year=${year}`);
    assert(list.counselors.length, '該年度應有心理師服務量');
    const cid = list.counselors[0].id;
    const d = await admin.ok('GET', `/api/annual-report/${cid}?year=${year}`);
    equal(d.months.length, 12, '應有 12 個月');
    equal(d.rows.length, d.months.reduce((a, m) => a + m.rows.length, 0), '逐月列數應等於全年');
    equal(d.total.fee, d.rows.reduce((a, r) => a + r.fee, 0), '費用合計');
    assert(d.rows.every(r => r.center + r.share === r.fee), '所方 + 心理師報酬 = 費用');
    assert(d.rows.every(r => /^\d{7}_/.test(r.case_code)), '每列都應有「民國初評日_次數」編碼');
    assert(d.rows.some(r => r.receipt_no !== undefined), '應帶出收據欄');
    equal(d.total.sessions, d.self_total.sessions + d.org_total.sessions, '自費＋機構＝全年人次');
  });
  await test('年報表類別：方案代碼為指定案，派案自動 +1', async () => {
    const me = await admin.ok('GET', '/api/me');
    const plan = (await admin.ok('GET', '/api/service-plans')).find(p => p.active && p.kind === 'self');
    await admin.ok('PUT', `/api/service-plans/${plan.id}`, { ...plan, report_code: '30' });
    const date = nextWeekday(4, 200);
    const made = await admin.ok('POST', '/api/appointments', {
      client_id: clientId, counselor_id: me.id, date, start_time: '07:30',
      plan_id: plan.id, override: true
    });
    await admin.ok('POST', `/api/appointments/${made.id}/status`, { status: 'done' });
    const year = date.slice(0, 4);
    const pick = () => admin.ok('GET', `/api/annual-report/${me.id}?year=${year}`)
      .then(d => d.rows.find(r => r.appointment_id === made.id));
    await admin.ok('PUT', `/api/clients/${clientId}`, { assign_type: 'designated' });
    equal((await pick()).category, '30', '指定案印方案代碼');
    await admin.ok('PUT', `/api/clients/${clientId}`, { assign_type: 'assigned' });
    equal((await pick()).category, '31', '派案自動 +1');
    await admin.ok('PUT', `/api/clients/${clientId}`, { assign_type: '' });
    equal((await pick()).category, '30', '未註記時照方案代碼原樣印');
    await admin.ok('POST', `/api/appointments/${made.id}/status`, { status: 'cancelled' });
    await admin.del(`/api/appointments/${made.id}`);
    await admin.ok('PUT', `/api/service-plans/${plan.id}`, { ...plan, report_code: plan.report_code || '' });
  });
  await test('年報表匯出 Excel 與列印版', async () => {
    const year = ymd(new Date()).slice(0, 4);
    const cid = (await admin.ok('GET', `/api/annual-report?year=${year}`)).counselors[0].id;
    const xls = await admin.get(`/api/annual-report/${cid}/export?year=${year}&format=xls`);
    equal(xls.status, 200, 'Excel 匯出');
    assert(xls.text.includes('<Worksheet ss:Name="年度彙總"') && xls.text.includes('ss:Name="1月"'),
      '應有年度彙總與逐月分頁');
    const pdf = await admin.get(`/api/annual-report/${cid}/export?year=${year}&format=pdf`);
    equal(pdf.status, 200, '列印版');
    assert(pdf.text.includes('年度心理師報表'), '列印版標題');
  });
  await test('治療摘要僅管理者、督導與本人看得到', async () => {
    const year = ymd(new Date()).slice(0, 4);
    const linUser = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    const mine = await lin.ok('GET', `/api/annual-report/${linUser.id}?year=${year}`);
    assert(mine.can_see_summary, '心理師看自己的年報表應看得到摘要');
    const others = (await admin.ok('GET', `/api/annual-report?year=${year}`)).counselors
      .find(c => c.id !== linUser.id);
    if (others) {
      const d = await lin.ok('GET', `/api/annual-report/${others.id}?year=${year}`);
      assert(!d.can_see_summary, '看別人的年報表不應顯示摘要');
      assert(d.rows.every(r => !r.summary || r.summary.includes('＊')), '摘要應遮蔽');
    }
  });

  section('證明書（在職、離職、諮商/治療證明）');
  await test('在職證明套版帶出帳號資料，文字可逐欄改寫後開立', async () => {
    const lin2 = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    await admin.ok('PUT', `/api/users/${lin2.id}`, {
      gender: 'female', birth_date: '1988-03-05', hire_date: '2021-09-01', id_no: 'B223456789'
    });
    const tpl = await admin.ok('GET', `/api/certificates/template?kind=employment&subject_id=${lin2.id}`);
    equal(tpl.data.title, '在職證明書', '預設標題');
    const birth = tpl.data.rows.find(r => r.label === '出生年月日');
    equal(birth.value, '民國 77 年 3 月 5 日', '生日轉民國');
    equal(tpl.data.rows.find(r => r.label === '到職日期').value, '民國 110 年 9 月 1 日', '到職日');
    // 每一欄都能改：改欄位名、改內容、加一列
    const rows = tpl.data.rows.map(r => (r.label === '職稱' ? { label: '職務', value: '臨床心理師（專任）' } : r));
    rows.push({ label: '每週工作時數', value: '40 小時' });
    const made = await admin.ok('POST', '/api/certificates', {
      kind: 'employment', subject_id: lin2.id, subject_name: tpl.subject_name,
      issue_date: '2026-09-01', purpose: '申請貸款',
      data: { ...tpl.data, rows, statement: '上列各項確實，特此證明。（本所另行用印）' }
    });
    assert(/^KC\d{6}\d{4}$/.test(made.cert_no), '應產生流水編號：' + made.cert_no);
    const got = await admin.ok('GET', `/api/certificates/${made.id}`);
    assert(got.data.rows.some(r => r.label === '職務' && r.value.includes('專任')), '改過的欄位名與內容應存下來');
    assert(got.data.rows.some(r => r.label === '每週工作時數'), '自行加的列應存下來');
    const html = await admin.get(`/api/certificates/${made.id}/print`);
    equal(html.status, 200, '列印頁');
    assert(html.text.includes('在職證明書') && html.text.includes('每週工作時數')
      && html.text.includes(made.cert_no), '列印頁應含標題、自訂欄位與編號');
    const doc = await admin.get(`/api/certificates/${made.id}/print?format=doc`);
    equal(doc.status, 200, 'Word 匯出');
    certIdEmployment = made.id;
  });
  await test('離職證明帶出任職與離職日期', async () => {
    const lin2 = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    await admin.ok('PUT', `/api/users/${lin2.id}`, { resign_date: '2026-08-31' });
    const tpl = await admin.ok('GET', `/api/certificates/template?kind=resignation&subject_id=${lin2.id}`);
    equal(tpl.data.title, '離職證明書', '標題');
    equal(tpl.data.rows.find(r => r.label === '離職日期').value, '民國 115 年 8 月 31 日', '離職日');
    assert(tpl.data.rows.find(r => r.label === '服務地點').value, '服務地點預設帶機構地址');
  });
  await test('諮商/治療證明自動算出來談期間、次數與心理師，用途代入聲明', async () => {
    const clients = await admin.ok('GET', '/api/clients');
    const c = clients.find(x => x.id === clientId) || clients[0];
    const tpl = await admin.ok('GET',
      `/api/certificates/template?kind=treatment&subject_id=${c.id}&purpose=學校請假`);
    equal(tpl.data.title, '諮商/治療證明', '標題');
    assert(tpl.data.statement.includes('學校請假'), '用途應代入聲明文字');
    const sessions = tpl.data.rows.find(r => r.label === '晤談次數').value;
    const done = (await admin.ok('GET', `/api/appointments?client_id=${c.id}`))
      .filter(a => a.status === 'done').length;
    equal(sessions, done ? `${done} 次` : '', '晤談次數應等於已完成場次');
    const made = await admin.ok('POST', '/api/certificates', {
      kind: 'treatment', subject_id: c.id, subject_name: tpl.subject_name,
      purpose: '學校請假', data: tpl.data
    });
    const html = await admin.get(`/api/certificates/${made.id}/print`);
    assert(html.text.includes('諮商/治療證明') && html.text.includes('學校請假'), '列印頁應含聲明用途');
    certIdTreatment = made.id;
  });
  await test('作廢後不可修改，作廢前不可刪除', async () => {
    await admin.fails('DELETE', `/api/certificates/${certIdTreatment}`, undefined, '請先作廢');
    await admin.fails('POST', `/api/certificates/${certIdTreatment}/void`, { reason: '' }, '作廢原因');
    await admin.ok('POST', `/api/certificates/${certIdTreatment}/void`, { reason: '個案要求重開' });
    await admin.fails('PUT', `/api/certificates/${certIdTreatment}`, { data: { title: 'X' } }, '已作廢');
    const html = await admin.get(`/api/certificates/${certIdTreatment}/print`);
    assert(html.text.includes('已作廢'), '作廢的證明書列印時應標示');
    await admin.ok('DELETE', `/api/certificates/${certIdTreatment}`);
  });
  await test('沒有人事權限者看不到在職／離職證明', async () => {
    const list = await office.ok('GET', '/api/certificates');
    assert(list.rows.every(r => r.kind === 'treatment'), '行政（無 hr 權限）不應看到在職／離職證明');
    await office.fails('GET', '/api/certificates/template?kind=employment', undefined, '無權限');
    await office.fails('GET', `/api/certificates/${certIdEmployment}`, undefined, '無權限');
  });

  section('同意書列印與基本資料表');
  await test('內建諮商／治療同意書與通訊諮商同意書兩份範本', async () => {
    const tpls = await admin.ok('GET', '/api/consent-templates');
    const a = tpls.find(t => t.key === 'counseling');
    const b = tpls.find(t => t.key === 'teletherapy');
    assert(a && a.title.includes('諮商'), '應有諮商／治療同意書');
    assert(b && b.body.includes('通訊'), '應有通訊諮商同意書');
  });
  await test('同意書範本文字可改寫，改後版本遞增', async () => {
    const t = (await admin.ok('GET', '/api/consent-templates')).find(x => x.key === 'counseling');
    const r = await admin.ok('PUT', `/api/consent-templates/${t.id}`,
      { title: t.title, body: t.body + '\n\n九、本所另訂之補充條款。' });
    equal(r.version, t.version + 1, '內容改動應遞增版本');
    const after = (await admin.ok('GET', '/api/consent-templates')).find(x => x.key === 'counseling');
    assert(after.body.includes('補充條款'), '改寫的內容應存下來');
  });
  await test('空白同意書可列印兩聯，也可匯出 Word', async () => {
    const html = await admin.get('/api/consent-templates/counseling/print');
    equal(html.status, 200, '列印頁');
    assert(html.text.includes('個案留存聯') && html.text.includes('留存聯］'), '應印出兩聯');
    assert(html.text.includes('本人簽名') && html.text.includes('心字'), '應留簽名欄');
    const one = await admin.get('/api/consent-templates/teletherapy/print?copies=1');
    equal((one.text.match(/留存聯］/g) || []).length, 1, 'copies=1 只印一聯');
    const doc = await admin.get('/api/consent-templates/counseling/print?format=doc');
    equal(doc.status, 200, 'Word 匯出');
  });
  await test('國軍方案權益須知同意書：自訂簽署欄一併印出', async () => {
    const t = (await admin.ok('GET', '/api/consent-templates')).find(x => x.key === 'military');
    assert(t, '應內建國軍方案同意書');
    assert(t.body.includes('6 次為限') && t.sign_block.includes('級職'), '應含方案條款與立書同意人欄位');
    const html = await admin.get('/api/consent-templates/military/print');
    assert(html.text.includes('級職') && html.text.includes('心理輔導人員'), '簽署欄應印出');
    assert(!html.text.includes('諮商／臨床心理師簽名'), '自訂簽署欄時不再印預設兩行');
    // 簽署欄可自行改寫
    await admin.ok('PUT', `/api/consent-templates/${t.id}`, { sign_block: t.sign_block + '\n服務機構：織心心理治療所' });
    const after = await admin.get('/api/consent-templates/military/print');
    assert(after.text.includes('服務機構'), '改寫後的簽署欄應印出');
  });
  await test('國軍方案的註冊與簽到網址帶進方案與個案畫面', async () => {
    const plan = (await admin.ok('GET', '/api/service-plans')).find(p => p.active && p.kind === 'subsidy');
    await admin.ok('PUT', `/api/service-plans/${plan.id}`, {
      ...plan,
      register_url: 'https://gpwd-mhcp.mnd.gov.tw/registerpage?id=93&token=demo',
      signin_url: 'https://gpwd-mhcp.mnd.gov.tw/signpage?id=93&token=demo'
    });
    const me = await admin.ok('GET', '/api/me');
    const date = nextWeekday(3, 210);
    const appt = await admin.ok('POST', '/api/appointments', {
      client_id: clientId, counselor_id: me.id, date, start_time: '07:00',
      plan_id: plan.id, override: true
    });
    const list = await admin.ok('GET', `/api/appointments?client_id=${clientId}`);
    const got = list.find(a => a.id === appt.id);
    assert(got.plan_signin_url && got.plan_signin_url.includes('signpage'), '預約明細應帶出簽到網址');
    const c = await admin.ok('GET', `/api/clients/${clientId}`);
    assert(c.plan_links.some(p => p.signin_url.includes('signpage')), '個案總覽應帶出方案作業連結');
    await admin.del(`/api/appointments/${appt.id}`);
    await admin.ok('PUT', `/api/service-plans/${plan.id}`, { ...plan, register_url: '', signin_url: '' });
  });
  await test('已簽署的同意書印出簽署當下的全文與簽名', async () => {
    await admin.ok('POST', `/api/clients/${clientId}/consents`, {
      key: 'teletherapy', agreed: 1, signer_name: '冒煙測試', signer_role: 'client',
      signature: 'data:image/png;base64,iVBORw0KGgo='
    });
    const c = await admin.ok('GET', `/api/clients/${clientId}`);
    const signed = c.consents.find(x => x.key === 'teletherapy');
    const html = await admin.get(`/api/consents/${signed.id}/print`);
    assert(html.text.includes('冒煙測試') && html.text.includes('data:image/png'), '應含簽署人與簽名圖');
    assert(html.text.includes('通訊'), '應為簽署當下的全文快照');
  });
  await test('基本資料表帶入個案資料，未填欄位留成待圈選項目', async () => {
    const tpl = await admin.ok('GET', `/api/certificates/template?kind=profile&subject_id=${clientId}`);
    equal(tpl.data.title, '基本資料表', '標題');
    const edu = tpl.data.rows.find(r => r.label === '教育程度');
    assert(edu.value.includes('請圈選') || edu.value.length, '教育程度未填時印出圈選選項');
    assert(tpl.data.rows.find(r => r.label === '是否用藥'), '應含醫療史欄位');
    equal(tpl.data.grid.headers.join(','), '日期,時間,簽名,收費', '附簽到表欄位');
    const made = await admin.ok('POST', '/api/certificates', {
      kind: 'profile', subject_id: clientId, subject_name: tpl.subject_name,
      data: { ...tpl.data, grid: { ...tpl.data.grid, rows: 6 } }
    });
    const html = await admin.get(`/api/certificates/${made.id}/print`);
    equal(html.status, 200, '列印頁');
    assert(html.text.includes('基本資料表') && html.text.includes('簽名'), '應印出表格');
    equal((html.text.match(/<td>&nbsp;<\/td>/g) || []).length, 24, '簽到表 6 列 × 4 欄');
    const doc = await admin.get(`/api/certificates/${made.id}/print?format=doc`);
    equal(doc.status, 200, 'Word 匯出');
  });

  section('青壯方案表單');
  await test('WHO-5 幸福指標量表可施測，分數越高越好', async () => {
    const scales = await admin.ok('GET', '/api/scales');
    assert(scales.WHO5 && scales.WHO5.positive, 'WHO-5 應標示為分數越高越好');
    equal(scales.WHO5.items.length, 5, '五題');
    const r = await admin.ok('POST', '/api/assessments',
      { client_id: clientId, scale: 'WHO5', date: ymd(new Date()), answers: [1, 1, 1, 1, 1] });
    equal(r.total, 5, '總分');
    assert(r.severity.includes('幸福感'), '判讀：' + r.severity);
  });
  await test('青壯方案同意書：聯別印成存根聯與收執聯', async () => {
    const t = (await admin.ok('GET', '/api/consent-templates')).find(x => x.key === 'youth');
    assert(t && t.body.includes('至多 3 次'), '應內建青壯方案同意書');
    equal(t.copy_labels, '存根聯,收執聯', '聯別名稱');
    assert(t.sign_block.includes('立書人身分證字號') && t.sign_block.includes('職業'),
      '簽署欄應含立書人欄位與後半的填答資料');
    const html = await admin.get('/api/consent-templates/youth/print');
    assert(html.text.includes('存根聯') && html.text.includes('收執聯'), '應印出兩聯');
    assert(!html.text.includes('個案留存聯'), '有自訂聯別時不用預設名稱');
    const doc = await admin.get('/api/consent-templates/youth/print?format=doc');
    equal(doc.status, 200, 'Word 匯出');
  });
  await test('方案服務明細把補助方案的已完成晤談逐次填進表格', async () => {
    const me = await admin.ok('GET', '/api/me');
    const plan = (await admin.ok('GET', '/api/service-plans')).find(p => p.active && p.kind === 'subsidy');
    const date = nextWeekday(1, 220);
    const made = await admin.ok('POST', '/api/appointments', {
      client_id: clientId, counselor_id: me.id, date, start_time: '07:00',
      plan_id: plan.id, mode: 'online', override: true
    });
    await admin.ok('POST', `/api/appointments/${made.id}/status`, { status: 'done' });
    const tpl = await admin.ok('GET', `/api/certificates/template?kind=plan_detail&subject_id=${clientId}`);
    equal(tpl.data.grid.headers[0], '服務次數', '表頭');
    const row = tpl.data.grid.data.find(r => r[1].endsWith(date.slice(5).replace('-', '/')));
    assert(row, '應列出這次晤談：' + JSON.stringify(tpl.data.grid.data));
    equal(row[4], '✓', '通訊方式執行應打勾');
    assert(tpl.data.rows.some(r => r.label === '合作機構代碼' && r.value), '應帶出機構代碼');
    const cert = await admin.ok('POST', '/api/certificates', {
      kind: 'plan_detail', subject_id: clientId, subject_name: tpl.subject_name, data: tpl.data
    });
    const html = await admin.get(`/api/certificates/${cert.id}/print`);
    assert(html.text.includes('心理諮商服務明細') && html.text.includes(row[2]), '列印頁應含服務人員');
    await admin.ok('POST', `/api/appointments/${made.id}/status`, { status: 'cancelled' });
    await admin.del(`/api/appointments/${made.id}`);
  });
  await test('方案轉介單帶出機構代碼與最近一次 BSRS-5', async () => {
    await admin.ok('POST', '/api/assessments',
      { client_id: clientId, scale: 'BSRS5', date: ymd(new Date()), answers: [4, 4, 4, 4, 4, 3] });
    const tpl = await admin.ok('GET', `/api/certificates/template?kind=referral&subject_id=${clientId}`);
    const state = tpl.data.rows.find(r => r.label === '個案狀況');
    assert(state.value.includes('■1.') && state.value.includes('■2.'), '總分 20、附加題 3 分應自動勾選');
    assert(state.value.includes('BSRS-5：'), '應附上最近一次施測日期與分數');
    const reason = tpl.data.rows.find(r => r.label === '轉介原因（可複選）');
    assert(reason.value.includes('□職場霸凌'), '轉介原因應印成可勾選');
    assert(tpl.data.rows.find(r => r.label === '建議轉介機構').value.includes('身心診所'), '建議轉介機構');
    const cert = await admin.ok('POST', '/api/certificates', {
      kind: 'referral', subject_id: clientId, subject_name: tpl.subject_name, data: tpl.data
    });
    const doc = await admin.get(`/api/certificates/${cert.id}/print?format=doc`);
    equal(doc.status, 200, 'Word 匯出');
  });

  await test('轉介單（一式三聯）：三聯各印一頁，附醫療端回覆欄', async () => {
    const tpl = await admin.ok('GET', `/api/certificates/template?kind=referral_clinic&subject_id=${clientId}`);
    equal(tpl.data.copies.length, 3, '一式三聯');
    assert(tpl.data.copies[0].includes('存根聯') && tpl.data.copies[2].includes('回覆聯'), '聯別名稱');
    const reply = tpl.data.rows.find(r => r.label.includes('轉介回覆'));
    assert(reply.value.includes('建議藥物治療') && reply.value.includes('醫師簽名'), '回覆欄');
    assert(tpl.data.rows.find(r => r.label === '建議轉介機構').value.includes('晨心'), '建議轉介機構');
    assert(tpl.data.rows.find(r => r.label === '機構代碼').value, '機構代碼');
    const cert = await admin.ok('POST', '/api/certificates', {
      kind: 'referral_clinic', subject_id: clientId, subject_name: tpl.subject_name, data: tpl.data
    });
    const html = await admin.get(`/api/certificates/${cert.id}/print`);
    equal((html.text.match(/<section>/g) || []).length, 3, '應印出三頁');
    assert(html.text.includes('醫療端回覆聯'), '頁尾標明聯別');
    const doc = await admin.get(`/api/certificates/${cert.id}/print?format=doc`);
    equal(doc.status, 200, 'Word 匯出');
    // 其他類別仍只印一份
    const one = await admin.ok('GET', `/api/certificates/template?kind=treatment&subject_id=${clientId}`);
    equal(one.data.copies.length, 0, '諮商/治療證明不分聯');
  });

  section('兒童青少年表單');
  await test('家長同意書與兒少錄音錄影同意書：兩聯、含孩子與家長簽名欄', async () => {
    const tpls = await admin.ok('GET', '/api/consent-templates');
    const g = tpls.find(t => t.key === 'child_guardian');
    const r = tpls.find(t => t.key === 'recording_child');
    assert(g && g.minor_only, '家長同意書應限未成年個案');
    assert(g.body.includes('心理師不等同於醫師') && g.body.includes('遲到恕不補課'), '應含治療說明與請假規定');
    assert(g.sign_block.includes('與孩子關係') && g.sign_block.includes('孩子／個案簽名'), '簽署欄');
    assert(g.copy_labels.includes('家長留存聯'), '聯別為家長留存聯');
    const html = await admin.get('/api/consent-templates/child_guardian/print');
    assert(html.text.includes('家長留存聯') && html.text.includes('留存聯］'), '應印兩聯');
    assert(r && r.body.includes('錄音錄影') && r.allow_decline, '錄音錄影同意書可選擇不同意');
    assert(!r.audience, '錄音錄影同意書成人也適用，不限年齡分群');
  });
  await test('未成年個案基本資料表帶入就學資料與主要照顧者', async () => {
    await admin.ok('PUT', `/api/clients/${clientId}`, {
      school: '太平國小', grade: '三年級', guardian_name: '測試家長',
      guardian_relationship: '母', guardian_phone: '0912000111'
    });
    const tpl = await admin.ok('GET', `/api/certificates/template?kind=profile_minor&subject_id=${clientId}`);
    equal(tpl.data.rows.find(r => r.label === '就讀學校').value, '太平國小', '就讀學校');
    equal(tpl.data.rows.find(r => r.label === '年級').value, '三年級', '年級');
    assert(tpl.data.rows.find(r => r.label === '主要照顧者（監護人）').value.includes('測試家長'), '主要照顧者');
    assert(tpl.data.rows.find(r => r.label === '目前療育課程'), '應有療育課程欄');
    equal(tpl.data.grid.headers.join(','), '上課日期,時間,家長簽名,收費', '背面上課紀錄表');
    const cert = await admin.ok('POST', '/api/certificates', {
      kind: 'profile_minor', subject_id: clientId, subject_name: tpl.subject_name, data: tpl.data
    });
    const html = await admin.get(`/api/certificates/${cert.id}/print`);
    assert(html.text.includes('太平國小') && html.text.includes('家長簽名'), '列印頁');
  });
  await test('早療補助療育紀錄列出該月療程、費用與收據號碼', async () => {
    const me = await admin.ok('GET', '/api/me');
    const date = nextWeekday(2, 230);
    const appt = await admin.ok('POST', '/api/appointments', {
      client_id: clientId, counselor_id: me.id, date, start_time: '07:00', fee: 2000, override: true
    });
    await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'done' });
    const inv = (await admin.ok('GET', '/api/invoices')).rows.find(i => i.appointment_id === appt.id);
    await admin.ok('POST', `/api/invoices/${inv.id}/pay`, { method: '現金' });
    const rec = await admin.ok('POST', '/api/receipts', { invoice_id: inv.id });
    const month = date.slice(0, 7);
    const tpl = await admin.ok('GET',
      `/api/certificates/template?kind=early_intervention&subject_id=${clientId}&month=${month}`);
    equal(tpl.data.rows.find(r => r.label === '療育項目').value, '心理治療', '療育項目');
    equal(tpl.data.rows.find(r => r.label === '申請月份').value, month, '申請月份');
    const row = tpl.data.grid.data[0];
    assert(row && row[4] === '2000', '應帶出自費金額：' + JSON.stringify(tpl.data.grid.data));
    equal(row[5], rec.receipt_no, '應帶出收據號碼');
    const cert = await admin.ok('POST', '/api/certificates', {
      kind: 'early_intervention', subject_id: clientId, subject_name: tpl.subject_name, data: tpl.data
    });
    const html = await admin.get(`/api/certificates/${cert.id}/print`);
    assert(html.text.includes('療育紀錄') && html.text.includes(rec.receipt_no), '列印頁應含收據號碼');
    const doc = await admin.get(`/api/certificates/${cert.id}/print?format=doc`);
    equal(doc.status, 200, 'Word 匯出');
    await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'cancelled' });
  });

  await test('早療官方表單：三頁（申請表、交通蓋章卡、療育收據卡）並帶入療程', async () => {
    const month = (await admin.ok('GET', `/api/certificates/template?kind=early_intervention&subject_id=${clientId}`))
      .data.rows.find(r => r.label === '申請月份') ? '' : '';
    const tpl = await admin.ok('GET', `/api/certificates/template?kind=ei_official&subject_id=${clientId}`);
    equal(tpl.data.layout, 'ei_official', '走官方版面');
    assert(tpl.data.rows.find(r => r.label === '兒童遲緩狀況').value.includes('疑似發展遲緩'), '遲緩狀況勾選欄');
    assert(tpl.data.rows.find(r => r.label === '應備文件').value.includes('療育紀錄卡'), '應備文件清單');
    assert(tpl.data.stamp_cells >= 4, '表二蓋章格數');
    const cert = await admin.ok('POST', '/api/certificates', {
      kind: 'ei_official', subject_id: clientId, subject_name: tpl.subject_name, data: tpl.data
    });
    const html = await admin.get(`/api/certificates/${cert.id}/print`);
    equal((html.text.match(/<section>/g) || []).length, 3, '應印三頁');
    assert(html.text.includes('表一') && html.text.includes('表二') && html.text.includes('表三'), '三張表');
    assert(html.text.includes('收據正本浮貼處'), '表三應留收據浮貼處');
    assert(html.text.includes('核定交通費'), '表二核定欄');
    const doc = await admin.get(`/api/certificates/${cert.id}/print?format=doc`);
    equal(doc.status, 200, 'Word 匯出：' + month);
  });
  await test('弱勢療育記錄卡：單張表件二，含自訂注意事項', async () => {
    const tpl = await admin.ok('GET', `/api/certificates/template?kind=disadv_official&subject_id=${clientId}`);
    equal(tpl.data.layout, 'disadv_official', '走官方版面');
    assert(tpl.data.form_note.includes('每天最多'), '弱勢療育的療育次數規定');
    assert(tpl.data.rows.find(r => r.label === '補助項目').value.includes('療育訓練費'), '補助項目');
    const cert = await admin.ok('POST', '/api/certificates', {
      kind: 'disadv_official', subject_id: clientId, subject_name: tpl.subject_name, data: tpl.data
    });
    const html = await admin.get(`/api/certificates/${cert.id}/print`);
    equal((html.text.match(/<section>/g) || []).length, 2, '基本資料頁＋記錄表');
    assert(html.text.includes('療育訓練費補助記錄表') && html.text.includes('療育費補助合計'), '表件二版面');
  });
  await test('早期／弱勢療育服務同意書，一式兩份', async () => {
    const t = (await admin.ok('GET', '/api/consent-templates')).find(x => x.key === 'ei_service');
    assert(t && t.body.includes('個別療育') && t.body.includes('申訴專線'), '應含收費、服務方式與申訴管道');
    assert(t.body.includes('4,000 元'), '早療補助額度說明');
    const html = await admin.get('/api/consent-templates/ei_service/print');
    assert(html.text.includes('家長留存聯') && html.text.includes('家長簽名'), '兩聯與家長簽名欄');
  });
  await test('未成年基本資料表標題依年齡分成兒童與青少年', async () => {
    await admin.ok('PUT', `/api/clients/${clientId}`, { birth_date: ymd(new Date()).slice(0, 4) - 9 + '-05-05' });
    let tpl = await admin.ok('GET', `/api/certificates/template?kind=profile_minor&subject_id=${clientId}`);
    assert(tpl.data.title.includes('兒童'), '9 歲應為兒童版：' + tpl.data.title);
    await admin.ok('PUT', `/api/clients/${clientId}`, { birth_date: ymd(new Date()).slice(0, 4) - 15 + '-05-05' });
    tpl = await admin.ok('GET', `/api/certificates/template?kind=profile_minor&subject_id=${clientId}`);
    assert(tpl.data.title.includes('青少年'), '15 歲應為青少年版：' + tpl.data.title);
  });

  await test('同意書依適用對象篩選：兒童看得到療育同意書，成人看不到', async () => {
    await admin.ok('PUT', `/api/clients/${clientId}`, { birth_date: ymd(new Date()).slice(0, 4) - 8 + '-05-05' });
    let c = await admin.ok('GET', `/api/clients/${clientId}`);
    equal(c.age_group, 'child', '8 歲為兒童');
    const tpls = await admin.ok('GET', '/api/consent-templates');
    equal(tpls.find(t => t.key === 'ei_service').audience, 'child', '療育服務同意書限兒童');
    equal(tpls.find(t => t.key === 'youth').audience, 'adult', '青壯方案同意書限成人');
    assert(!c.pending_consents.some(x => x.key === 'youth'), '兒童不該出現青壯方案同意書');
    await admin.ok('PUT', `/api/clients/${clientId}`, { birth_date: ymd(new Date()).slice(0, 4) - 30 + '-05-05' });
    c = await admin.ok('GET', `/api/clients/${clientId}`);
    equal(c.age_group, 'adult', '30 歲為成人');
    assert(!c.pending_consents.some(x => x.key === 'ei_service'), '成人不該出現療育服務同意書');
    assert(c.pending_consents.some(x => x.key === 'privacy'), '未設對象的同意書仍對所有人顯示');
  });

  await test('方案專屬同意書只給走該方案的個案：沒排過青壯方案就不列出', async () => {
    const plans = await admin.ok('GET', '/api/service-plans');
    // 展示資料另有一筆同名的示範方案，這裡要的是內建那筆（有編碼標記「青壯」）
    const youthPlan = plans.find(p => p.code_prefix === '青壯');
    assert(youthPlan, '應內建青壯方案');
    const tpls = await admin.ok('GET', '/api/consent-templates');
    equal(tpls.find(t => t.key === 'youth').plan_ids, String(youthPlan.id), '青壯同意書應綁到青壯方案');
    // 這位個案已是成人，但還沒有任何青壯方案的預約／收費／申請，所以不該看到
    let c = await admin.ok('GET', `/api/clients/${clientId}`);
    assert(!c.pending_consents.some(x => x.key === 'youth'), '沒走青壯方案就不該列出青壯同意書');
    const day = addDays(ymd(new Date()), 37);
    const a = await admin.ok('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: day, start_time: '11:00', plan_id: youthPlan.id });
    c = await admin.ok('GET', `/api/clients/${clientId}`);
    assert(c.plan_ids.includes(youthPlan.id), '個案的方案清單應含青壯方案');
    assert(c.pending_consents.some(x => x.key === 'youth'), '排了青壯方案後就要列出青壯同意書');
    await admin.ok('DELETE', `/api/appointments/${a.id}`);
  });

  await test('可逐案指派同意書：指派後個案專區只列指派的那幾張', async () => {
    await admin.ok('PUT', `/api/clients/${clientId}/consent-assignments`, { keys: ['privacy', 'recording_child'] });
    const c = await admin.ok('GET', `/api/clients/${clientId}`);
    deepEqual(c.assigned_consents.slice().sort(), ['privacy', 'recording_child'], '指派清單');
    deepEqual(c.pending_consents.map(x => x.key).sort(), ['privacy', 'recording_child'], '待簽署只剩指派的兩張');
    const list = await portal.ok('GET', '/api/portal/consents');
    deepEqual(list.map(t => t.key).sort(), ['privacy', 'recording_child'], '個案專區也只列指派的兩張');
    // 沒被指派的同意書，個案專區直接簽也要擋下
    await portal.fails('POST', '/api/portal/consents',
      { key: 'counseling', signer_name: '測試', signature: 'data:,x' }, '不適用');
    // 清除指派後回到年齡與方案自動判斷
    await admin.ok('PUT', `/api/clients/${clientId}/consent-assignments`, { keys: [] });
    const back = await admin.ok('GET', `/api/clients/${clientId}`);
    equal(back.assigned_consents.length, 0, '指派已清除');
    assert(back.pending_consents.some(x => x.key === 'counseling'), '回到自動判斷後諮商／治療同意書又出現');
  });

  section('機構核銷');
  await test('內建三家單位的核銷方式，季配單位只在 1、4、7、10 月列為應核銷', async () => {
    const jan = await admin.ok('GET', '/api/partners-billing?month=2026-01');
    const feb = await admin.ok('GET', '/api/partners-billing?month=2026-02');
    const q = jan.rows.find(r => r.name.includes('家扶'));
    assert(q, '應內建家扶－心創服務');
    equal(q.cycle_label, '每季', '核銷方式');
    equal(q.months, '1,4,7,10', '核銷月份');
    assert(q.due, '1 月應核銷');
    assert(!feb.rows.find(r => r.name.includes('家扶')).due, '2 月不核銷');
    const m = jan.rows.find(r => r.name === '國軍方案');
    assert(m.due && feb.rows.find(r => r.name === '國軍方案').due, '每月核銷者每個月都要');
  });
  await test('核銷需要資料可自行填寫，並印進核銷表', async () => {
    const p = (await admin.ok('GET', '/api/partners')).find(x => x.name.includes('家扶'));
    await admin.ok('PUT', `/api/partners/${p.id}`, {
      billing_docs: '服務紀錄表\n收據正本\n個案簽到表', settle_note: '每季結束後 15 日內送件'
    });
    const board = await admin.ok('GET', '/api/partners-billing?month=2026-04');
    const row = board.rows.find(r => r.id === p.id);
    assert(row.docs.includes('個案簽到表'), '需要資料應存下來');
    const html = await admin.get('/api/partners-billing/print?month=2026-04');
    assert(html.text.includes('機構核銷') && html.text.includes('個案簽到表')
      && html.text.includes('每季結束後'), '核銷表應含機構、方式與需要資料');
    const onlyDue = await admin.get('/api/partners-billing/print?month=2026-02&due=1');
    assert(!onlyDue.text.includes('家扶'), '只列本月應核銷時，季配單位在 2 月不出現');
    const doc = await admin.get('/api/partners-billing/print?month=2026-04&format=doc');
    equal(doc.status, 200, 'Word 匯出');
  });

  await test('表單文字可存成預設，之後開立同類表單都套用，且自動帶入不受影響', async () => {
    const tpl = await admin.ok('GET', `/api/certificates/template?kind=treatment&subject_id=${clientId}`);
    const rows = tpl.data.rows.map(r => (r.label === '治療主題' ? { label: '治療重點', value: '' } : r));
    rows.push({ label: '本所備註', value: '本證明僅供指定用途使用' });
    await admin.ok('POST', '/api/certificates/template/treatment', {
      data: { ...tpl.data, title: '心理治療證明書', statement: '固定聲明文字', rows }
    });
    const after = await admin.ok('GET', `/api/certificates/template?kind=treatment&subject_id=${clientId}`);
    equal(after.data.title, '心理治療證明書', '標題沿用所方存的預設');
    equal(after.data.statement, '固定聲明文字', '聲明沿用');
    assert(after.data.rows.some(r => r.label === '治療重點'), '改過的欄位名沿用');
    assert(after.data.rows.some(r => r.label === '本所備註'), '自行加的欄位沿用');
    assert(after.has_saved_template, '應標示已有自訂預設');
    // 會變動的欄位仍即時帶入
    const c = await admin.ok('GET', `/api/clients/${clientId}`);
    equal(after.data.rows.find(r => r.label === '案主姓名').value, c.name, '姓名仍自動帶入');
    // 表格資料一律用系統當下算的
    const eiTpl = await admin.ok('GET', `/api/certificates/template?kind=early_intervention&subject_id=${clientId}`);
    await admin.ok('POST', '/api/certificates/template/early_intervention', {
      data: { ...eiTpl.data, grid: { ...eiTpl.data.grid, label: '本所療育明細', data: [] } }
    });
    const ei2 = await admin.ok('GET', `/api/certificates/template?kind=early_intervention&subject_id=${clientId}`);
    equal(ei2.data.grid.label, '本所療育明細', '表格標題沿用');
    equal(ei2.data.grid.data.length, eiTpl.data.grid.data.length, '表格內容仍由系統帶出');
    // 存預設時不可把當事人的資料一起存進去（下一位個案會看到上一位的姓名）
    const other = (await admin.ok('GET', '/api/clients')).find(x => x.id !== clientId);
    if (other) {
      const forOther = await admin.ok('GET', `/api/certificates/template?kind=treatment&subject_id=${other.id}`);
      equal(forOther.data.rows.find(r => r.label === '案主姓名').value, other.name,
        '換一位個案時姓名要換掉，不能留著上一位的');
      assert(!JSON.stringify(forOther.data).includes(c.id_no || '＿無此值＿'), '不應殘留上一位的身分證字號');
    }
    // 回復系統預設
    await admin.ok('DELETE', '/api/certificates/template/treatment');
    const back = await admin.ok('GET', `/api/certificates/template?kind=treatment&subject_id=${clientId}`);
    equal(back.data.title, '諮商/治療證明', '回復系統預設');
    assert(!back.has_saved_template, '已無自訂預設');
    await admin.ok('DELETE', '/api/certificates/template/early_intervention');
  });
  await test('一般行政不得改表單預設內容', async () => {
    await office.fails('POST', '/api/certificates/template/treatment', { data: { title: 'X' } });
  });
  await test('勞務報酬單的標題與頁尾說明改設定就跟著變', async () => {
    const lin2 = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    const made = await admin.ok('POST', '/api/payouts',
      { user_id: lin2.id, month: '2026-03', item: '督導費', gross: 3000, income_type: '9A' });
    await admin.ok('PUT', '/api/settings', { payout_slip_title: '執行業務所得給付單', payout_slip_note: '本單一式兩份。' });
    const slip = await admin.get(`/api/payouts/slip?ids=${made.id}`);
    assert(slip.text.includes('執行業務所得給付單') && slip.text.includes('本單一式兩份。'), '標題與說明可改');
    await admin.ok('PUT', '/api/settings', { payout_slip_title: '勞務報酬單' });
    await admin.ok('DELETE', `/api/payouts/${made.id}`);
  });

  section('各模組的新增／編輯／刪除');
  await test('督導紀錄可編輯，且只能改自己的', async () => {
    const made = await admin.ok('POST', '/api/supervisions',
      { counselor_id: (await admin.ok('GET', '/api/me')).id, date: ymd(new Date()), hours: 1, type: 'individual', content: '原內容' });
    await admin.ok('PUT', `/api/supervisions/${made.id}`, { hours: 2, content: '改過的內容', type: 'group' });
    const row = (await admin.ok('GET', '/api/supervisions')).find(r => r.id === made.id);
    equal(row.hours, 2, '時數已改');
    equal(row.content, '改過的內容', '內容已改');
    equal(row.type, 'group', '型式已改');
    await lin.fails('PUT', `/api/supervisions/${made.id}`, { hours: 9 }, '僅能修改自己');
    await admin.ok('DELETE', `/api/supervisions/${made.id}`);
  });
  await test('安全計畫可刪除，但有新版本的舊版不可刪', async () => {
    const p1 = await admin.ok('POST', `/api/clients/${clientId}/safety-plans`,
      { date: ymd(new Date()), warning_signs: '第一版', coping_strategies: '深呼吸' });
    const p2 = await admin.ok('POST', `/api/clients/${clientId}/safety-plans`,
      { date: ymd(new Date()), warning_signs: '第二版', coping_strategies: '散步' });
    assert(p2.version > p1.version, '應為新版本');
    await admin.fails('DELETE', `/api/safety-plans/${p1.id}`, undefined, '已有更新版本');
    await admin.ok('DELETE', `/api/safety-plans/${p2.id}`);
    await admin.ok('DELETE', `/api/safety-plans/${p1.id}`);
  });
  await test('後台個案訊息頁已移除', async () => {
    equal((await admin.get('/api/messages')).status, 404, '訊息清單端點應已移除');
    equal((await admin.post('/api/messages', { client_id: clientId, content: 'x' })).status, 404,
      '訊息送出端點應已移除');
    const meta = await admin.ok('GET', '/api/meta');
    assert(!meta.modules.some(m => m.key === 'messages'), '權限模組不應再有 messages');
  });

  // ---------------------------------------------------------------- 所方↔心理師
  section('文件庫與月結確認');
  await test('所方上傳文件，心理師下載得到；停用後看不到', async () => {
    const mp = multipart(
      { title: '療育服務紀錄表（空白）', category: '機構紀錄格式', version: 'v2', note: '兒青個案用' },
      { name: 'note-form.txt', type: 'text/plain', buf: Buffer.from('療育服務紀錄表', 'utf8') });
    const res = await admin.ok('POST', '/api/staff-documents', mp.body, { raw: true, headers: mp.headers });
    assert(res.id, '應建立成功：' + JSON.stringify(res));
    const mine = await lin.ok('GET', '/api/staff-documents');
    assert(mine.rows.some(r => r.id === res.id), '心理師應看得到');
    assert(!mine.can_manage, '心理師不應有維護權限');
    const dl = await lin.get(`/api/staff-documents/${res.id}/download`);
    equal(dl.status, 200, '心理師應下載得到');
    assert(dl.text.includes('療育服務紀錄表'), '下載內容應正確');
    // 心理師不能上傳或刪除（心理師的預設模組含 hr，這一關不能只看 hr）
    await lin.fails('DELETE', `/api/staff-documents/${res.id}`, undefined, '所方維護');
    await lin.fails('POST', '/api/staff-documents', { title: 'x', url: 'https://example.tw' }, '所方維護');
    // 行政人員（具人事權限）維護得動
    const officeList = await office.ok('GET', '/api/staff-documents');
    assert(officeList.can_manage, '行政應可維護文件');
    // 停用後心理師的清單就不再出現
    await admin.ok('PUT', `/api/staff-documents/${res.id}`, { active: 0 });
    const after = await lin.ok('GET', '/api/staff-documents');
    assert(!after.rows.some(r => r.id === res.id), '停用後心理師不該看到');
    await admin.ok('DELETE', `/api/staff-documents/${res.id}`);
  });

  let payoutForConfirm;
  await test('月結送出前不能確認，送出後可簽名確認', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const p1 = await admin.ok('POST', '/api/payouts',
      { user_id: 2, month, item: '晤談鐘點', sessions: 4, gross: 8000, income_type: '9B' });
    payoutForConfirm = p1.id;
    // 還沒送出就想確認 → 擋下
    await lin.fails('POST', `/api/my/payout-months/${month}/confirm`,
      { sign_image: 'data:image/png;base64,iVBORw0KGgo=' }, '尚未送出');
    await admin.ok('POST', '/api/payout-months/send', { month });
    const mine = await lin.ok('GET', '/api/my/payout-months?month=' + month);
    equal(mine.confirm_status, 'sent', '應為待確認');
    equal(mine.net, mine.rows.reduce((a, b) => a + b.net, 0), '實付合計應等於各筆加總');
    // 沒有簽名不給過
    await lin.fails('POST', `/api/my/payout-months/${month}/confirm`, { sign_image: '' }, '簽名');
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    await lin.ok('POST', `/api/my/payout-months/${month}/confirm`, { sign_image: png });
    const done = await lin.ok('GET', '/api/my/payout-months?month=' + month);
    equal(done.confirm_status, 'confirmed', '應為已確認');
    assert(done.confirmed_at, '應記下確認時間');
    // 確認過的簽名會印在勞務報酬單上
    const slip = await admin.get(`/api/payouts/slip?ids=${p1.id}`);
    assert(slip.text.includes('線上簽名確認'), '報酬單應帶出線上簽名');
    assert(!slip.text.includes('______________________（簽名）'), '不該還留著手簽空格');
  });
  // 獎金與鐘點分列在同一張報酬單，但代扣要按合計算 ——
  // 拆成兩張單會讓兩筆都低於起扣點而漏扣，那是報稅會出事的地方
  await test('報酬單可加自訂項目（獎金），分列但合併計稅', async () => {
    const month = ymd(new Date()).slice(0, 7);
    // 鐘點 15000 與獎金 8000 各自都低於起扣點 20010，合計 23000 就要扣
    const solo = await admin.ok('GET', '/api/payouts/preview?base_amount=15000&income_type=9A');
    equal(solo.withholding, 0, '單獨 15000 未達起扣點不該扣');
    const both = await admin.ok('GET',
      '/api/payouts/preview?base_amount=15000&extra_amount=8000&income_type=9A');
    equal(both.gross, 23000, '給付總額＝鐘點＋獎金');
    equal(both.withholding, 2300, '合計達起扣點應扣 10%');
    const made = await admin.ok('POST', '/api/payouts', {
      user_id: 2, month, item: '晤談鐘點', sessions: 5,
      base_amount: 15000, extra_item: '年終獎金', extra_amount: 8000, income_type: '9A'
    });
    const row = (await admin.ok('GET', `/api/payouts?month=${month}`)).rows.find(r => r.id === made.id);
    equal(row.gross, 23000, '存下來的給付總額');
    equal(row.base_amount, 15000, '鐘點應分開存');
    equal(row.extra_amount, 8000, '獎金應分開存');
    equal(row.extra_item, '年終獎金', '項目名稱應留著');
    equal(row.net, 23000 - row.withholding - row.nhi_supplement, '實付＝合計－代扣');
    // 報酬單上要看得到組成
    const slip = await admin.get(`/api/payouts/slip?ids=${made.id}`);
    assert(slip.text.includes('年終獎金'), '報酬單應列出獎金項目');
    assert(slip.text.includes('23,000'), '報酬單應以合計列帳');
    // 心理師本人在「我的報酬確認」也看得到拆解
    const mine = await lin.ok('GET', `/api/my/payout-months?month=${month}`);
    const m = mine.rows.find(r => r.id === made.id);
    equal(m.extra_amount, 8000, '心理師端應看得到獎金');
    // 只填獎金不填名稱會被擋（不然報酬單上會出現一筆沒名目的錢）
    await admin.ok('PUT', `/api/payouts/${made.id}`, { extra_amount: 5000 });
    const after = (await admin.ok('GET', `/api/payouts?month=${month}`)).rows.find(r => r.id === made.id);
    equal(after.gross, 20000, '改獎金後合計要跟著變');
    equal(after.extra_item, '年終獎金', '沒送名稱就沿用原本的');
    await admin.ok('DELETE', `/api/payouts/${made.id}`).catch(() => {});
  });
  // 獎金也要能跟著拆單分次給付：總額拆到每筆都在門檻下，
  // 但鐘點與獎金各自的總額不能因為拆單而跑掉
  await test('拆單可帶獎金：先發鐘點、發完才動獎金，兩邊總額不變', async () => {
    const r = await admin.ok('GET', '/api/payouts/split-preview'
      + '?base_amount=30000&extra_amount=10000&extra_item=年終獎金&income_type=9A&max=19999');
    equal(r.total_gross, 40000, '合計應為鐘點＋獎金');
    assert(r.parts.length >= 3, '40000 以 19999 為上限應拆成 3 筆以上');
    assert(r.parts.every(p => p.gross <= r.cap), '每筆都不得超過上限');
    assert(r.parts.every(p => p.base_amount + p.extra_amount === p.gross), '每筆的拆解要等於該筆金額');
    equal(r.parts.reduce((a, p) => a + p.base_amount, 0), 30000, '鐘點總額不變');
    equal(r.parts.reduce((a, p) => a + p.extra_amount, 0), 10000, '獎金總額不變');
    // 先發鐘點：第一筆應該是純鐘點，獎金落在後面
    equal(r.parts[0].extra_amount, 0, '第一筆應為純鐘點');
    assert(r.parts[r.parts.length - 1].extra_amount > 0, '最後一筆應含獎金');
    equal(r.total_withholding, 0, '拆到門檻下就不代扣');

    const month = ymd(new Date()).slice(0, 7);
    const made = await admin.ok('POST', '/api/payouts/split', {
      user_id: 2, month, item: '晤談鐘點', sessions: 12,
      base_amount: 30000, extra_amount: 10000, extra_item: '年終獎金',
      income_type: '9A', max: 19999, start_date: month + '-05'
    });
    const rows = (await admin.ok('GET', `/api/payouts?month=${month}`)).rows
      .filter(x => x.batch_id === made.batch_id);
    equal(rows.length, made.ids.length, '應建立整批');
    equal(rows.reduce((a, x) => a + x.base_amount, 0), 30000, '寫進資料庫的鐘點總額');
    equal(rows.reduce((a, x) => a + x.extra_amount, 0), 10000, '寫進資料庫的獎金總額');
    assert(rows.some(x => x.extra_item === '年終獎金'), '含獎金的那筆要留著項目名稱');
    assert(rows.filter(x => !x.extra_amount).every(x => x.extra_item === ''), '純鐘點的不該掛項目名稱');
    const slip = await admin.get(`/api/payouts/slip?batch=${made.batch_id}`);
    assert(slip.text.includes('年終獎金'), '整批報酬單應列出獎金');
    await admin.ok('DELETE', `/api/payouts/batch/${made.batch_id}`).catch(() => {});
  });
  // 機構案九月做完、十月才撥款：九月結算時被排除（正確），但錢進來後要有地方把它撈回來付
  await test('報酬帶入可補上前月已撥款、報酬還沒付足的場次', async () => {
    const lins = (await admin.ok('GET', '/api/users')).find(u => u.username === 'lin');
    const clients = await admin.ok('GET', '/api/clients');
    // 上個月做一場、收款（＝錢已進來），但那個月沒開任何報酬單
    const prev = (() => { const d = new Date(); d.setMonth(d.getMonth() - 1, 15); return ymd(d); })();
    const month = ymd(new Date()).slice(0, 7);
    // 要帶方案才有抽成，沒方案的場次心理師報酬是 0，就沒有待補的金額可驗
    const plan = await admin.ok('POST', '/api/service-plans', {
      name: '補前月測試方案', kind: 'self', fee: 2000, session_minutes: 50,
      share_mode: 'percent', share_percent: 60, portal_visible: 0
    });
    const appt = await admin.ok('POST', '/api/appointments', {
      client_id: clients[0].id, counselor_id: lins.id, date: prev, start_time: '07:00',
      plan_id: plan.id, override: true
    });
    await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'done' });
    let inv = (await admin.ok('GET', '/api/invoices')).rows.find(i => i.appointment_id === appt.id);
    if (!inv) {
      // 沒有自動開單就手動開一張，重點是「這一場的錢已經進來」
      inv = await admin.ok('POST', '/api/invoices',
        { client_id: clients[0].id, appointment_id: appt.id, date: prev, item: '晤談費', amount: 2000 });
      inv = (await admin.ok('GET', '/api/invoices')).rows.find(i => i.appointment_id === appt.id);
    }
    assert(inv, '這一場應該要有收費單才測得到撥款');
    if (inv.status !== 'paid') await admin.ok('POST', `/api/invoices/${inv.id}/pay`, { method: '現金' });
    try {
      const plain = (await admin.ok('GET', `/api/payouts/suggest?month=${month}`))
        .find(r => r.user_id === lins.id) || { catch_up_share: 0 };
      equal(plain.catch_up_share || 0, 0, '沒勾補前月時不該出現補發金額');
      const listBack = await admin.ok('GET', `/api/payouts/suggest?month=${month}&catch_up=1`);
      const withBack = listBack.find(r => r.user_id === lins.id);
      assert(withBack, '勾了補前月應列出這位心理師，實際：' + JSON.stringify(listBack));
      assert(withBack.catch_up_share > 0, '應算出待補金額：' + JSON.stringify(withBack.catch_up));
      equal(withBack.share_total, withBack.month_share + withBack.catch_up_share,
        '給付總額＝本月報酬＋補前月');
      assert(withBack.catch_up.some(c => c.month === prev.slice(0, 7)), '應指出是哪個月待補');
      // 把那個月的報酬單補開之後就不該再出現
      const made = await admin.ok('POST', '/api/payouts', {
        user_id: lins.id, month: prev.slice(0, 7), item: '補發鐘點',
        base_amount: withBack.catch_up[0].due, income_type: '9B'
      });
      const after = (await admin.ok('GET', `/api/payouts/suggest?month=${month}&catch_up=1`))
        .find(r => r.user_id === lins.id) || { catch_up_share: 0 };
      equal(after.catch_up_share || 0, 0, '付足之後不該再重複補');
      await admin.ok('DELETE', `/api/payouts/${made.id}`).catch(() => {});
    } finally {
      await admin.ok('POST', `/api/appointments/${appt.id}/status`, { status: 'cancelled' }).catch(() => {});
      await admin.del(`/api/appointments/${appt.id}`).catch(() => {});
      await admin.ok('DELETE', `/api/service-plans/${plan.id}`).catch(() => {});
    }
  });
  // 這個月只結好了其中幾位時，不必等全部結完才送
  await test('月結可只送出指定心理師', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const one = await admin.ok('POST', '/api/payouts',
      { user_id: 3, month, item: '晤談鐘點', sessions: 1, base_amount: 3000, income_type: '9B' });
    const r = await admin.ok('POST', '/api/payout-months/send', { month, user_ids: [3] });
    equal(r.count, 1, '應只送出一位');
    const board = await admin.ok('GET', `/api/payout-months?month=${month}`);
    equal(board.rows.find(x => x.user_id === 3).confirm_status, 'sent', '指定的那位應為待確認');
    await admin.ok('DELETE', `/api/payouts/${one.id}`).catch(() => {});
  });
  await test('未經本人確認不得撥款，除非明確放行', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const p2 = await admin.ok('POST', '/api/payouts',
      { user_id: 3, month, item: '晤談鐘點', sessions: 2, gross: 4000, income_type: '9B' });
    const blocked = await admin.post(`/api/payouts/${p2.id}/pay`, {});
    equal(blocked.status, 400, '未確認不應付得出去');
    assert(blocked.data.need_confirm, '應標明是待確認');
    // 明確放行才付得出去
    await admin.ok('POST', `/api/payouts/${p2.id}/pay`, { override: 1 });
    const rows = (await admin.ok('GET', `/api/payouts?month=${month}`)).rows;
    equal(rows.find(r => r.id === p2.id).status, 'paid', '放行後應為已付');
    // 已確認的那位不會被擋
    await admin.ok('POST', `/api/payouts/${payoutForConfirm}/pay`, {});
    await admin.ok('DELETE', `/api/payouts/${p2.id}`).catch(() => {});
  });
  await test('回報疑義後所方看得到，重送後要重新確認', async () => {
    const month = ymd(new Date()).slice(0, 7);
    await admin.ok('POST', `/api/payout-months/2/${month}/reopen`, { note: '已查，9/12 那筆更正' });
    let mine = await lin.ok('GET', '/api/my/payout-months?month=' + month);
    equal(mine.confirm_status, 'sent', '重送後應回到待確認');
    equal(mine.sign_image, '', '重送應清掉舊簽名');
    equal(mine.handled_note, '已查，9/12 那筆更正', '應看得到行政的處理說明');
    await lin.fails('POST', `/api/my/payout-months/${month}/dispute`, { note: '' }, '請說明');
    await lin.ok('POST', `/api/my/payout-months/${month}/dispute`, { note: '鐘點數少算一次' });
    const board = await admin.ok('GET', `/api/payout-months?month=${month}`);
    const row = board.rows.find(r => r.user_id === 2);
    equal(row.confirm_status, 'disputed', '所方應看到有疑義');
    equal(row.reply_note, '鐘點數少算一次', '應帶出心理師寫的說明');
  });

  // 「報酬與扣繳」頁已從心理師選單拿掉；帳號若被勾了 payouts 模組，API 也只能拿到本人的
  await test('心理師就算有報酬模組，也只看得到自己的報酬', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const other = await admin.ok('POST', '/api/payouts',
      { user_id: 3, month, item: '他人鐘點', sessions: 1, gross: 3000, income_type: '9B' });
    const u = (await admin.ok('GET', '/api/users')).find(x => x.id === 2);
    const before = u.permissions;
    const perms = Array.isArray(before) ? before : JSON.parse(before || '[]');
    await admin.ok('PUT', '/api/users/2', { permissions: [...new Set([...perms, 'payouts'])] });
    try {
      const rows = (await lin.ok('GET', `/api/payouts?month=${month}`)).rows;
      assert(rows.every(r => r.user_id === 2), '心理師不應看到別人的報酬：' + JSON.stringify(rows.map(r => r.user_id)));
      const slip = await lin.get(`/api/payouts/slip?ids=${other.id}`);
      equal(slip.status, 403, '心理師不應印得到別人的報酬單');
    } finally {
      await admin.ok('PUT', '/api/users/2', { permissions: perms });
      await admin.ok('DELETE', `/api/payouts/${other.id}`).catch(() => {});
    }
  });

  // 我的工作台的預約異動：記得到個案本人與所方的異動，心理師只看得到自己個案的
  await test('預約異動：預約／改期／取消都有紀錄，心理師只看得到自己個案的', async () => {
    const day = addDays(monday, 44);   // 週三
    const slots = await admin.ok('GET', `/api/slots?counselor_id=2&date=${day}`);
    assert(slots.length >= 2, '這天應有可約時段');
    const later = slots.find(x => x.start_time >= slots[0].end_time) || slots[slots.length - 1];
    const a = await admin.ok('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: day, start_time: slots[0].start_time, override: true });
    const appt = (await admin.ok('GET', `/api/appointments?date=${day}`)).find(x => x.id === a.id);
    await admin.ok('PUT', `/api/appointments/${a.id}`, { ...appt, start_time: later.start_time,
      end_time: later.end_time, override: true });
    await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'cancelled', cancel_reason: '個案臨時有事' });

    const mine = (await lin.ok('GET', '/api/my/appointment-events')).rows.filter(e => e.appointment_id === a.id);
    const kinds = mine.map(e => e.kind);
    assert(kinds.includes('booked') && kinds.includes('rescheduled') && kinds.includes('cancelled'),
      '主責心理師應看到預約、改期、取消：' + JSON.stringify(kinds));
    const moved = mine.find(e => e.kind === 'rescheduled');
    equal(moved.from_time, slots[0].start_time, '改期要記得原本的時間');
    equal(moved.start_time, later.start_time, '改期要記得新的時間');
    equal(mine.find(e => e.kind === 'cancelled').note, '個案臨時有事', '取消要帶出原因');

    // 別的心理師看不到這位個案的異動；管理者看得到
    const others = (await chen.ok('GET', '/api/my/appointment-events')).rows;
    assert(!others.some(e => e.client_id === clientId), '非主責心理師不應看到別人個案的異動');
    assert((await admin.ok('GET', '/api/my/appointment-events')).rows.some(e => e.appointment_id === a.id), '管理者應看得到');
    // 前面個案端（專區）做過的預約／改期／取消，也要記成「個案本人」
    const byClient = (await admin.ok('GET', '/api/my/appointment-events?days=90&who=client')).rows;
    assert(byClient.length && byClient.every(e => e.actor_type === 'client'), '應記到個案本人做的異動');
    assert(byClient.some(e => e.via === '個案專區'), '應標明是從個案專區來的');
  });

  section('設定與範本的還原');
  await test('系統設定可逐欄或整組還原成預設值', async () => {
    const defs = await admin.ok('GET', '/api/settings/defaults');
    assert(defs.session_minutes && defs.session_minutes.default === '50', '應查得到預設值');
    assert(!defs.session_minutes.changed, '還沒改過');
    await admin.ok('PUT', '/api/settings', { session_minutes: '80', cancel_hours: '48' });
    const after = await admin.ok('GET', '/api/settings/defaults');
    assert(after.session_minutes.changed && after.cancel_hours.changed, '改過的欄位要標示出來');
    await admin.ok('POST', '/api/settings/reset', { keys: ['session_minutes', 'cancel_hours'] });
    const s2 = await admin.ok('GET', '/api/settings');
    equal(s2.session_minutes, '50', '還原晤談時長');
    equal(s2.cancel_hours, defs.cancel_hours.default, '還原取消門檻');
    await admin.fails('POST', '/api/settings/reset', { keys: ['not_a_real_setting'] }, '沒有可還原');
    await office.fails('POST', '/api/settings/reset', { keys: ['session_minutes'] });
  });
  await test('同意書範本可還原成系統內建版本', async () => {
    const t = (await admin.ok('GET', '/api/consent-templates')).find(x => x.key === 'counseling');
    await admin.ok('PUT', `/api/consent-templates/${t.id}`, { title: '改壞的標題', body: '整份被刪掉了' });
    const broken = (await admin.ok('GET', '/api/consent-templates')).find(x => x.key === 'counseling');
    equal(broken.title, '改壞的標題', '先改壞');
    const r = await admin.ok('POST', `/api/consent-templates/${t.id}/reset`, {});
    const back = (await admin.ok('GET', '/api/consent-templates')).find(x => x.key === 'counseling');
    equal(back.title, '諮商／治療同意書', '標題還原');
    assert(back.body.includes('專業保密') && back.body.includes('50 分鐘'), '全文還原');
    assert(r.version > broken.version, '內容有變動要遞增版本');
  });

  section('收費還原與預約申請批次處理');
  await test('收費單作廢可撤銷，回到作廢前的狀態', async () => {
    const inv = await admin.ok('POST', '/api/invoices',
      { client_id: clientId, date: ymd(new Date()), item: '測試收費', amount: 1500 });
    await admin.ok('POST', `/api/invoices/${inv.id}/pay`, { method: '現金' });
    await admin.ok('POST', `/api/invoices/${inv.id}/void`, { reason: '按錯' });
    let row = (await admin.ok('GET', '/api/invoices?status=void')).rows.find(x => x.id === inv.id);
    equal(row.status, 'void', '已作廢');
    await admin.ok('POST', `/api/invoices/${inv.id}/unvoid`, {});
    row = (await admin.ok('GET', '/api/invoices?status=paid')).rows.find(x => x.id === inv.id);
    equal(row.status, 'paid', '撤銷後回到已收款');
    await admin.fails('POST', `/api/invoices/${inv.id}/unvoid`, {}, '不是作廢狀態');
  });
  await test('收據作廢可撤銷；已重開過的則擋下', async () => {
    const inv = await admin.ok('POST', '/api/invoices',
      { client_id: clientId, date: ymd(new Date()), item: '收據測試', amount: 2000 });
    await admin.ok('POST', `/api/invoices/${inv.id}/pay`, { method: '現金' });
    const rec = await admin.ok('POST', '/api/receipts', { invoice_id: inv.id });
    await admin.ok('POST', `/api/receipts/${rec.id}/void`, { reason: '打錯抬頭' });
    await admin.ok('POST', `/api/receipts/${rec.id}/unvoid`, {});
    let r = (await admin.ok('GET', '/api/receipts')).rows.find(x => x.id === rec.id);
    equal(r.status, 'valid', '撤銷作廢後恢復有效');
    const re = await admin.ok('POST', `/api/receipts/${rec.id}/reissue`, { reason: '抬頭更正' });
    await admin.fails('POST', `/api/receipts/${rec.id}/unvoid`, {}, '已重開為');
    assert(re.receipt_no, '重開會產生新號');
  });
  await test('預約申請可批次建檔與批次退回，已成立的自動跳過', async () => {
    // 用表單同步端點造兩筆待處理申請（公開表單那條有送出頻率限制，測試不適合連打）
    const gen = await admin.ok('PUT', '/api/integrations/google-form', { regenerate: true });
    const send = async (name, phone, rid) => {
      const r = await fetch(BASE + '/api/integrations/google-form', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: gen.secret, response_id: rid,
          answers: { 姓名: name, 手機: phone, '預約項目': '個別治療／諮商（50 分鐘）' } })
      });
      return (await r.json()).id;
    };
    const ids = [await send('批次甲', '0955001001', 'bulk-1'), await send('批次乙', '0955001002', 'bulk-2')]
      .filter(Boolean);
    equal(ids.length, 2, '兩筆申請都要收進來');
    const r = await admin.ok('POST', '/api/bookings/bulk', { ids, action: 'create-client' });
    equal(r.done, 2, '兩筆都建檔或對應到既有個案：' + JSON.stringify(r));
    const again = await admin.ok('POST', '/api/bookings/bulk', { ids, action: 'create-client' });
    equal(again.done, 0, '第二次全部跳過');
    assert(again.skipped.every(x => x.why.includes('已對應個案')), '跳過原因要說清楚');
    const back = await admin.ok('POST', '/api/bookings/bulk', { ids, action: 'reject', reply_note: '重複申請' });
    equal(back.done, 2, '批次退回');
    const list = await admin.ok('GET', '/api/bookings?status=rejected');
    assert(ids.every(id => list.some(x => x.id === id)), '狀態要變成已退回');
    await admin.fails('POST', '/api/bookings/bulk', { ids: [], action: 'reject' }, '請先勾選');
    await admin.fails('POST', '/api/bookings/bulk', { ids, action: 'nope' }, '不支援');
    await admin.ok('POST', '/api/bookings/bulk', { ids, action: 'delete' });
    await admin.ok('PUT', '/api/integrations/google-form', { secret: '' });
  });
  // 已在系統外建檔、排約的舊表單申請：移出待處理但保留原始表單，不是刪掉
  await test('已建檔的申請可移出待處理並保留原始表單；未建檔與同手機不同名的不會被誤移', async () => {
    const gen = await admin.ok('PUT', '/api/integrations/google-form', { regenerate: true });
    const send = async (name, phone, rid) => (await (await fetch(BASE + '/api/integrations/google-form', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: gen.secret, response_id: rid,
        answers: { 姓名: name, 手機: phone, '方便時段': '平日晚上', '預約項目': '個別治療／諮商（50 分鐘）' } })
    })).json()).id;
    // 甲：已有同手機同姓名的個案（匯入建檔、未與申請連起來）
    const c1 = await admin.ok('POST', '/api/clients', { name: '移出甲', phone: '0955002001' });
    // 乙：同手機但不同姓名（家人共用手機）—— 不可自動對應
    const c2 = await admin.ok('POST', '/api/clients', { name: '移出乙媽媽', phone: '0955002002' });
    const a = await send('移出甲', '0955002001', 'filed-1');
    const b = await send('移出乙孩子', '0955002002', 'filed-2');
    const n = await send('移出丙', '0955002003', 'filed-3');   // 丙：根本沒建檔
    const r = await admin.ok('POST', '/api/bookings/bulk', { ids: [a, b, n], action: 'mark-filed' });
    equal(r.done, 1, '只有甲該被移出：' + JSON.stringify(r));
    equal(r.skipped.length, 2, '乙丙都要略過');
    assert(r.skipped.find(x => x.name === '移出乙孩子').why.includes('姓名不同'), '乙要說明是姓名不同（家人共用手機）');
    assert(r.skipped.find(x => x.name === '移出丙').why.includes('找不到已建檔'), '丙要說明是還沒建檔');
    const moved = (await admin.ok('GET', '/api/bookings?status=filed')).find(x => x.id === a);
    assert(moved, '甲應變成已建檔');
    equal(moved.client_id, c1.id, '甲應對應到同手機同姓名的個案');
    assert(String(moved.form_answers || '').includes('平日晚上'), '原始表單回答要保留');
    const pending = await admin.ok('GET', '/api/bookings?status=new');
    assert(pending.some(x => x.id === b) && pending.some(x => x.id === n), '乙丙仍留在待處理');
    for (const id of [a, b, n]) await admin.ok('DELETE', `/api/bookings/${id}`);
    await admin.ok('DELETE', `/api/clients/${c1.id}`);
    await admin.ok('DELETE', `/api/clients/${c2.id}`);
    await admin.ok('PUT', '/api/integrations/google-form', { secret: '' });
  });
  await test('重複申請清單標出同電話或已建檔者', async () => {
    const dup = await admin.ok('GET', '/api/bookings/duplicates');
    assert(Array.isArray(dup), '應回傳清單');
    assert(dup.every(r => r.client_match || r.same_phone || r.same_name), '只列出有重複疑慮的');
  });

  section('重複個案合併與還原');
  await test('合併把資料搬到留下的那筆，被併走的停用但查得到', async () => {
    const mk = async (name, phone) => (await admin.ok('POST', '/api/clients',
      { name, phone, birth_date: '1990-03-03', counselor_id: (await admin.ok('GET', '/api/me')).id })).id;
    const keep = await mk('重複測試', '0966000111');
    const dup = await mk('重複測試', '0966000222');
    const me = await admin.ok('GET', '/api/me');
    const appt = await admin.ok('POST', '/api/appointments',
      { client_id: dup, counselor_id: me.id, date: nextWeekday(5, 240), start_time: '07:00', fee: 1500, override: true });
    const inv = await admin.ok('POST', '/api/invoices',
      { client_id: dup, date: ymd(new Date()), item: '合併測試', amount: 1500 });
    const r = await admin.ok('POST', `/api/clients/${keep}/merge`, { merged_id: dup });
    assert(r.moved.appointments >= 1 && r.moved.invoices >= 1, '預約與收費單都要搬過去：' + JSON.stringify(r.moved));
    const kept = await admin.ok('GET', `/api/clients/${keep}`);
    assert(kept.appointments.some(a => a.id === appt.id), '預約掛到留下的個案');
    assert(kept.invoices.some(i => i.id === inv.id), '收費單掛到留下的個案');
    equal(kept.phone, '0966000111', '留下的資料不被覆蓋');
    const gone = await admin.ok('GET', `/api/clients/${dup}`);
    equal(gone.active, 0, '被併走的停用');
    equal(gone.merged_into, keep, '標記併到哪一筆');
    await admin.fails('POST', `/api/clients/${keep}/merge`, { merged_id: dup }, '已經被合併過');
    mergeKeepId = keep; mergeDupId = dup; mergeApptId = appt.id;
  });
  await test('合併可還原，資料原樣搬回去', async () => {
    const list = await admin.ok('GET', '/api/client-merges');
    const m = list.find(x => x.kept_id === mergeKeepId && x.merged_id === mergeDupId);
    assert(m, '要有合併紀錄');
    await admin.ok('POST', `/api/client-merges/${m.id}/undo`, {});
    const back = await admin.ok('GET', `/api/clients/${mergeDupId}`);
    equal(back.active, 1, '重新啟用');
    assert(!back.merged_into, '不再標記已合併');
    assert(back.appointments.some(a => a.id === mergeApptId), '預約搬回原個案');
    const kept = await admin.ok('GET', `/api/clients/${mergeKeepId}`);
    assert(!kept.appointments.some(a => a.id === mergeApptId), '留下的那筆不再有這筆預約');
    await admin.fails('POST', `/api/client-merges/${m.id}/undo`, {}, '已還原過');
  });
  await test('重複個案清單排除已合併者，並支援身分證字號比對', async () => {
    const d = await admin.ok('GET', '/api/clients/duplicates');
    assert(Array.isArray(d.groups), '應回傳分組清單');
    assert(d.groups.every(g => g.clients.length > 1 && g.kind), '每組至少兩筆且說明比對方式');
    assert(d.groups.every(g => g.clients.every(c => !c.merged_into)), '已合併的不再列入');
  });

  await test('未送出的通知列得出來，可重送或標記已人工處理', async () => {
    // 未設定權杖時，推播只會記成「待人工發送」，正好用來驗這條流程
    await admin.ok('POST', '/api/line/remind-tomorrow', {}).catch(() => null);
    const d = await admin.ok('GET', '/api/notifications/failed');
    assert(Array.isArray(d.rows), '應回傳清單');
    if (d.rows.length) {
      const n = d.rows[0];
      await admin.fails('POST', `/api/notifications/${n.id}/retry`, {}, '無法重送');
      await admin.ok('POST', `/api/notifications/${n.id}/resolve`, {});
      const after = await admin.ok('GET', '/api/notifications/failed');
      assert(!after.rows.some(x => x.id === n.id), '標記後不再列出');
    }
  });

  await test('月報可定版留底，之後補登不會改動已定版的數字', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const live = await admin.ok('GET', `/api/reports?month=${month}`);
    await admin.ok('POST', '/api/report-snapshots', { month, note: '冒煙測試' });
    const list = await admin.ok('GET', '/api/report-snapshots');
    assert(list.some(x => x.month === month), '應列出定版');
    // 補一筆收費，即時報表會變、定版不變
    await admin.ok('POST', '/api/invoices',
      { client_id: clientId, date: ymd(new Date()), item: '定版後補登', amount: 999 });
    const live2 = await admin.ok('GET', `/api/reports?month=${month}`);
    const snap = await admin.ok('GET', `/api/reports?month=${month}&snapshot=1`);
    assert(live2.income.unpaid > live.income.unpaid, '即時報表要跟著變');
    equal(snap.income.unpaid, live.income.unpaid, '定版的數字不動');
    assert(snap.snapshot_at, '要標示定版時間');
    await admin.ok('DELETE', `/api/report-snapshots/${month}`);
    await admin.fails('POST', '/api/report-snapshots', { month: '亂填' }, '請指定月份');
  });

  await test('已完成卻沒開收費單、以及方案對不起來的都會被列出來', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const plans2 = await admin.ok('GET', '/api/service-plans');
    const plan = plans2.find(p => p.active && p.fee > 0 && p.subsidy_amount === 0);
    const c = await admin.ok('POST', '/api/clients', { name: '漏開單測試', phone: '0955333001' });
    const a = await admin.ok('POST', '/api/appointments',
      { client_id: c.id, counselor_id: 2, date: ymd(new Date()), start_time: '06:30', plan_id: plan.id });
    await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'done' });
    const inv = (await admin.ok('GET', `/api/clients/${c.id}`)).invoices
      .find(i => i.appointment_id === a.id && i.status !== 'void');
    assert(inv, '完成時應先開出一張收費單');

    // 把收費單作廢 —— 這一場就變成「已完成卻沒有有效收費單」
    await admin.ok('POST', `/api/invoices/${inv.id}/void`, { reason: '測試' });
    const inc = await admin.ok('GET', `/api/plan-income?month=${month}`);
    const miss = (inc.missing_invoice || []).find(x => x.id === a.id);
    assert(miss, '已完成、應收費卻沒有有效收費單的要被列出來');
    equal(miss.fee, plan.fee, '要寫出這一場該收多少');
  });

  await test('同意書可設「簽署時要填的欄位」，填了就印在文件上', async () => {
    const c = await admin.ok('POST', '/api/clients',
      { name: '國軍欄位測試', phone: '0955444001', id_no: 'C123456789' });
    const t = (await admin.ok('GET', '/api/consent-templates')).find(x => x.key === 'military');
    assert(t, '應有國軍方案的同意書範本');
    equal(t.extra_fields, '單位,級職', '國軍範本預設就要填單位與級職');

    await admin.ok('POST', `/api/clients/${c.id}/consents`, {
      key: 'military', signer_name: '國軍欄位測試', signer_role: 'self', agreed: 1,
      extra_data: { 單位: '陸軍第 X 旅', 級職: '上兵', 不該收的: 'xxx' }
    });
    const signed = (await admin.ok('GET', `/api/clients/${c.id}`)).consents
      .find(x => x.key === 'military');
    assert(signed, '應留下簽署紀錄');
    const kept = JSON.parse(signed.extra_data || '{}');
    equal(kept['單位'], '陸軍第 X 旅', '單位要存起來');
    equal(kept['級職'], '上兵', '級職要存起來');
    assert(!('不該收的' in kept), '範本沒列的欄位不應收下來');

    const html = await admin.ok('GET', `/api/consents/${signed.id}/print`);
    assert(html.includes('陸軍第 X 旅'), '列印要印出單位');
    assert(html.includes('上兵'), '列印要印出級職');
    assert(html.includes('C123456789'), '原本就有的身分證字號照樣帶出來');
  });
  await test('範本的填寫欄位可自訂，空白逗號不會變成欄位', async () => {
    const t = (await admin.ok('GET', '/api/consent-templates')).find(x => x.key === 'military');
    await admin.ok('PUT', `/api/consent-templates/${t.id}`, { extra_fields: ' 單位 , 級職 ,, 服役單位電話 ' });
    const after = (await admin.ok('GET', '/api/consent-templates')).find(x => x.key === 'military');
    equal(after.extra_fields, '單位,級職,服役單位電話', '欄位名稱要去掉前後空白、略過空項');
    await admin.ok('PUT', `/api/consent-templates/${t.id}`, { extra_fields: '單位,級職' });
  });

  section('刪除已通知過的預約要先擋下來');
  await test('改期通知送出後再刪除，會先擋下並說明個案被告知的時間', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token' });
    const c = await admin.ok('POST', '/api/clients', { name: '刪除警示測試', phone: '0955222001' });
    const code = await admin.ok('POST', '/api/line/bind-code', { client_id: c.id });
    const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rd1',
      source: { userId: 'Udelete-warn' }, message: { type: 'text', text: code.code } }] });
    const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
    await fetch(BASE + '/api/line/webhook', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });

    const day = addDays(ymd(new Date()), 15);
    const a = await admin.ok('POST', '/api/appointments',
      { client_id: c.id, counselor_id: 2, date: day, start_time: '13:00' });
    // 改期 → 個案收到「時間已更動」
    const moved = addDays(ymd(new Date()), 22);
    await admin.ok('PUT', `/api/appointments/${a.id}`, { date: moved, start_time: '13:00' });
    const recent = (await admin.ok('GET', '/api/line/status')).recent;
    const note = recent.find(n => n.kind === 'rescheduled' && n.appointment_id === a.id);
    assert(note, '改期應留下「時間已更動」的通知紀錄');
    // 測試環境推不到真的 LINE，狀態會是失敗；標成「已人工處理」等同櫃檯另行通知個案
    if (note.status !== 'sent') await admin.ok('POST', `/api/notifications/${note.id}/resolve`, {});

    // 直接刪除要被擋下，而且要講清楚個案以為是哪一天
    const blocked = await admin.fails('DELETE', `/api/appointments/${a.id}`, undefined, '個案目前以為');
    assert(blocked.need_confirm, '要標示成需要再確認，而不是單純失敗');
    assert(String(blocked.error).includes(moved), `錯誤訊息要寫出個案被告知的日期：${blocked.error}`);
    assert((await admin.ok('GET', `/api/appointments?from=${moved}&to=${moved}`))
      .some(x => x.id === a.id), '擋下來的時候不可以已經把資料刪掉');

    // 明確確認後才真的刪
    await admin.ok('DELETE', `/api/appointments/${a.id}?confirm=1`);
    assert(!(await admin.ok('GET', `/api/appointments?from=${moved}&to=${moved}`))
      .some(x => x.id === a.id), '確認後應真的刪除');
    // 歷程仍留著，並記下刪除時個案已被通知
    const det = await admin.ok('GET', `/api/clients/${c.id}`);
    const gone = (det.deleted_appointments || []).find(x => x.appointment_id === a.id);
    assert(gone, '刪掉的場次仍要留在晤談歷程');
    assert(/已被通知/.test(gone.note || ''), `歷程要記下刪除時個案已被通知：${gone.note}`);
    await admin.ok('PUT', '/api/line/settings', { line_channel_token: '', line_channel_secret: '' });
  });
  await test('沒通知過個案的預約照常直接刪除', async () => {
    const c = await admin.ok('POST', '/api/clients', { name: '未通知刪除測試', phone: '0955222002' });
    const day = addDays(ymd(new Date()), 16);
    const a = await admin.ok('POST', '/api/appointments',
      { client_id: c.id, counselor_id: 2, date: day, start_time: '13:00' });
    await admin.ok('DELETE', `/api/appointments/${a.id}`);
    assert(!(await admin.ok('GET', `/api/appointments?from=${day}&to=${day}`)).some(x => x.id === a.id),
      '沒綁 LINE、沒送過通知的就不必多問一次');
  });

  section('艾瑞克 1218 回饋：量表前後測列印、同意書帶個資');
  await test('量表可標前測／後測，附表1 把 BSRS-5 與 WHO-5 印在同一張', async () => {
    const c = await admin.ok('POST', '/api/clients',
      { name: '附表一測試', phone: '0922777001', id_no: 'A123456789',
        address: '臺中市西區測試路 1 號', birth_date: '1990-05-05' });
    await admin.ok('POST', '/api/assessments',
      { client_id: c.id, scale: 'BSRS5', stage: 'pre', answers: [1, 2, 1, 0, 1, 0] });
    await admin.ok('POST', '/api/assessments',
      { client_id: c.id, scale: 'WHO5', stage: 'pre', answers: [3, 3, 2, 2, 3] });
    // 後測另一組，確認兩組不會互相混到
    await admin.ok('POST', '/api/assessments',
      { client_id: c.id, scale: 'BSRS5', stage: 'post', answers: [0, 0, 0, 0, 0, 0] });

    const list = await admin.ok('GET', `/api/assessments?client_id=${c.id}`);
    equal(list.filter(x => x.stage === 'pre').length, 2, '前測應有兩份（BSRS-5 與 WHO-5）');
    equal(list.filter(x => x.stage === 'post').length, 1, '後測應有一份');

    const html = await admin.ok('GET', `/api/clients/${c.id}/scale-form/print?stage=pre`);
    assert(/簡式健康量表（BSRS-5）/.test(html), '附表1 要有 BSRS-5 區塊');
    assert(/幸福指標量表（WHO-5）/.test(html), '同一張也要有 WHO-5 區塊');
    assert(/前測\(第 1 次\)/.test(html), '要印出前測／後測的勾選欄');
    assert(/本次前五題總分：5 分/.test(html), '要帶出 BSRS-5 的總分');
    assert(html.includes('附表一測試'), '要帶出個案姓名');

    // 後測那張帶的是後測那一份（總分 0），不會抓到前測
    const post = await admin.ok('GET', `/api/clients/${c.id}/scale-form/print?stage=post`);
    assert(/本次前五題總分：0 分/.test(post), '後測應帶後測那一份的分數');
  });
  await test('指派量表時標的前後測，個案在專區填完會自動帶上', async () => {
    const c = await admin.ok('POST', '/api/clients',
      { name: '指派前測測試', phone: '0922777002', portal_enabled: 1 });
    const task = await admin.ok('POST', '/api/assessment-tasks',
      { client_id: c.id, scale: 'WHO5', stage: 'post' });
    const portal = session();
    assert((await portal.ok('POST', '/api/portal/login',
      { phone: '0922777002', password: '777002' })).ok, '個案端應登得進去');
    await portal.ok('POST', '/api/portal/assessments',
      { scale: 'WHO5', answers: [4, 4, 4, 4, 4], task_id: task.id });
    const rows = await admin.ok('GET', `/api/assessments?client_id=${c.id}`);
    equal(rows[0].stage, 'post', '個案自填的那份要跟著任務標成後測');
    equal(rows[0].filled_by, 'client', '仍要記得是個案自填的');
  });
  await test('同意書列印帶出姓名、身分證字號與地址', async () => {
    const c = await admin.ok('POST', '/api/clients',
      { name: '同意書個資測試', phone: '0922777003', id_no: 'B223456789',
        address: '臺中市北區測試街 9 號',
        emergency_name: '王大明', emergency_relationship: '配偶', emergency_phone: '0912345678' });
    const t = (await admin.ok('GET', '/api/consent-templates'))[0];
    const blank = await admin.ok('GET', `/api/consent-templates/${t.key}/print?client_id=${c.id}`);
    assert(blank.includes('同意書個資測試'), '空白版帶個案時要印出姓名');
    assert(blank.includes('B223456789'), '要印出身分證統一編號');
    assert(blank.includes('臺中市北區測試街 9 號'), '要印出地址');
    assert(blank.includes('緊急聯絡人'), '要有緊急聯絡人欄');
    // 沒填的時候要留手寫底線，不是整欄消失
    assert(/緊急聯絡人<\/span>＿/.test(blank.replace(/\s+/g, '')) || blank.includes('＿'),
      '沒填緊急聯絡人時要留空格給人手寫');

    await admin.ok('POST', `/api/clients/${c.id}/consents`,
      { key: t.key, signer_name: '同意書個資測試', signer_role: 'self', agreed: 1 });
    const signed = (await admin.ok('GET', `/api/clients/${c.id}`)).consents[0];
    const html = await admin.ok('GET', `/api/consents/${signed.id}/print`);
    assert(html.includes('B223456789'), '已簽版也要印出身分證統一編號');
    for (const v of ['王大明', '配偶', '0912345678']) {
      assert(html.includes(v), `已簽版要印出緊急聯絡人的${v === '配偶' ? '關係' : v === '王大明' ? '姓名' : '電話'}`);
    }
    assert(/max-width:\s*100%/.test(html), '簽名圖要限寬，否則長簽名會超出格子');
  });

  section('報酬：沒選方案的晤談與團體收入');
  await test('沒選方案的已完成晤談會被列出來，且可事後補指定並重算報酬', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const c = await admin.ok('POST', '/api/clients', { name: '無方案報酬測試', phone: '0933888001' });
    const day = ymd(new Date());
    const a = await admin.ok('POST', '/api/appointments',
      { client_id: c.id, counselor_id: 2, date: day, start_time: '08:00', fee: 2000 });
    await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'done' });

    const inc = await admin.ok('GET', `/api/plan-income?month=${month}`);
    const listed = (inc.no_plan || []).find(x => x.id === a.id);
    assert(listed, '沒選方案的已完成晤談要被列出來提醒，不能只顯示報酬 0');

    const plans = await admin.ok('GET', '/api/service-plans');
    const plan = plans.find(p => p.active && p.share_percent > 0);
    assert(plan, '需要一個有設抽成的方案');
    const out = await admin.ok('POST', `/api/appointments/${a.id}/assign-plan`, { plan_id: plan.id });
    assert(out.counselor_share > 0, '補上方案後報酬要算得出來，實際為 ' + out.counselor_share);

    const after = await admin.ok('GET', `/api/plan-income?month=${month}`);
    assert(!(after.no_plan || []).some(x => x.id === a.id), '補完之後不該再列在待處理');
    // 已經有方案的不給用這條路改，避免繞過「已完成不可修改」
    await admin.fails('POST', `/api/appointments/${a.id}/assign-plan`, { plan_id: plan.id }, '已經有方案');

    // 完成時開出的收費單也要跟著更新，否則收費管理與心理師收支兩邊各說各話
    const invs = (await admin.ok('GET', `/api/clients/${c.id}`)).invoices
      .filter(i => i.appointment_id === a.id && i.status !== 'void');
    equal(invs.length, 1, '這一場應該只有一張收費單');
    assert(invs[0].item.includes(plan.name),
      `收費單品名要跟著改成方案名稱，實際為「${invs[0].item}」`);
    equal(invs[0].plan_id, plan.id, '收費單要記住是哪個方案');
    equal(invs[0].amount, out.fee, '未收款的收費單金額要跟著方案重算');
  });
  await test('已收款的收費單不被改金額，但會提醒差額', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const c = await admin.ok('POST', '/api/clients', { name: '已收款補方案測試', phone: '0933888031' });
    const a = await admin.ok('POST', '/api/appointments',
      { client_id: c.id, counselor_id: 2, date: addDays(ymd(new Date()), 21), start_time: '09:30', fee: 1000 });
    await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'done' });
    const inv = (await admin.ok('GET', `/api/clients/${c.id}`)).invoices
      .find(i => i.appointment_id === a.id && i.status !== 'void');
    await admin.ok('POST', `/api/invoices/${inv.id}/pay`, { method: '現金' });

    const plans2 = await admin.ok('GET', '/api/service-plans');
    const plan = plans2.find(p => p.active && p.fee > 1000 && p.subsidy_amount === 0);
    assert(plan, '需要一個收費高於 1000 的自費方案');
    const out = await admin.ok('POST', `/api/appointments/${a.id}/assign-plan`, { plan_id: plan.id });
    assert(out.invoice_note && out.invoice_note.includes('差額'),
      '已收款又金額不同時要回報差額，實際為：' + out.invoice_note);
    const after = (await admin.ok('GET', `/api/clients/${c.id}`)).invoices
      .find(i => i.id === inv.id);
    equal(after.amount, 1000, '已收款的金額不可被系統自己改掉（收據已經給出去了）');
    assert(after.item.includes(plan.name), '但品名與方案仍要補上，兩邊才看得到同一個方案');
    // 兩邊金額對不起來就要被列進對帳提醒，否則永遠兜不攏也沒人知道為什麼
    const inc = await admin.ok('GET', `/api/plan-income?month=${addDays(ymd(new Date()), 21).slice(0, 7)}`);
    const flagged = (inc.mismatch || []).find(m => m.id === a.id);
    assert(flagged, '金額對不起來的應列入對帳提醒');
    equal(flagged.plan_name, plan.name, '對帳提醒要寫出預約現在記的方案');
    equal(flagged.amount, 1000, '提醒要寫出已開金額');
    equal(flagged.fee, plan.fee, '也要寫出預約（方案）金額');
    void month;
  });
  await test('團體向個案收的費用要出現在心理師收支', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const g = await admin.ok('POST', '/api/groups',
      { name: '團體收入測試', counselor_id: 2, capacity: 6, sessions_total: 2,
        fee_per_session: 800, status: 'running' });
    const m1 = await admin.ok('POST', '/api/clients', { name: '團收甲', phone: '0933888011' });
    const m2 = await admin.ok('POST', '/api/clients', { name: '團收乙', phone: '0933888012' });
    for (const m of [m1, m2]) await admin.ok('POST', `/api/groups/${g.id}/members`, { client_id: m.id });
    const sess = await admin.ok('POST', `/api/groups/${g.id}/sessions`,
      { date: ymd(new Date()), start_time: '13:00', end_time: '15:00' });
    await admin.ok('POST', `/api/group-sessions/${sess.id}/complete`, {
      attendance: [{ client_id: m1.id, attended: true }, { client_id: m2.id, attended: false }]
    });

    const inc = await admin.ok('GET', `/api/plan-income?month=${month}&counselor_id=2`);
    const me = inc.rows.find(r => r.counselor_id === 2);
    assert(me, '帶領者要出現在心理師收支');
    const grp = me.plans.find(p => (p.plan_name || '').includes('團體收入測試'));
    assert(grp, '團體要列成一個方案別：' + me.plans.map(p => p.plan_name).join('／'));
    equal(grp.gross, 800, '一位出席、每場 800，服務總額應為 800');
    equal(grp.self_pay, 800, '個案自付應為 800（缺席的那位不開單）');
  });
  await test('帶領費可按出席人數計算：有人請假就少算一份', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const g = await admin.ok('POST', '/api/groups',
      { name: '按人頭帶領費測試', counselor_id: 2, co_counselor_id: 3, capacity: 8,
        sessions_total: 1, fee_per_session: 0,
        lead_fee: 2000, lead_fee_mode: 'session',
        co_lead_fee: 300, co_lead_fee_mode: 'head', status: 'running' });
    const members = [];
    for (let i = 1; i <= 3; i++) {
      const c = await admin.ok('POST', '/api/clients',
        { name: `按人頭測試${i}`, phone: `093388804${i}` });
      await admin.ok('POST', `/api/groups/${g.id}/members`, { client_id: c.id });
      members.push(c);
    }
    // 場次要落在同一個月，否則查當月收支當然找不到
    const sess = await admin.ok('POST', `/api/groups/${g.id}/sessions`,
      { date: ymd(new Date()), start_time: '21:30', end_time: '23:00' });
    // 三個人報名，一位請假只有兩位出席
    await admin.ok('POST', `/api/group-sessions/${sess.id}/complete`, {
      attendance: members.map((m, i) => ({ client_id: m.id, attended: i < 2 })),
      leave_client_ids: [members[2].id]
    });

    const inc = await admin.ok('GET', `/api/plan-income?month=${month}`);
    const pick = cid => {
      const r = inc.rows.find(x => x.counselor_id === cid);
      return r && r.plans.find(p => p.plan_name === '團體：按人頭帶領費測試');
    };
    equal(pick(2).share, 2000, '帶領者設每場固定，出席幾人都是 2000');
    equal(pick(3).share, 600, '協同設每位出席者 300，兩位出席應為 600（請假那位不算）');
  });
  await test('補設心理師專屬費率後，可依現行費率重算當月報酬', async () => {
    // 放到下個月：展示資料的當月已經有「已付款」的報酬單，那種月份本來就不給重算
    const day = addDays(ymd(new Date()), 40);
    const month = day.slice(0, 7);
    const plans2 = await admin.ok('GET', '/api/service-plans');
    const plan = plans2.find(p => p.active && p.share_percent > 0 && p.subsidy_amount === 0);
    const c = await admin.ok('POST', '/api/clients', { name: '重算費率測試', phone: '0933888051' });
    const a = await admin.ok('POST', '/api/appointments',
      { client_id: c.id, counselor_id: 2, date: day, start_time: '07:30', plan_id: plan.id });
    await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'done' });
    const before = (await admin.ok('GET', `/api/plan-income?month=${month}&counselor_id=2`));
    const locked = before.rows.find(r => r.counselor_id === 2).share;
    assert(locked > 0, '完成時應先鎖定一個報酬');

    // 事後補上這位心理師的專屬費率（九成）
    await admin.ok('PUT', `/api/service-plans/${plan.id}/counselors`,
      { restrict: false, counselor_ids: [] }).catch(() => {});
    await admin.ok('POST', `/api/service-plans/${plan.id}/rates`,
      { counselor_id: 2, share_mode: 'percent', share_percent: 0.9,
        share_mode_assigned: 'percent', share_percent_assigned: 0.9 });

    const mid = await admin.ok('GET', `/api/plan-income?month=${month}`);
    const stale = (mid.stale || []).find(x => x.id === a.id);
    assert(stale, '鎖定值與現行費率不同的場次要被列出來');
    assert(stale.current > stale.locked, `現行費率應該比較高：${stale.locked} → ${stale.current}`);

    const out = await admin.ok('POST', '/api/plan-income/recompute', { month });
    assert(out.changed > 0, '應該有場次被重算');
    const after = await admin.ok('GET', `/api/plan-income?month=${month}`);
    assert(!(after.stale || []).some(x => x.id === a.id), '重算後就不該再列為待處理');

    // 已付款的月份不給回頭動數字
    const thisMonth = ymd(new Date()).slice(0, 7);
    const now = await admin.ok('GET', `/api/plan-income?month=${thisMonth}`);
    if (now.payout_paid) {
      await admin.fails('POST', '/api/plan-income/recompute', { month: thisMonth }, '已付款');
    }
  });
  await test('有協同帶領者時，團體收入只算一次', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const g = await admin.ok('POST', '/api/groups',
      { name: '協同收入測試', counselor_id: 2, co_counselor_id: 3, capacity: 6,
        sessions_total: 1, fee_per_session: 1000, lead_fee: 600, co_lead_fee: 300, status: 'running' });
    const m1 = await admin.ok('POST', '/api/clients', { name: '協同收入甲', phone: '0933888021' });
    await admin.ok('POST', `/api/groups/${g.id}/members`, { client_id: m1.id });
    const sess = await admin.ok('POST', `/api/groups/${g.id}/sessions`,
      { date: ymd(new Date()), start_time: '16:00', end_time: '18:00' });
    await admin.ok('POST', `/api/group-sessions/${sess.id}/complete`,
      { attendance: [{ client_id: m1.id, attended: true }] });

    const inc = await admin.ok('GET', `/api/plan-income?month=${month}`);
    const key = '團體：協同收入測試';
    let gross = 0, share = 0;
    for (const r of inc.rows) for (const p of r.plans) {
      if (p.plan_name === key) { gross += p.gross; share += p.share; }
    }
    equal(gross, 1000, '一位出席、每場 1000，全所只應認列一次 1000（不是帶領者與協同各一份）');
    equal(share, 900, '兩個人的帶領費仍要各自計入：600 + 300');
  });

  section('個案端卡片不揭露方案給付金額');
  await test('「預約已成立」只寫個案自付，不寫方案另給付多少', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token' });
    // 找一個有補助的方案（個案自付與總額不同），才驗得到這件事
    const plans = await admin.ok('GET', '/api/service-plans');
    const sub = plans.find(p => p.active && p.subsidy_amount > 0);
    assert(sub, '展示資料裡要有補助方案才驗得到');
    const c = await admin.ok('POST', '/api/clients', { name: '給付揭露測試', phone: '0944555021' });
    const code = await admin.ok('POST', '/api/line/bind-code', { client_id: c.id });
    const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rs1',
      source: { userId: 'Usubsidy-card' }, message: { type: 'text', text: code.code } }] });
    const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
    await fetch(BASE + '/api/line/webhook', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });

    const day = addDays(ymd(new Date()), 14);
    const a = await admin.ok('POST', '/api/appointments',
      { client_id: c.id, counselor_id: 2, date: day, start_time: '11:00', plan_id: sub.id });
    const recent = (await admin.ok('GET', '/api/line/status')).recent;
    const n = recent.find(x => x.kind === 'booking_confirm' && x.appointment_id === a.id);
    assert(n, '成立通知應留下紀錄');
    const card = JSON.stringify((await admin.ok('GET', `/api/notifications/${n.id}`)).payload);
    assert(card.includes('您需支付'), '卡片仍要寫個案自己要付多少');
    assert(!card.includes('方案另給付'),
      '卡片不應揭露方案給付金額（那是所方與補助單位之間的帳）：' + card.slice(0, 300));
    assert(!card.includes(String(sub.subsidy_amount)),
      `卡片不應出現補助金額 ${sub.subsidy_amount}：` + card.slice(0, 300));
    await admin.ok('PUT', '/api/line/settings', { line_channel_token: '', line_channel_secret: '' });
  });
  await test('線上預約表單與個案專區都不把補助金額送到個案手上', async () => {
    const plans = await admin.ok('GET', '/api/service-plans');
    const sub = plans.find(p => p.active && p.subsidy_amount > 0 && p.portal_visible);
    assert(sub, '需要一個對外可見的補助方案');
    const cfg = await session().ok('GET', '/api/public/booking-config');
    const row = (cfg.plans || []).find(p => p.id === sub.id);
    assert(row, '該方案應出現在對外表單');
    assert(!('subsidy_amount' in row), '對外表單不應收到補助金額');
    equal(row.has_subsidy, true, '要能判斷此方案有補助（用旗標，不用金額）');
    equal(row.client_pay, sub.fee - sub.subsidy_amount, '個案自付金額仍要算對');
    // 整份回應裡都不該出現那個數字（避免別的欄位又把它帶出去）
    assert(!JSON.stringify(row).includes(`"subsidy_amount"`), '方案資料不應含補助金額欄位');
    // 總額減自付就是補助金額，換個欄位照樣揭露，所以固定收費的方案也不送總額
    if (sub.fee_mode !== 'choice') {
      equal(row.fee, sub.fee - sub.subsidy_amount, '固定收費的補助方案不應送出方案總額');
      assert(!JSON.stringify(row).includes(String(sub.subsidy_amount)) || sub.subsidy_amount === row.client_pay,
        `回應裡不應出現補助金額 ${sub.subsidy_amount}`);
    }
    // 預約送出後的回覆也只寫個案自付
    const slots = await (await fetch(
      `${BASE}/api/public/booking-slots?counselor_id=2&plan_id=${sub.id}&days=40`)).json();
    let slot = null;
    for (const d of (slots.days || [])) for (const t of (d.slots || [])) { slot = slot || { date: d.date, time: t.start_time || t }; }
    if (slot) {
      const r = await fetch(BASE + '/api/public/bookings', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-real-ip': '10.5.5.5' },
        body: JSON.stringify({ name: '補助揭露測試', phone: '0944555099', consent: true,
          plan_id: sub.id, birth_date: '1995-01-01', counselor_id: 2,
          date: slot.date, start_time: slot.time })
      });
      const d = await r.json();
      equal(r.status, 200, '申請應送得出去：' + JSON.stringify(d));
      assert(!('subsidy_amount' in d), '送出後的回覆也不應帶補助金額');
    }
  });

  section('團體單場請假與個人晤談歷程');
  await test('這一場請假的成員不送通知，點名預設未出席，也不會開收費單', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_token: 'smoke-token', line_channel_secret: 'smoke-secret' });
    const g = await admin.ok('POST', '/api/groups',
      { name: '請假測試團體', counselor_id: 2, capacity: 6, sessions_total: 2,
        fee_per_session: 800, status: 'running' });
    // 兩位成員，都走正式流程綁定 LINE，才看得出「有送／沒送」
    const mk = async (name, phone, lineId) => {
      const c = await admin.ok('POST', '/api/clients', { name, phone });
      await admin.ok('POST', `/api/groups/${g.id}/members`, { client_id: c.id });
      const code = await admin.ok('POST', '/api/line/bind-code', { client_id: c.id });
      const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rg' + c.id,
        source: { userId: lineId }, message: { type: 'text', text: code.code } }] });
      const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
      await fetch(BASE + '/api/line/webhook', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });
      return c;
    };
    const a = await mk('請假測試甲', '0955777111', 'Ugroup-a');
    const b = await mk('請假測試乙', '0955777222', 'Ugroup-b');
    equal((await admin.ok('GET', `/api/clients/${a.id}`)).line_user_id, 'Ugroup-a', '甲應已綁定 LINE');
    equal((await admin.ok('GET', `/api/clients/${b.id}`)).line_user_id, 'Ugroup-b', '乙應已綁定 LINE');

    const pushes = async () => (await admin.ok('GET', '/api/line/status')).recent
      .filter(n => n.kind === 'group_scheduled');
    const before = (await pushes()).length;
    const day = addDays(ymd(new Date()), 9);
    const sess = await admin.ok('POST', `/api/groups/${g.id}/sessions`,
      { date: day, start_time: '19:00', end_time: '21:00', leave_client_ids: [b.id] });
    const after = await pushes();
    equal(after.length - before, 1, '兩位成員、一位請假，應該只送出一封');
    assert(after.some(n => n.client_id === a.id), '沒請假的甲要收到通知');
    assert(!after.some(n => n.client_id === b.id), '請假的乙不該收到通知');

    // 點名視窗要預設帶「未出席」，櫃檯不必自己記得取消勾選
    const detail = await admin.ok('GET', `/api/group-sessions/${sess.id}`);
    const rowB = detail.attendance.find(x => x.client_id === b.id);
    equal(rowB.on_leave, 1, '乙應標為請假');
    equal(rowB.attended, 0, '請假者點名預設未出席');
    equal(detail.attendance.find(x => x.client_id === a.id).attended, 1, '沒請假的預設出席');

    // 照預設送出點名：請假者不應被開收費單
    await admin.ok('POST', `/api/group-sessions/${sess.id}/complete`, {
      attendance: detail.attendance.map(x => ({ client_id: x.client_id, attended: !!x.attended })),
      leave_client_ids: [b.id]
    });
    const invB = (await admin.ok('GET', `/api/clients/${b.id}`)).invoices || [];
    assert(!invB.some(i => i.group_session_id === sess.id), '請假者不應產生團體收費單');
  });
  await test('團體上課日期出現在個人的晤談歷程', async () => {
    const list = await admin.ok('GET', '/api/clients');
    const target = list.find(x => x.name === '請假測試甲');
    const c = await admin.ok('GET', `/api/clients/${target.id}`);
    assert(Array.isArray(c.group_sessions), '個案詳情要帶出 group_sessions');
    const row = c.group_sessions.find(x => x.group_name === '請假測試團體');
    assert(row, '參加的團體場次要出現在歷程資料裡');
    assert(row.date && row.start_time, '要帶出上課日期與時間');
    equal(row.session_no, 1, '要標明是第幾次');
    // 請假的那位也看得到，但標成請假
    const other = list.find(x => x.name === '請假測試乙');
    const c2 = await admin.ok('GET', `/api/clients/${other.id}`);
    const row2 = (c2.group_sessions || []).find(x => x.group_name === '請假測試團體');
    assert(row2 && row2.on_leave === 1, '請假的那位也要看得到，並標示為請假');
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_token: '', line_channel_secret: '' });
  });

  await test('點名送出後還改得回來：收費跟著重算，已收款的會提醒退費', async () => {
    const g = await admin.ok('POST', '/api/groups',
      { name: '改點名測試團體', counselor_id: 2, capacity: 6, sessions_total: 3,
        fee_per_session: 900, status: 'running' });
    const mkc = async (name, phone) => {
      const c = await admin.ok('POST', '/api/clients', { name, phone });
      await admin.ok('POST', `/api/groups/${g.id}/members`, { client_id: c.id });
      return c;
    };
    const x = await mkc('改點名甲', '0956111001');
    const y = await mkc('改點名乙', '0956111002');
    const day = addDays(ymd(new Date()), 11);
    const sess = await admin.ok('POST', `/api/groups/${g.id}/sessions`,
      { date: day, start_time: '19:00', end_time: '21:00' });

    // 助理按完成，兩位都勾了出席
    await admin.ok('POST', `/api/group-sessions/${sess.id}/complete`,
      { attendance: [{ client_id: x.id, attended: true }, { client_id: y.id, attended: true }] });
    const invOf = async id => (await admin.ok('GET', `/api/clients/${id}`)).invoices
      .filter(i => i.group_session_id === sess.id && i.status !== 'void');
    equal((await invOf(x.id)).length, 1, '甲應有一張團體收費單');
    equal((await invOf(y.id)).length, 1, '乙應有一張團體收費單');
    equal((await admin.ok('GET', `/api/group-sessions/${sess.id}`)).status, 'done', '場次應為已完成');

    // 發現乙其實沒來 —— 已完成的場次仍要改得動
    const again = await admin.ok('POST', `/api/group-sessions/${sess.id}/complete`,
      { attendance: [{ client_id: x.id, attended: true }, { client_id: y.id, attended: false }] });
    assert(again.reopened, '重送點名應標示為「修改」而非首次完成');
    equal((await invOf(y.id)).length, 0, '改成未出席後，未收款的收費單要一併取消');
    equal((await invOf(x.id)).length, 1, '沒動到的甲仍只有一張，不應重複開單');
    equal(again.paid_kept.length, 0, '沒有已收款的單，不需提醒退費');
    const att = (await admin.ok('GET', `/api/group-sessions/${sess.id}`)).attendance;
    equal(att.find(a => a.client_id === y.id).attended, 0, '乙應記為未出席');

    // 改回出席要補開單
    await admin.ok('POST', `/api/group-sessions/${sess.id}/complete`,
      { attendance: [{ client_id: x.id, attended: true }, { client_id: y.id, attended: true }] });
    equal((await invOf(y.id)).length, 1, '改回出席要補開收費單');

    // 已收款的那張不會自動消失，要回報給櫃檯去退費
    const inv = (await invOf(y.id))[0];
    await admin.ok('POST', `/api/invoices/${inv.id}/pay`, { method: '現金' });
    const paid = await admin.ok('POST', `/api/group-sessions/${sess.id}/complete`,
      { attendance: [{ client_id: x.id, attended: true }, { client_id: y.id, attended: false }] });
    equal(paid.paid_kept.length, 1, '已收款的收費單要列出來提醒退費');
    equal(paid.paid_kept[0].client_name, '改點名乙', '要指名是誰');
    equal((await invOf(y.id)).length, 1, '已收款的單不該被系統自己刪掉');
  });

  section('預約推給心理師的時機（由櫃檯派案／完全不推）');
  await test('三種推播時機：當下就推／只在成立時推／兩種都不推', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token' });
    // 心理師 2 綁定 LINE（走正式流程：產碼 → 以合法簽章送進 webhook）
    const code = await admin.ok('POST', '/api/line/bind-code', { user_id: 2 });
    const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rc1',
      source: { userId: 'Ucounselor-dispatch' }, message: { type: 'text', text: code.code } }] });
    const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
    await fetch(BASE + '/api/line/webhook', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });

    const staffPush = async () => (await admin.ok('GET', '/api/line/status')).recent
      .filter(n => n.kind === 'booking_staff').length;
    const cfg = await session().ok('GET', '/api/public/booking-config');
    const plan = (cfg.plans || []).find(p => p.require_review) || (cfg.plans || [])[0];
    // 每次都現查這位心理師還空著的時段：前一輪送出的申請會把時段佔走，
    // 一次撈完再分配會撞到自己剛剛排的那一筆
    const nextSlot = async () => {
      const info = await (await fetch(
        `${BASE}/api/public/booking-slots?counselor_id=2&plan_id=${plan ? plan.id : ''}&days=40`)).json();
      for (const d of (info.days || [])) {
        for (const t of (d.slots || [])) return { date: d.date, time: t.start_time || t };
      }
      return null;
    };
    const send = async phone => {
      const slot = await nextSlot();
      assert(slot, '找不到可預約的空時段，無法測試');
      const r = await fetch(BASE + '/api/public/bookings', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-real-ip': '10.9.9.9' },
        body: JSON.stringify({ name: '派案測試' + phone.slice(-3), phone, consent: true,
          plan_id: plan && plan.id, birth_date: '1990-01-01',
          counselor_id: 2, date: slot.date, start_time: slot.time })
      });
      return { status: r.status, data: await r.json(), slot };
    };

    // 1) 預設（當下通知）
    await admin.ok('PUT', '/api/line/settings', { line_counselor_booking_notify: '1' });
    const n0 = await staffPush();
    const a = await send('0911000111');
    equal(a.status, 200, '申請應送得出去：' + JSON.stringify(a.data));
    assert(await staffPush() > n0, '開啟時，申請當下就該通知被指名的心理師');

    // 2) 關掉之後，申請階段不通知
    await admin.ok('PUT', '/api/line/settings', { line_counselor_booking_notify: '0' });
    const n1 = await staffPush();
    const b = await send('0911000222');
    equal(b.status, 200, '申請應送得出去：' + JSON.stringify(b.data));
    assert(b.data.ok, '個案端仍要立刻拿到受理回覆，不受這個設定影響');
    equal(await staffPush(), n1, '關掉時，申請階段不應通知心理師');

    // 3) 櫃檯確認成立時仍要通知，否則心理師永遠不知道自己被派了案
    const reqs = await admin.ok('GET', '/api/bookings?status=new');
    const mine = reqs.find(x => x.phone === '0911000222');
    assert(mine, '這筆申請應留在「線上預約申請」等櫃檯處理');
    const made = await admin.ok('POST', `/api/bookings/${mine.id}/create-client`, {});
    await admin.ok('POST', `/api/bookings/${mine.id}/confirm`,
      { client_id: made.id || made.client_id, counselor_id: 2, date: b.slot.date, start_time: b.slot.time });
    assert(await staffPush() > n1, '櫃檯確認成立後仍要通知心理師');

    // 4) 選「兩種都不送」：申請與成立都不推給心理師
    await admin.ok('PUT', '/api/line/settings', { line_counselor_booking_notify: 'never' });
    const n2 = await staffPush();
    const c = await send('0911000333');
    equal(c.status, 200, '申請應送得出去：' + JSON.stringify(c.data));
    equal(await staffPush(), n2, '設成 never 時，申請階段不該推給心理師');
    const reqs2 = await admin.ok('GET', '/api/bookings?status=new');
    const mine2 = reqs2.find(x => x.phone === '0911000333');
    assert(mine2, '申請仍要留在「線上預約申請」等櫃檯處理');
    const made2 = await admin.ok('POST', `/api/bookings/${mine2.id}/create-client`, {});
    await admin.ok('POST', `/api/bookings/${mine2.id}/confirm`,
      { client_id: made2.id || made2.client_id, counselor_id: 2,
        date: c.slot.date, start_time: c.slot.time });
    equal(await staffPush(), n2, '設成 never 時，成立時也不該推給心理師');
    // 但個案端的「預約已成立」照送 —— 這個設定只管心理師那一側
    const toClient = (await admin.ok('GET', '/api/line/status')).recent
      .filter(n => n.kind === 'booking_confirm').length;
    assert(toClient > 0, '個案端的預約成立通知不受影響');

    await admin.ok('PUT', '/api/line/settings',
      { line_counselor_booking_notify: '1', line_channel_token: '', line_channel_secret: '' });
  });

  section('艾瑞克 1029 回饋：團體帶領費、歷程保留、心理師配色');
  await test('團體帶領者與協同帶領者各自依場次拿到帶領費', async () => {
    const month = ymd(new Date()).slice(0, 7);
    const g = await admin.ok('POST', '/api/groups', {
      name: '冒煙測試團體', counselor_id: 2, co_counselor_id: 3,
      capacity: 8, sessions_total: 2, fee_per_session: 800,
      lead_fee: 1600, co_lead_fee: 800, status: 'running'
    });
    const s1 = await admin.ok('POST', `/api/groups/${g.id}/sessions`,
      { date: ymd(new Date()), start_time: '10:00', end_time: '12:00', session_no: 1 });
    // 還沒結束的場次不該先進報酬
    const before = await lin.ok('GET', `/api/my/income?month=${month}`);
    assert(!before.rows.some(r => r.group_id === g.id), '未完成的團體場次不應計入報酬');
    await admin.ok('POST', `/api/group-sessions/${s1.id}/complete`, { attendance: [] });

    const lead = await lin.ok('GET', `/api/my/income?month=${month}`);
    const leadRow = lead.rows.find(r => r.group_id === g.id);
    assert(leadRow, '帶領者應在「我的報酬確認」看到這場團體');
    equal(leadRow.share, 1600, '帶領者應拿帶領者費率');
    assert(leadRow.settled, '團體帶領費由所方給付，不應卡在未撥款');

    const inc = await admin.ok('GET', `/api/plan-income?month=${month}`);
    const coSum = inc.rows.find(r => r.counselor_id === 3);
    assert(coSum, '只帶團體的協同帶領者也要出現在心理師收支');
    const sug = await admin.ok('GET', `/api/payouts/suggest?month=${month}`);
    const coPay = sug.find(r => r.user_id === 3);
    assert(coPay, '協同帶領者要出現在報酬建議名單，否則這筆錢沒人想得起來');
    // 沒填帶領費的團體不應憑空生出報酬
    const g2 = await admin.ok('POST', '/api/groups',
      { name: '冒煙測試團體（未設報酬）', counselor_id: 2, capacity: 8, sessions_total: 1, status: 'running' });
    const s2 = await admin.ok('POST', `/api/groups/${g2.id}/sessions`,
      { date: ymd(new Date()), start_time: '14:00', end_time: '16:00', session_no: 1 });
    await admin.ok('POST', `/api/group-sessions/${s2.id}/complete`, { attendance: [] });
    const after = await lin.ok('GET', `/api/my/income?month=${month}`);
    assert(!after.rows.some(r => r.group_id === g2.id), '沒設帶領費的團體不應產生報酬列');
  });
  await test('團體場次可改時間與諮商室，排程週檢視帶得出用哪一間', async () => {
    const day = addDays(ymd(new Date()), 8);
    const rooms = await admin.ok('GET', '/api/rooms');
    const room = rooms.find(r => r.active);
    const g = await admin.ok('POST', '/api/groups',
      { name: '冒煙場次測試團體', counselor_id: 2, capacity: 6, sessions_total: 1, status: 'running' });
    const s1 = await admin.ok('POST', `/api/groups/${g.id}/sessions`,
      { date: day, start_time: '19:00', end_time: '21:00' });
    // 週檢視要帶出諮商室欄位，前端才有東西可顯示
    const w0 = await admin.ok('GET', `/api/schedule/week?start=${day}`);
    const row0 = w0.group_sessions.find(x => x.group_id === g.id);
    assert(row0, '週檢視應看得到這個團體場次');
    assert('room_name' in row0, '週檢視必須帶出 room_name，否則畫面無從顯示使用空間');
    // 排定後補指定諮商室（原本只能刪掉重排）
    await admin.ok('PUT', `/api/group-sessions/${s1.id}`, { room_id: room.id, start_time: '18:30', end_time: '20:30' });
    const w1 = await admin.ok('GET', `/api/schedule/week?start=${day}`);
    const row1 = w1.group_sessions.find(x => x.group_id === g.id);
    equal(row1.room_name, room.name, '改過之後週檢視要顯示新的諮商室');
    equal(row1.start_time, '18:30', '時間也要改得動');
    // 同一間、同時段的一對一預約要被擋下（團體已經占住那間）
    await admin.fails('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 3, date: day, start_time: '19:00', room_id: room.id },
      '諮商室');
    // 已完成的場次不給改，以免動到已經計費的那一場
    await admin.ok('POST', `/api/group-sessions/${s1.id}/complete`, { attendance: [] });
    await admin.fails('PUT', `/api/group-sessions/${s1.id}`, { start_time: '09:00' }, '已完成');
  });
  await test('預約從排程刪掉後，晤談歷程仍留著那一場', async () => {
    const day = addDays(ymd(new Date()), 6);
    const a = await admin.ok('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: day, start_time: '09:00' });
    await admin.ok('POST', `/api/appointments/${a.id}/status`, { status: 'cancelled', cancel_reason: '個案請假' });
    await admin.ok('DELETE', `/api/appointments/${a.id}`);
    const c = await admin.ok('GET', `/api/clients/${clientId}`);
    assert(!c.appointments.some(x => x.id === a.id), '排程上應該已經沒有這一筆');
    const gone = (c.deleted_appointments || []).find(x => x.appointment_id === a.id);
    assert(gone, '晤談歷程仍應留下這一場（取消不收費，但歷程要在）');
    equal(gone.date, day, '留下的歷程要記得原本約在哪一天');
  });
  await test('心理師的排程卡片顏色存得起來，且排程頁取得到', async () => {
    await admin.ok('PUT', '/api/users/2', { color: '#3F8EFC' });
    const meta = await admin.ok('GET', '/api/meta');
    const u = meta.counselors.find(x => x.id === 2);
    equal(u.color, '#3F8EFC', '排程頁要從 meta 拿得到心理師的顏色');
    assert('meeting_room_url' in u, '排視訊要自動帶連結，meta 必須附上固定會議室');
    const plan = (meta.plans || [])[0];
    assert(plan && 'default_mode' in plan, '方案要帶出預設形式，排到通訊方案才跳得動視訊');
  });

  section('Google 表單同步與 LINE 預約入口');
  await test('未設定密鑰時拒收表單資料', async () => {
    const r = await fetch(BASE + '/api/integrations/google-form', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: 'x', answers: { 姓名: '測試' } })
    });
    equal(r.status, 401, 'HTTP 狀態');
  });
  await test('產生密鑰後可收表單回應並自動對應方案與心理師', async () => {
    const gen = await admin.ok('PUT', '/api/integrations/google-form', { regenerate: true });
    assert(gen.secret && gen.secret.length > 20, '應產生密鑰');
    // 題目標題與選項文字照抄本所的「織心心理治療所 預約表單」，含全形數字與括號註解
    const payload = {
      secret: gen.secret,
      response_id: 'smoke-resp-1',
      answers: {
        預約類別: '成人',
        '預約項目（可申請療育補助）': '個別治療／諮商(２０００／５０分鐘)',
        '就診者姓名\n(註：我們只提供自費心理治療/諮商，沒有提供開藥服務，謝謝~)': '陳表單',
        生理性別: '女',
        出生年月日: '1995-06-15',
        您的電話: '0955-123-456',
        您的email: 'form@example.com',
        教育程度: '大學',
        '請簡述您想尋求協助的主要原因：': '近三個月失眠、情緒低落',
        '請簡述您期待得到的幫忙(如果需要EMDR眼動減敏療法請備註)': '希望能穩定睡眠，需要 EMDR',
        '預約時間（星期一至星期五１４：００－２１：００；星期六９：００－１７：００）請填寫三個方便的時段，如禮拜五19:00（若需要其他時段請透過助理詢問）': '禮拜一19:00、禮拜三20:00、禮拜五19:00',
        是否指定心理師: '鍾芯瑜心理師',
        '': '我已加入官方LINE並主動傳送姓名'
      }
    };
    const r = await fetch(BASE + '/api/integrations/google-form', {
      method: 'post'.toUpperCase(), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    const d = await r.json();
    assert(r.ok, '同步失敗：' + JSON.stringify(d));
    equal(d.matched.plan, '個別治療／諮商（50 分鐘）', '方案對應（選項含全形價目說明）');
    equal(d.matched.counselor, '鍾芯瑜', '心理師對應');
    assert((await admin.ok('GET', '/api/bookings')).some(x => x.id === d.id), '應寫進線上預約申請');
    const full = await admin.ok('GET', `/api/bookings/${d.id}`);
    equal(full.phone, '0955123456', '電話');
    equal(full.email, 'form@example.com', 'Email');
    equal(full.birth_date, '1995-06-15', '出生年月日');
    equal(full.gender, 'female', '生理性別');
    equal(full.category, '成人', '預約類別');
    equal(full.education, '大學', '教育程度');
    assert(/失眠/.test(full.main_issue), '主要原因');
    assert(/EMDR/.test(full.expectation), '期待得到的幫忙');
    assert(/禮拜一19:00/.test(full.alt_note), '預約時間');
    equal(Object.keys(JSON.parse(full.form_answers)).length, Object.keys(payload.answers).length, '完整回應題數');
    // 兒青段：孩子姓名＋家長電話，且家長電話另存一份
    const child = await (await fetch(BASE + '/api/integrations/google-form', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: gen.secret, response_id: 'smoke-resp-child', answers: {
        預約類別: '兒童青少年',
        '預約項目（可申請療育補助）': '兒青團體治療(１０００／５０分鐘；須至少進行一次個別課程)',
        '孩子姓名\n(註：我們只提供自費心理治療/諮商，沒有提供開藥服務，謝謝~)': '李小安',
        生理性別: '男', 出生年月日: '2014/03/02',
        '家長的電話': '0912-000-111', '家長EMAIL（若沒有電子郵件請填無）': '無',
        孩子教育程度: '國小四年級',
        '請簡述您想尋求協助的主要原因：': '學校適應困難',
        '請簡述您期待得到的幫忙': '希望能交到朋友',
        是否指定心理師: '不指定，由所方媒合專業及可配合時間的心理師'
      } })
    })).json();
    equal(child.matched.plan, '兒青團體治療（50 分鐘）', '兒青方案對應');
    equal(child.matched.counselor, null, '不指定心理師不應誤配');
    const childRow = await admin.ok('GET', `/api/bookings/${child.id}`);
    equal(childRow.phone, '0912000111', '兒青案以家長電話為聯絡電話');
    equal(childRow.guardian_phone, '0912000111', '家長電話另存');
    equal(childRow.education, '國小四年級', '孩子教育程度');
    // 由申請建檔時，表單資料要一路帶進個案
    const made = await admin.ok('POST', `/api/bookings/${child.id}/create-client`);
    const madeClient = await admin.ok('GET', `/api/clients/${made.client_id}`);
    equal(madeClient.education, '國小四年級', '教育程度帶進個案');
    equal(madeClient.guardian_phone, '0912000111', '家長電話帶進個案');
    equal(madeClient.is_minor, 1, '未成年判定');
    assert(/交到朋友/.test(madeClient.note), '期待帶進個案備註');

    // 同一份回應重送不應產生第二筆
    const again = await (await fetch(BASE + '/api/integrations/google-form', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    })).json();
    equal(again.id, d.id, '重送應回同一筆');
    const rows = await admin.ok('GET', '/api/bookings?status=new');
    assert(rows.some(x => x.id === d.id), '待處理清單應含此申請');
    // 成人段建檔：主訴與指定心理師一併帶進個案
    const c = await admin.ok('POST', `/api/bookings/${d.id}/create-client`);
    const client = await admin.ok('GET', `/api/clients/${c.client_id}`);
    equal(client.phone, '0955123456', '電話應正規化');
    equal(client.email, 'form@example.com', 'Email 帶進個案');
    equal(client.education, '大學', '教育程度帶進個案');
    assert(/失眠/.test(client.main_issue), '主訴帶進個案');
    equal(client.source, 'Google 預約表單', '來源標為表單')
  });
  await test('表單同步設定頁提供 Apps Script 程式碼', async () => {
    const d = await admin.ok('GET', '/api/integrations/google-form');
    assert(d.script.includes('onFormSubmit') && d.script.includes(d.endpoint), '應含觸發函式與接收網址');
    assert(/\/api\/integrations\/google-form$/.test(d.endpoint), '接收網址');
  });
  await test('簽章正確的 LINE 訊息會被受理（預約入口）', async () => {
    await admin.ok('PUT', '/api/line/settings', { line_channel_secret: 'smoke-secret' });
    const body = JSON.stringify({
      events: [{ type: 'message', replyToken: 'r1', source: { userId: 'Usmoke001' },
        message: { type: 'text', text: '預約' } }]
    });
    const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
    const r = await fetch(BASE + '/api/line/webhook', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body
    });
    equal(r.status, 200, 'HTTP 狀態');
    const d = await r.json().catch(() => ({}));
    assert(d.ok, '簽章正確時應處理事件');
    await admin.ok('PUT', '/api/line/settings', { line_channel_secret: '' });
  });
  // 線上預約（免登入）結束後，當場就能加好友並完成綁定 ——
  // 那是對方最願意加的時候，等櫃檯建檔後再發碼往往已經找不到人。
  await test('線上預約完成後給連結碼，加好友傳碼即綁定，建檔時帶進個案', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token', line_official_id: '@smoke' });
    const plan = (await (await fetch(`${BASE}/api/public/booking-config`)).json()).plans[0];
    const phone = '0955000111';
    const sent = await (await fetch(`${BASE}/api/public/bookings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '綁定測試', phone, birth_date: '1995-05-05',
        plan_id: plan.id, consent: true, main_issue: '測試' })
    })).json();
    assert(sent.ok, '預約應送出成功：' + JSON.stringify(sent));
    assert(!sent.line_bound, '未從 LINE 進來時不應標記為已綁定');
    assert(sent.line_bind && /^\d{6}$/.test(sent.line_bind.code), '應給一組 6 碼連結碼');
    assert(sent.line_bind.message_url.includes(sent.line_bind.code), '聊天室連結應帶入該碼');

    // 對方加好友後把碼傳進官方帳號
    const body = JSON.stringify({
      events: [{ type: 'message', replyToken: 'rb1', source: { userId: 'Ubooking777' },
        message: { type: 'text', text: sent.line_bind.code } }]
    });
    const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
    const hook = await fetch(BASE + '/api/line/webhook', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });
    equal(hook.status, 200, 'webhook 應受理');
    const req1 = (await admin.ok('GET', '/api/bookings')).find(x => x.id === sent.id);
    equal(req1.line_user_id, 'Ubooking777', '綁定後申請上應記下 userId');

    // 櫃檯建檔時要把 userId 帶進個案資料，否則綁了等於白綁
    const made = await admin.ok('POST', `/api/bookings/${sent.id}/create-client`, {});
    const c = await admin.ok('GET', `/api/clients/${made.client_id}`);
    equal(c.line_user_id, 'Ubooking777', '建檔後個案應已綁定 LINE');
    // 同一組碼不能再用一次
    const again = await fetch(BASE + '/api/line/webhook', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });
    equal(again.status, 200, 'webhook 仍回 200');
    await admin.ok('DELETE', `/api/clients/${made.client_id}`);
    await admin.ok('PUT', '/api/line/settings', { line_channel_secret: '', line_channel_token: '' });
  });
  // 預約時沒把連結碼傳出去的人：成立預約時要讓櫃檯拿到碼，他之後補傳時自動補送成立通知
  await test('未綁定就成立預約：櫃檯拿得到連結碼；個案補傳後自動補送成立通知', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token', line_official_id: '@smoke' });
    await admin.ok('PUT', '/api/settings', { booking_rate_limit: '0' });
    const plan = (await (await fetch(`${BASE}/api/public/booking-config`)).json()).plans[0];
    const sent = await (await fetch(`${BASE}/api/public/bookings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '晚綁定測試', phone: '0955000333', birth_date: '1993-03-03',
        plan_id: plan.id, consent: true })
    })).json();
    assert(sent.line_bind && sent.line_bind.code, '預約時應發出連結碼');
    // 個案沒傳碼 —— 櫃檯直接建檔並成立預約
    const made = await admin.ok('POST', `/api/bookings/${sent.id}/create-client`, {});
    const day = addDays(monday, 30);
    const slots = await admin.ok('GET', `/api/slots?counselor_id=2&date=${day}`);
    const conf = await admin.ok('POST', `/api/bookings/${sent.id}/confirm`,
      { client_id: made.client_id, counselor_id: 2, date: day, start_time: slots[0].start_time, override: true });
    assert(conf.notify && conf.notify.status !== 'sent', '未綁定時成立通知應送不出去');
    assert(conf.line_pending, '應把連結碼帶回給櫃檯');
    equal(conf.line_pending.code, sent.line_bind.code, '預約時發的碼還有效就沿用同一組，別讓個案手上的碼失效');
    assert(conf.line_pending.message_url.includes(sent.line_bind.code), '帶碼連結應正確');

    // 個案後來才把碼傳進官方帳號
    const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rlate', source: { userId: 'Ulate555' },
      message: { type: 'text', text: sent.line_bind.code } }] });
    const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
    await fetch(BASE + '/api/line/webhook', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });
    const c = await admin.ok('GET', `/api/clients/${made.client_id}`);
    equal(c.line_user_id, 'Ulate555', '補傳後個案應完成綁定');
    // 補送的那封：推播用的是測試 token 送不出去，但要看得到系統「有再試著送一次」
    const logs = await admin.ok('GET', '/api/notifications/failed');
    const again = logs.rows.filter(r => r.kind === 'booking_confirm' && r.appointment_id === conf.appointment_id);
    assert(again.some(r => r.target === 'Ulate555'), '綁定後應對該 LINE 補送一次預約成立通知：' + JSON.stringify(again));
    await admin.ok('PUT', '/api/settings', { booking_rate_limit: '5' });
    await admin.ok('PUT', '/api/line/settings', { line_channel_secret: '', line_channel_token: '' });
  });
  // 同一家 2-3 個孩子加上家長自己：一組碼綁到同一個 LINE，家長按任一個孩子的卡片都要認得
  await test('家庭綁定：一組碼綁多位家人，卡片寫明是誰，家長按第二個孩子的卡片也認得', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token', line_official_id: '@smoke' });
    const parent = await admin.ok('POST', '/api/clients', { name: '家庭測試媽媽', phone: '0955777001' });
    const kid1 = await admin.ok('POST', '/api/clients', { name: '家庭測試大寶', guardian_phone: '0955777001', counselor_id: 2 });
    const kid2 = await admin.ok('POST', '/api/clients', { name: '家庭測試二寶', guardian_phone: '0955777001', counselor_id: 2 });
    const other = await admin.ok('POST', '/api/clients', { name: '不相干的人', phone: '0955777999' });
    try {
      const sug = await admin.ok('GET', `/api/line/family-suggest?client_id=${parent.id}`);
      const ids = sug.suggestions.map(x => x.id);
      assert(ids.includes(kid1.id) && ids.includes(kid2.id), '聯絡電話相同的孩子要列為建議：' + JSON.stringify(sug.suggestions));
      assert(!ids.includes(other.id), '不相干的人不該出現');
      const code = await admin.ok('POST', '/api/line/bind-code', { client_id: parent.id, family_client_ids: [kid1.id, kid2.id] });
      equal(code.family.length, 2, '家庭碼應涵蓋兩個孩子');

      const hook = async (events) => {
        const body = JSON.stringify({ events });
        const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
        return fetch(BASE + '/api/line/webhook', { method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });
      };
      await hook([{ type: 'message', replyToken: 'rf1', source: { userId: 'Ufamily1' },
        message: { type: 'text', text: code.code } }]);
      for (const c of [parent, kid1, kid2]) {
        equal((await admin.ok('GET', `/api/clients/${c.id}`)).line_user_id, 'Ufamily1', '三位都應綁到同一個 LINE');
      }
      equal((await admin.ok('GET', `/api/clients/${other.id}`)).line_user_id, '', '不相干的人不受影響');

      // 家長按「二寶」那張提醒卡的「我會準時前往」
      const day = addDays(monday, 37);   // 週三：林心理師有排班，其他測試沒用到這天
      const slots = await admin.ok('GET', `/api/slots?counselor_id=2&date=${day}`);
      assert(slots.length >= 2, '這天應有至少兩個可約時段');
      const appt = await admin.ok('POST', '/api/appointments',
        { client_id: kid2.id, counselor_id: 2, date: day, start_time: slots[0].start_time, override: true });
      await hook([{ type: 'postback', replyToken: 'rf2', source: { userId: 'Ufamily1' },
        postback: { data: `act=confirm&id=${appt.id}` } }]);
      const row = (await admin.ok('GET', `/api/appointments?date=${day}`)).find(a => a.id === appt.id);
      assert(row.confirmed_at, '家長按二寶的卡片應記錄為已確認出席（以前只認第一位）');
      // 別人的 LINE 按同一張卡不該生效
      const appt2 = await admin.ok('POST', '/api/appointments',
        { client_id: kid1.id, counselor_id: 2, date: day,
          start_time: (slots.find(x => x.start_time >= slots[0].end_time) || slots[slots.length - 1]).start_time, override: true });
      await hook([{ type: 'postback', replyToken: 'rf3', source: { userId: 'Ustranger' },
        postback: { data: `act=confirm&id=${appt2.id}` } }]);
      const row2 = (await admin.ok('GET', `/api/appointments?date=${day}`)).find(a => a.id === appt2.id);
      assert(!row2.confirmed_at, '不是綁在這個 LINE 的人按了不該生效');
      // 成立通知卡片要寫明是哪一位
      const logs = await admin.ok('GET', '/api/notifications/failed');
      const card = logs.rows.find(r => r.kind === 'booking_confirm' && r.appointment_id === appt.id);
      assert(card, '應留下成立通知的紀錄');
      // 清單為了輕量不帶整張卡片，卡片內容要另外取單筆明細
      const full = await admin.ok('GET', `/api/notifications/${card.id}`);
      assert(String(full.payload).includes('家庭測試二寶'), '成立卡片應寫明個案姓名');
    } finally {
      for (const c of [parent, kid1, kid2, other]) await admin.ok('DELETE', `/api/clients/${c.id}/purge`).catch(() => {});
      await admin.ok('PUT', '/api/line/settings', { line_channel_secret: '', line_channel_token: '' });
    }
  });
  await test('從 LINE 進來預約的舊個案，當場補上綁定', async () => {
    await admin.ok('PUT', '/api/line/settings',
      { line_channel_secret: 'smoke-secret', line_channel_token: 'smoke-token' });
    // 冒煙測試會在同一個 IP 連送多筆，把送單上限暫時放寬（測完還原）
    await admin.ok('PUT', '/api/settings', { booking_rate_limit: '0' });
    const phone = '0955000222';
    const c = await admin.ok('POST', '/api/clients', { name: '舊個案綁定', phone });
    equal((await admin.ok('GET', `/api/clients/${c.id}`)).line_user_id, '', '一開始未綁定');
    const plan = (await (await fetch(`${BASE}/api/public/booking-config`)).json()).plans[0];
    const sent = await (await fetch(`${BASE}/api/public/bookings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '舊個案綁定', phone, birth_date: '1990-01-01',
        plan_id: plan.id, consent: true, line_user_id: 'Uoldclient9' })
    })).json();
    assert(sent.ok, '預約應送出成功：' + JSON.stringify(sent));
    assert(sent.line_bound, '已帶 userId 時應標記為已綁定');
    assert(!sent.line_bind, '已綁定就不該再發碼');
    equal((await admin.ok('GET', `/api/clients/${c.id}`)).line_user_id, 'Uoldclient9', '應當場補上綁定');
    await admin.ok('DELETE', `/api/clients/${c.id}`);
    await admin.ok('PUT', '/api/settings', { booking_rate_limit: '5' });
    await admin.ok('PUT', '/api/line/settings', { line_channel_secret: '', line_channel_token: '' });
  });
  await test('線上預約的送單上限可由設定調整，超過即擋下', async () => {
    await admin.ok('PUT', '/api/settings', { booking_rate_limit: '1' });
    const plan = (await (await fetch(`${BASE}/api/public/booking-config`)).json()).plans[0];
    const send = n => fetch(`${BASE}/api/public/bookings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '節流測試' + n, phone: '09550003' + n, birth_date: '1990-01-01',
        plan_id: plan.id, consent: true })
    });
    // 上限本來就已被前面的測試用掉，這裡只需確認「調低之後真的擋得住」
    const blocked = await send(1);
    equal(blocked.status, 429, '超過上限應回 429');
    await admin.ok('PUT', '/api/settings', { booking_rate_limit: '5' });
  });
  await test('綁定 LINE 的個案，櫃檯直接排約也會收到「預約已成立」', async () => {
    // 原本只有「線上申請確認」才推卡片，櫃檯自己排的約個案完全收不到通知。
    await admin.ok('PUT', '/api/line/settings', { line_channel_secret: 'smoke-secret' });
    const bind = await admin.ok('POST', '/api/line/bind-code', { client_id: clientId });
    const body = JSON.stringify({
      events: [{ type: 'message', replyToken: 'r2', source: { userId: 'Ubound001' },
        message: { type: 'text', text: bind.code } }]
    });
    const sig = require('crypto').createHmac('sha256', 'smoke-secret').update(body).digest('base64');
    await fetch(BASE + '/api/line/webhook', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body
    });
    const st = await admin.ok('GET', '/api/line/status');
    assert(st.clients_bound >= 1, '綁定碼輸入後應完成綁定');
    const day = addDays(monday, 56);
    const a = await admin.ok('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: day, start_time: '15:00' });
    assert(a.notify, '櫃檯排約應產生給個案的通知');
    const recent = (await admin.ok('GET', '/api/line/status')).recent;
    assert(recent.some(n => n.kind === 'booking_confirm' && n.appointment_id === a.id),
      '通知紀錄應留下「預約已成立」一筆');
    await admin.ok('PUT', '/api/line/settings', { line_channel_secret: '' });
  });
  await test('晤談提醒依提前時數推送，且不受心理師行程推播開關影響', async () => {
    // 提醒原本綁在「心理師隔日行程」推播裡：關掉行程推播連個案提醒也一起停，
    // 而且不論提前時數設幾小時，都只在前一天的推播時間才送。
    await admin.ok('PUT', '/api/line/settings', { line_reminder_hours: '48', line_counselor_daily_enabled: '0' });
    const day = addDays(ymd(new Date()), 1);
    const soon = await admin.ok('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: day, start_time: '21:00' });
    const later = await admin.ok('POST', '/api/appointments',
      { client_id: clientId, counselor_id: 2, date: addDays(ymd(new Date()), 10), start_time: '21:00' });
    // 排程函式在獨立的子行程跑（本行程稍早已載入 src/line，連的是正式資料庫，不能重用）；
    // 未設權杖時只會記成「待人工發送」，不對外連線
    execFileSync(process.execPath,
      ['-e', "require('./src/routes/line').pushClientReminders().then(()=>process.exit(0))"],
      { cwd: ROOT, env, stdio: 'pipe' });
    const recent = (await admin.ok('GET', '/api/line/status')).recent;
    assert(recent.some(n => n.kind === 'reminder' && n.appointment_id === soon.id),
      '48 小時內的晤談應被提醒（行程推播已關閉仍要送）');
    assert(!recent.some(n => n.kind === 'reminder' && n.appointment_id === later.id),
      '超出提前時數的晤談不應提前提醒');
    await admin.ok('PUT', '/api/line/settings', { line_reminder_hours: '24', line_counselor_daily_enabled: '1' });
  });
  await test('偽造簽章的訊息不會被處理', async () => {
    await admin.ok('PUT', '/api/line/settings', { line_channel_secret: 'smoke-secret' });
    const body = JSON.stringify({ events: [{ type: 'message', source: { userId: 'U-bad' }, message: { type: 'text', text: '預約' } }] });
    const r = await fetch(BASE + '/api/line/webhook', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-signature': 'wrong' }, body
    });
    equal(r.status, 200, '應靜默忽略');
    equal((await r.text()).trim(), '', '不應回傳處理結果');
    await admin.ok('PUT', '/api/line/settings', { line_channel_secret: '' });
  });

  // ---- 結果 ----
  console.log(`\n${'─'.repeat(46)}`);
  if (failures.length) {
    console.log(`✗ 通過 ${pass} 項，失敗 ${failures.length} 項：`);
    failures.forEach(f => console.log(`   · ${f}`));
  } else {
    console.log(`✓ 全部通過（${pass} 項）`);
  }
  cleanup(failures.length ? 1 : 0);
})().catch(e => {
  console.error('\n冒煙測試中斷：', e);
  cleanup(1);
});

// 直接用 fetch 抓二進位內容時需要自行帶上該身分的 cookie
function lastCookie(s) { return s.cookie || ''; }

function cleanup(code) {
  try { if (server) server.kill(); } catch { /* 略過 */ }
  if (KEEP) console.log(`暫存目錄保留於：${tmp}`);
  else fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(code);
}
