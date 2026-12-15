// 把「補指定方案」之前就開出的收費單補上方案資訊。
//
//   node scripts/fix-invoice-plan.js            # 只列出要改什麼，不動資料
//   node scripts/fix-invoice-plan.js --apply    # 實際寫入（會先備份資料庫）
//
// 背景：晤談完成時若還沒選方案，收費單只會寫「晤談費用」且不記方案。
// 後來用「補指定方案」補上方案時，早期版本只改了預約、沒有同步單據，
// 於是收費管理寫「晤談費用」、心理師收支寫方案名稱，同一次晤談兩邊對不起來。
//
// 處理原則與現在的程式一致：
//   - 未收款：品名、方案與金額一併更新
//   - 已收款／已退費：只補品名與方案，金額不動（收據已經給出去了），
//     金額有差的另外列出來，由櫃檯決定補收或退費
const path = require('path');
const fs = require('fs');
const { db } = require('../src/db');
const plans = require('../src/plans');

const APPLY = process.argv.includes('--apply');

const rows = db.prepare(`SELECT i.id AS invoice_id, i.item, i.amount, i.status, i.receipt_no,
    i.plan_id AS inv_plan, a.id AS appt_id, a.date, a.plan_id, a.topic_id, a.fee,
    a.counselor_id, a.client_id, c.code AS client_code, c.name AS client_name,
    p.name AS plan_name
  FROM invoices i
  JOIN appointments a ON a.id = i.appointment_id
  LEFT JOIN clients c ON c.id = a.client_id
  LEFT JOIN service_plans p ON p.id = a.plan_id
  WHERE i.status != 'void' AND a.plan_id IS NOT NULL
    AND (i.plan_id IS NULL OR i.plan_id != a.plan_id)
  ORDER BY a.date`).all();

if (!rows.length) {
  console.log('沒有需要修正的收費單。');
  process.exit(0);
}

const toFix = [];
const needMoney = [];
for (const r of rows) {
  const q = plans.resolveFee({ plan_id: r.plan_id, topic_id: r.topic_id,
    counselor_id: r.counselor_id, client_id: r.client_id });
  const item = `${r.date} ${r.plan_name}${q.subsidy_amount ? '（自付場地費）' : ''}`;
  const paid = r.status === 'paid' || r.status === 'refunded';
  toFix.push({ ...r, item, quote: q, paid });
  if (paid && r.amount !== q.fee) needMoney.push({ ...r, should: q.fee });
}

console.log(`共 ${toFix.length} 張收費單的方案與預約對不起來：\n`);
for (const r of toFix) {
  console.log(`  ${r.date}  ${r.client_code} ${r.client_name}`);
  console.log(`    收費單 #${r.invoice_id}（${r.status}）「${r.item_before || r.item}」`);
  console.log(`      品名：${r.item}`);
  console.log(`      方案：${r.plan_name}　金額：${r.amount}${r.paid && r.amount !== r.quote.fee ? ` → 應為 ${r.quote.fee}（已收款，金額不動）` : r.paid ? '（不動）' : ` → ${r.quote.fee}`}`);
}

if (needMoney.length) {
  console.log(`\n其中 ${needMoney.length} 張已收款但金額與方案不符，需要櫃檯決定補收或退費：`);
  for (const r of needMoney) {
    console.log(`  ${r.date} ${r.client_code} ${r.client_name}　收據 ${r.receipt_no || r.invoice_id}`
      + `　已收 ${r.amount} → 方案應收 ${r.should}　差額 ${Math.abs(r.should - r.amount)}`);
  }
}

if (!APPLY) {
  console.log('\n以上為預覽，未寫入任何資料。確認無誤後加 --apply 實際執行。');
  process.exit(0);
}

// 改動前先留一份資料庫
const dataDir = process.env.MINDCARE_DATA_DIR || path.join(__dirname, '..', 'data');
const backup = path.join(dataDir, `mindcare-before-invoice-plan-fix-${Date.now()}.db`);
db.prepare('VACUUM INTO ?').run(backup);
console.log(`\n已備份資料庫到 ${backup}`);

const run = db.transaction(() => {
  for (const r of toFix) {
    if (r.paid) {
      db.prepare(`UPDATE invoices SET item = ?, plan_id = ?, topic_id = ?, subsidy_program = ?
        WHERE id = ?`).run(r.item, r.plan_id, r.topic_id, r.quote.subsidy_program || '', r.invoice_id);
    } else {
      db.prepare(`UPDATE invoices SET item = ?, amount = ?, plan_id = ?, topic_id = ?,
          subsidy_program = ?, subsidy_amount = ?, self_pay = ? WHERE id = ?`)
        .run(r.item, r.quote.fee, r.plan_id, r.topic_id, r.quote.subsidy_program || '',
          r.quote.subsidy_amount || 0, r.quote.fee, r.invoice_id);
    }
    db.prepare(`INSERT INTO audit_logs (actor_type, actor_id, actor_name, action, target, detail)
      VALUES ('staff', NULL, ?, ?, ?, ?)`).run('維護程式', '補收費單方案', String(r.invoice_id),
      JSON.stringify({ appointment: r.appt_id, plan: r.plan_name, paid: r.paid,
        amount_before: r.amount, amount_after: r.paid ? r.amount : r.quote.fee }));
  }
});
run();
console.log(`已更新 ${toFix.length} 張收費單。`);
if (needMoney.length) console.log(`仍有 ${needMoney.length} 張已收款的金額差異待櫃檯處理（見上方清單）。`);
if (fs.existsSync(backup)) console.log('若要還原，直接把備份檔複製回 data/mindcare.db 並重啟服務。');
