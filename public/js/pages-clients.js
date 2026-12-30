// 個案管理：清單、個案總覽（分頁）、晤談紀錄、處遇計畫、同意書

async function clientDialog(c, onDone) {
  const isNew = !c;
  const d = c || { status: 'intake', risk_level: 'low', gender: 'female', intake_date: UI.today(), counselor_id: App.me.id };
  UI.modal({
    title: isNew ? '新增個案' : '編輯個案資料',
    wide: true,
    body: `<div class="form-grid">
      ${UI.input('name', '姓名', { value: d.name || '', required: true })}
      ${UI.input('id_no', '身分證統一編號／居留證號', { value: d.id_no || '', placeholder: '通報與補助核銷用' })}
      ${UI.select('gender', '性別', App.enumOptions('gender'), { value: d.gender })}
      ${UI.input('birth_date', '出生日期', { type: 'date', value: d.birth_date || '' })}
      ${UI.input('phone', '手機（個案端登入帳號）', { value: d.phone || '' })}
      ${UI.input('email', 'Email', { value: d.email || '' })}
      ${UI.input('occupation', '職業／就讀學校', { value: d.occupation || '' })}
      ${UI.input('education', '教育程度', { value: d.education || '' })}
      ${UI.inputList('source', '轉介來源', App.meta.source_options || [], { value: d.source || '' })}
      ${UI.input('referrer', '轉介單位／人', { value: d.referrer || '' })}
      ${UI.input('school', '就讀學校（兒少）', { value: d.school || '' })}
      ${UI.input('grade', '年級', { value: d.grade || '' })}
      ${UI.select('assign_type', '案件來源（決定年報表類別與抽成）',
    [['', '未註記（視同指定案）'], ['designated', '指定案（個案點名心理師）'], ['assigned', '所內派案']],
    { value: d.assign_type || '' })}
      ${UI.select('partner_id', '合作單位（費用由單位支付時填）', [['', '無（自費）']].concat((App.meta.partners || []).map(p => [p.id, p.name])), { value: d.partner_id || '' })}
      ${UI.select('counselor_id', '主責心理師', [['', '未指定']].concat(App.counselorOptions()), { value: d.counselor_id || '' })}
      ${UI.select('status', '狀態', App.enumOptions('client_status'), { value: d.status })}
      ${UI.select('risk_level', '風險等級', App.enumOptions('risk_level'), { value: d.risk_level })}
      ${UI.input('intake_date', '初談日期', { type: 'date', value: d.intake_date || '' })}
      ${UI.input('address', '通訊地址', { value: d.address || '', full: true })}
      ${UI.textarea('main_issue', '主訴問題', { value: d.main_issue || '' })}
      ${UI.textarea('history', '過往就醫／諮商史、用藥', { value: d.history || '' })}
      <div class="form-row full"><label style="font-weight:600;color:var(--text)">未成年／受監護</label></div>
      ${UI.checkbox('is_minor', '本個案為未成年人或受監護宣告，需法定代理人同意', d.is_minor)}
      <div class="form-row full" id="minorHint" style="display:none;font-size:12.5px;color:var(--warn)"></div>
      ${UI.input('guardian_name', '法定代理人', { value: d.guardian_name || '' })}
      ${UI.input('guardian_relationship', '關係', { value: d.guardian_relationship || '' })}
      ${UI.input('guardian_phone', '聯絡電話', { value: d.guardian_phone || '' })}
      <div class="form-row full"><label style="font-weight:600;color:var(--text)">緊急聯絡人</label></div>
      ${UI.input('emergency_name', '姓名', { value: d.emergency_name || '' })}
      ${UI.input('emergency_relationship', '關係', { value: d.emergency_relationship || '' })}
      ${UI.input('emergency_phone', '電話', { value: d.emergency_phone || '' })}
      ${UI.textarea('note', '備註', { value: d.note || '' })}
    </div>`,
    // 依生日自動勾選未成年（民法成年年齡 18 歲），避免漏勾而跳過法定代理人同意書
    onOpen: el => {
      const bd = el.querySelector('[name=birth_date]');
      const minor = el.querySelector('[name=is_minor]');
      const hint = el.querySelector('#minorHint');
      const adultAge = Number((App.meta && App.meta.adult_age) || 18);
      const sync = () => {
        if (!bd.value) { hint.style.display = 'none'; return; }
        const age = UI.ageYears(bd.value);
        if (age === null) { hint.style.display = 'none'; return; }
        if (age < adultAge) {
          minor.checked = true;
          hint.textContent = `依出生日期計算為 ${age} 歲，未滿 ${adultAge} 歲，已自動勾選並需法定代理人同意書。`;
          hint.style.display = '';
        } else {
          hint.textContent = `依出生日期計算為 ${age} 歲。若為受監護宣告者請自行勾選上方選項。`;
          hint.style.display = '';
        }
      };
      bd.onchange = sync;
      sync();
    },
    onSubmit: async el => {
      const data = UI.formData(el);
      if (isNew) {
        const r = await POST('/clients', data);
        UI.toast(`已建立，個案編號 ${r.code}`);
        if (r.warning) UI.toast(r.warning);
      } else {
        const r = await PUT(`/clients/${d.id}`, data);
        UI.toast(r && r.warning ? r.warning : '已儲存');
      }
      onDone && onDone();
    }
  });
}

// 重複個案：舊資料匯入常讓同一個人有兩個以上案號，排約時挑不到人、統計也會被拆開。
// 這裡列出疑似重複的群組與各自的資料量，讓櫃檯判斷要保留哪一個，另一個停用或永久刪除。
function duplicatesDialog(onDone) {
  UI.modal({
    title: '疑似重複的個案', wide: true, hideFooter: true,
    body: '<div id="dup-body"><div class="empty">檢查中...</div></div>',
    onOpen: async (body, close) => {
      const box = body.querySelector('#dup-body');
      let d;
      try { d = await GET('/clients/duplicates'); } catch (e) { box.innerHTML = `<div class="empty">${UI.esc(e.message)}</div>`; return; }
      if (!d.groups.length) { box.innerHTML = '<div class="empty">沒有發現重複的個案</div>'; return; }
      box.innerHTML = `<div style="font-size:13px;color:var(--muted);line-height:1.8;margin-bottom:10px">
          共 ${d.total} 組。判斷方式：<strong>保留有預約與紀錄的那一筆</strong>，另一筆若完全沒有資料可永久刪除，
          有資料則建議停用（資料仍保留）。停用後就不會再出現在排約的個案清單裡。</div>
        ${d.groups.map(g => `<div class="card" style="margin-bottom:10px"><h3 style="font-size:15px">
          ${UI.esc(g.key)}　<span style="font-size:12.5px;font-weight:400;color:var(--muted)">${g.kind}／${g.clients.length} 筆</span></h3>
          ${UI.table(['編號', '姓名', '手機', '生日', '主責', '預約', '紀錄', '收費', '最近預約', ''],
    g.clients.map(c => `<tr>
            <td>${UI.esc(c.code)}</td>
            <td><a href="#client/${c.id}">${UI.esc(c.name)}</a></td>
            <td>${UI.esc(c.phone || '-')}</td>
            <td>${UI.esc(c.birth_date || '-')}</td>
            <td>${UI.esc(c.counselor_name || '-')}</td>
            <td>${c.appointments}</td><td>${c.notes}</td><td>${c.invoices}</td>
            <td>${UI.esc(c.last_appointment || '-')}</td>
            <td style="white-space:nowrap">
              <button class="btn tiny" data-keep="${c.id}" data-group="${UI.esc(g.key)}">合併到這筆</button>
              <button class="btn tiny secondary" data-off="${c.id}">停用</button>
              ${!c.appointments && !c.notes && !c.invoices
    ? `<button class="btn tiny danger" data-purge="${c.id}">永久刪除</button>` : ''}</td></tr>`))}
        </div>`).join('')}
        <div style="font-size:12.5px;color:var(--muted);margin-top:8px">
          「合併到這筆」會把同組其他個案的預約、紀錄、收費、收據等全部改掛到你選的那一筆，
          被併走的個案停用但仍查得到；合併後可在下方「合併紀錄」還原。</div>
        <div style="margin-top:10px"><button class="btn tiny secondary" id="dup-log">合併紀錄／還原</button></div>`;

      // 合併：挑一筆留下，同組其他筆全部併過去
      box.querySelectorAll('[data-keep]').forEach(b => {
        b.onclick = async () => {
          const keep = Number(b.dataset.keep);
          const group = d.groups.find(g => g.key === b.dataset.group);
          const others = group.clients.filter(c => c.id !== keep);
          if (!await UI.confirm(`把其他 ${others.length} 筆合併到這一筆？資料會全部改掛過來，之後可還原。`)) return;
          try {
            for (const o of others) await POST(`/clients/${keep}/merge`, { merged_id: o.id });
            UI.toast('已合併');
            close();
            onDone && onDone();
          } catch (e) { UI.err(e); }
        };
      });
      box.querySelector('#dup-log').onclick = async () => {
        const list = await GET('/client-merges');
        UI.modal({
          title: '個案合併紀錄', wide: true, hideFooter: true,
          body: `${UI.table(['時間', '被併走', '併到', '搬動筆數', '操作者', ''], list.map(m => `<tr>
              <td>${UI.esc(m.created_at)}</td>
              <td>${UI.esc(m.merged_code)} ${UI.esc(m.merged_name)}</td>
              <td>${UI.esc(m.kept_code)}</td>
              <td>${Object.values(m.moved).reduce((a, x) => a + x.length, 0)} 筆
                <span style="font-size:12px;color:var(--muted)">${Object.keys(m.moved).length} 張表</span></td>
              <td>${UI.esc(m.operator_name || '')}</td>
              <td>${m.undone_at ? UI.tag('已還原 ' + m.undone_at.slice(0, 10), 'ok')
    : `<button class="btn tiny secondary" data-undo="${m.id}">↺ 還原</button>`}</td></tr>`), '尚無合併紀錄')}`,
          onOpen: (b2, close2) => {
            b2.querySelectorAll('[data-undo]').forEach(u => {
              u.onclick = async () => {
                if (!await UI.confirm('還原這次合併？搬過去的資料會原樣搬回原個案，個案重新啟用。')) return;
                try { await POST(`/client-merges/${u.dataset.undo}/undo`, {}); UI.toast('已還原'); close2(); onDone && onDone(); }
                catch (e) { UI.err(e); }
              };
            });
          }
        });
      };
      box.querySelectorAll('[data-off]').forEach(b => {
        b.onclick = async () => {
          if (!await UI.confirm('停用這筆個案？資料保留，但不再出現在排約清單。')) return;
          try { await DEL(`/clients/${b.dataset.off}`); UI.toast('已停用'); close(); onDone && onDone(); }
          catch (e) { UI.err(e); }
        };
      });
      box.querySelectorAll('[data-purge]').forEach(b => {
        b.onclick = async () => {
          if (!await UI.confirm('這筆沒有任何預約與紀錄，確定永久刪除？')) return;
          try { await DEL(`/clients/${b.dataset.purge}/purge`); UI.toast('已刪除'); close(); onDone && onDone(); }
          catch (e) { UI.err(e); }
        };
      });
    }
  });
}

App.page('clients', {
  title: '個案管理',
  sub: '個案基本資料與服務狀態；晤談紀錄僅主責心理師、督導與管理者可讀',
  help: [
    '個案清單，可搜尋姓名／編號／電話，並依狀態、主責心理師篩選。點「編輯」改基本資料。',
    '心理師只看得到自己主責的個案（清單、搜尋與排約選單都是）；督導與管理者看得到全所。',
    '點個案姓名進「個案總覽」，晤談紀錄、處遇計畫、量表、附件、同意書都在那裡。',
    '不再服務的個案請用「停用」保留紀錄；「永久刪除」僅管理者可用，且無法復原。',
    '<strong>要找已停用的個案</strong>（停用掉的、或被合併掉的），把狀態下拉選「已停用（含合併掉的）」'
      + '就會列出來，被合併的那筆會標明併進了哪一位；點「詳情」仍看得到完整紀錄。',
  ],
  module: 'clients',
  async render(el) {
    // 個案上千筆時整包送到瀏覽器會明顯拖慢，改成一次一頁
    const PAGE_SIZE = 100;
    let page = 1;
    const draw = async () => {
      const q = el.querySelector('#q') ? el.querySelector('#q').value.trim() : '';
      const st = el.querySelector('#st') ? el.querySelector('#st').value : '';
      const cs = el.querySelector('#cs') ? el.querySelector('#cs').value : '';
      const r = await GET(`/clients?q=${encodeURIComponent(q)}&status=${st}&counselor_id=${cs}&page=${page}&limit=${PAGE_SIZE}`);
      const list = r.rows;
      const pages = Math.max(Math.ceil(r.total / PAGE_SIZE), 1);
      const rows = list.map(c => `<tr>
        <td>${UI.esc(c.code)}</td>
        <td><a href="#client/${c.id}"><strong>${UI.esc(c.name)}</strong></a>
          ${c.is_minor ? UI.tag('未成年') : ''}</td>
        <td>${c.age !== null ? c.age + ' 歲' : '-'}／${UI.esc(TW.gender[c.gender] || '')}</td>
        <td>${UI.esc(c.counselor_name || '未指定')}</td>
        <td>${stateTag('client_status', c.status)}
          ${c.active ? '' : UI.tag(c.merged_into_code
    ? '已併入 ' + UI.esc(c.merged_into_code + ' ' + (c.merged_into_name || '')) : '已停用', 'warn')}</td>
        <td>${stateTag('risk_level', c.risk_level)}</td>
        <td>${c.last_session || '-'}</td>
        <td>${c.next_session || '-'}</td>
        <td>${UI.esc(c.phone || '')}</td>
        <td style="text-align:right;white-space:nowrap">
          <button class="btn tiny secondary" data-ed="${c.id}">編輯</button>
          <a class="btn tiny secondary" href="#client/${c.id}">詳情</a>
          ${App.me.role === 'admin' && c.active ? `<button class="btn tiny danger" data-del="${c.id}">刪除</button>` : ''}</td></tr>`);
      el.querySelector('#list').innerHTML = UI.table(
        ['編號', '姓名', '年齡／性別', '主責心理師', '狀態', '風險', '最近晤談', '下次預約', '聯絡電話', ''],
        rows, '沒有符合條件的個案')
        + (r.total > PAGE_SIZE ? `<div class="pager">
            <button class="btn tiny secondary" id="pprev"${page <= 1 ? ' disabled' : ''}>上一頁</button>
            <span>第 ${page} / ${pages} 頁，共 ${r.total} 位</span>
            <button class="btn tiny secondary" id="pnext"${page >= pages ? ' disabled' : ''}>下一頁</button>
          </div>` : `<div class="pager"><span>共 ${r.total} 位</span></div>`);
      const prev = el.querySelector('#pprev'), next = el.querySelector('#pnext');
      if (prev) prev.onclick = () => { page -= 1; draw(); };
      if (next) next.onclick = () => { page += 1; draw(); };
      // 基本資料就地編輯，不必先點進個案詳情頁
      el.querySelectorAll('[data-ed]').forEach(b => {
        b.onclick = async () => clientDialog(await GET(`/clients/${b.dataset.ed}`), draw);
      });
      // 兩種刪法：正式個案用「停用」保留歷史；展示或誤建的資料才永久刪除（僅管理者）
      el.querySelectorAll('[data-del]').forEach(b => {
        const c = list.find(x => x.id === Number(b.dataset.del));
        b.onclick = () => UI.modal({
          title: `刪除個案：${c.name}（${c.code}）`,
          hideFooter: true,
          body: `<div style="font-size:14px;line-height:1.9">請選擇處理方式：</div>
            <div style="margin-top:12px;display:flex;flex-direction:column;gap:10px">
              <button class="btn secondary" id="soft" type="button">停用（建議）</button>
              <div style="font-size:12.5px;color:var(--muted);margin-top:-6px">
                個案標記為結案並取消未來預約，晤談紀錄、收費與收據全部保留，日後查得到。</div>
              <button class="btn danger" id="hard" type="button">永久刪除</button>
              <div style="font-size:12.5px;color:var(--muted);margin-top:-6px">
                連同預約、晤談紀錄、收費、收據、量表與附件一併移除，<strong>無法復原</strong>。
                僅適合展示資料或重複、誤建的資料。</div>
            </div>`,
          onOpen: (body, close) => {
            body.querySelector('#soft').onclick = async () => {
              const r = await DEL(`/clients/${c.id}`);
              UI.toast(`已停用${r.cancelled_appointments ? `，取消 ${r.cancelled_appointments} 筆未來預約` : ''}`);
              close(); draw();
            };
            body.querySelector('#hard').onclick = async () => {
              close();
              if (!await UI.confirm(`確定永久刪除「${c.name}（${c.code}）」及其所有紀錄？此動作無法復原。`)) return;
              const r = await DEL(`/clients/${c.id}/purge`);
              const n = r.removed || {};
              UI.toast(`已刪除 ${r.name}（預約 ${n.appointments || 0}、紀錄 ${n.session_notes || 0}、收費 ${n.invoices || 0}）`);
              draw();
            };
          }
        });
      });
    };
    el.innerHTML = `<div class="toolbar">
        <input id="q" placeholder="搜尋姓名／編號／電話">
        <select id="st"><option value="">全部狀態</option>${App.enumOptions('client_status').map(o => `<option value="${o[0]}">${o[1]}</option>`).join('')}<option value="inactive">已停用（含合併掉的）</option></select>
        <select id="cs">${App.counselorOptions(true).map(o => `<option value="${o[0]}">${UI.esc(o[1])}</option>`).join('')}</select>
        <div class="spacer"></div>
        <button class="btn secondary" id="dup">找重複個案</button>
        <button class="btn" id="add">新增個案</button>
      </div><div id="list"></div>`;
    el.querySelector('#add').onclick = () => clientDialog(null, draw);
    el.querySelector('#dup').onclick = () => duplicatesDialog(draw);
    const redraw = () => { page = 1; draw(); };
    el.querySelector('#q').oninput = () => { clearTimeout(el._t); el._t = setTimeout(redraw, 300); };
    el.querySelector('#st').onchange = redraw;
    el.querySelector('#cs').onchange = redraw;
    await draw();
  }
});

// ---- 晤談紀錄表單 ----
// 兒童青少年個案的紀錄用「療育服務紀錄表」的欄位（早療補助與督考看的就是這一份），
// 成人維持 S/O/A/P。兩者共用同一組資料欄位，只是名稱與提示不同 ——
// 六個欄位一一對應，所以同一筆紀錄換個名稱就是另一種表，資料不會搬來搬去。
const NOTE_FORMS = {
  soap: {
    label: '一般晤談紀錄（SOAP）',
    subjective: ['S 主觀陳述（個案怎麼說）', '個案自述的困擾、事件與感受'],
    objective: ['O 客觀觀察（外觀、情緒、行為）', '出席狀況、情緒表現、非語言訊息'],
    assessment: ['A 評估與個案概念化', '症狀變化、動力理解、風險評估結論'],
    intervention: ['使用技術／取向', '例：認知重建、空椅法、暴露練習'],
    plan: ['P 後續計畫', '下次方向、需追蹤事項、轉介考量'],
    homework: ['家庭作業', '']
  },
  therapy: {
    label: '療育服務紀錄表（兒童青少年）',
    subjective: ['前次療育後家長回饋之居家互動情形與問題', '家長回報的居家互動、睡眠情緒、學校狀況與遇到的問題'],
    assessment: ['本次療育目標', '這一次要達成的具體目標'],
    intervention: ['療育活動內容', '本次進行的活動、教材與方式'],
    objective: ['兒童表現', '參與度、情緒行為、目標達成情形'],
    homework: ['本次居家療育建議', '請家長在家配合練習的內容'],
    plan: ['下次療育預定討論事項與目標', '下次要討論的事項與預定目標']
  }
};
// 療育服務紀錄表的欄位順序與紙本一致，不照 SOAP 的順序
const NOTE_ORDER = {
  soap: ['subjective', 'objective', 'assessment', 'plan', 'intervention', 'homework'],
  therapy: ['subjective', 'assessment', 'intervention', 'objective', 'homework', 'plan']
};

async function noteDialog(seed, onDone) {
  const note = seed.id ? await GET(`/notes/${seed.id}`) : null;
  const n = note || { date: seed.date || UI.today(), risk_flag: 'none', duration_min: App.meta.session_minutes || 50 };
  const readonly = note && note.locked;
  // 實習心理師的紀錄要經指定督導覆核才定稿；送出覆核期間不可修改
  const pending = note && note.review_status === 'pending';
  const returned = note && note.review_status === 'returned';
  const canReview = note && pending && note.counselor_id !== App.me.id
    && (App.me.role === 'admin' || App.me.role === 'supervisor' || App.me.is_supervisor);
  // 新紀錄依個案年齡決定格式（後端會再判一次，這裡只是先把正確的欄位畫出來）
  const fmt = (note && note.note_format) || seed.note_format || 'soap';
  const form = NOTE_FORMS[fmt] || NOTE_FORMS.soap;
  const field = (name, label, value, ph) => readonly
    ? `<div class="form-row full"><label>${label}</label><div style="white-space:pre-wrap;font-size:14px;padding:8px;background:#f7f9fa;border-radius:8px;min-height:32px">${UI.esc(value || '—')}</div></div>`
    : UI.textarea(name, label, { value: value || '', placeholder: ph });
  UI.modal({
    title: `${readonly ? '晤談紀錄（已簽核，不可修改）'
      : pending ? '晤談紀錄（待督導覆核）' : (note ? '編輯晤談紀錄' : '撰寫晤談紀錄')}　·　${form.label}`,
    wide: true,
    hideFooter: readonly || pending,
    submitText: '儲存草稿',
    body: `<div class="form-grid">
      ${UI.input('date', '晤談日期', { type: 'date', value: n.date })}
      ${UI.input('session_no', '第幾次晤談', { type: 'number', value: n.session_no || '' })}
      ${UI.input('duration_min', '晤談時間（分鐘）', { type: 'number', value: n.duration_min })}
      ${UI.select('risk_flag', '風險標記', App.enumOptions('risk_flag'), { value: n.risk_flag })}
      ${NOTE_ORDER[fmt].map(k => field(k, form[k][0], n[k], form[k][1])).join('')}
      ${fmt === 'therapy' ? field('guardian_sign', '家長簽名（現場請家長簽，或註記已口頭確認）', n.guardian_sign, '家長姓名或「已於現場簽名」') : ''}
      ${field('risk_note', '風險評估說明（標記非「無」時必填）', n.risk_note, '意念頻率、有無計畫與方法、保護因子、安全計畫')}
    </div>
    ${returned ? `<div class="notice warn" style="margin-top:12px">
      督導於 ${UI.esc(note.reviewed_at)} 退回補正：<br>${UI.esc(note.review_comment)}
      <div style="font-size:12.5px;margin-top:6px">修改儲存後請再按一次「送督導覆核」。</div></div>` : ''}
    ${pending ? `<div class="notice" style="margin-top:12px">
      已於 ${UI.esc(note.submitted_at)} 送出督導覆核，覆核通過後才會定稿；此期間不可修改。
      如需修改請請督導退回補正。</div>
      ${canReview ? `<div style="margin-top:12px">
        <div class="form-row full"><label>覆核意見（退回時必填）</label><textarea id="rvc" style="min-height:70px"></textarea></div>
        <div style="display:flex;gap:8px;margin-top:8px">
          <button class="btn" id="rv-ok" type="button">覆核通過並定稿</button>
          <button class="btn warn" id="rv-back" type="button">退回補正</button>
        </div></div>` : ''}` : ''}
    ${readonly ? `<div style="margin-top:12px;font-size:13px;color:var(--muted)">簽核時間：${UI.esc(note.signed_at)}　撰寫者：${UI.esc(note.counselor_name || '')}
      ${note.review_status === 'approved' ? `<br>督導覆核：${UI.esc(note.reviewed_at)}${note.review_comment ? '　意見：' + UI.esc(note.review_comment) : ''}` : ''}</div>` : `
    <div style="margin-top:12px;font-size:12.5px;color:var(--muted)">
      ${App.me.is_intern
    ? '儲存後仍可修改；按「送督導覆核」後由指定督導確認，覆核通過才定稿，定稿後不可再更動。'
    : '儲存後仍可修改；按「簽核定稿」後比照病歷不可再更動。'}</div>
    ${note ? `<div style="margin-top:10px"><button class="btn warn" id="sign" type="button">${App.me.is_intern ? '送督導覆核' : '簽核定稿'}</button></div>` : ''}`}`,
    onOpen: (el, close) => {
      // 草稿自動存到這台裝置：打到一半關掉視窗、當掉或跳頁，內容不會整篇不見。
      // 只存在瀏覽器本機（不上傳），儲存或簽核成功後就清掉。
      const draftKey = `mc-note-draft-${App.me.id}-${seed.client_id || (note && note.client_id) || 0}`
        + `-${(note && note.id) || 'new'}`;
      if (!readonly && !pending) {
        const saveDraft = () => {
          try {
            localStorage.setItem(draftKey, JSON.stringify({ at: new Date().toISOString(), data: UI.formData(el) }));
            const tag = el.querySelector('#draft-state');
            if (tag) tag.textContent = `草稿已暫存於本機　${new Date().toTimeString().slice(0, 5)}`;
          } catch { /* 隱私模式或空間不足時放棄暫存，不影響編輯 */ }
        };
        let t = null;
        el.addEventListener('input', () => { clearTimeout(t); t = setTimeout(saveDraft, 1500); });
        // 每 30 秒存一次；視窗關掉後（元素已不在畫面上）就自己停下來
        el._draftTimer = setInterval(() => {
          if (!document.body.contains(el)) { clearInterval(el._draftTimer); return; }
          saveDraft();
        }, 30000);
        window.addEventListener('beforeunload', () => {
          if (document.body.contains(el)) saveDraft();
        });

        // 有上次沒存完的草稿就問要不要接續
        let draft = null;
        try { draft = JSON.parse(localStorage.getItem(draftKey) || 'null'); } catch { draft = null; }
        if (draft && draft.data) {
          const bar = document.createElement('div');
          bar.className = 'notice warn';
          bar.style.margin = '0 0 12px';
          bar.innerHTML = `這台裝置上有 ${UI.esc(String(draft.at).replace('T', ' ').slice(0, 16))} 未儲存的草稿。
            <button class="btn tiny" type="button" id="draft-use">接續草稿</button>
            <button class="btn tiny secondary" type="button" id="draft-drop">丟棄</button>`;
          el.prepend(bar);
          bar.querySelector('#draft-use').onclick = () => {
            for (const [k, v] of Object.entries(draft.data)) {
              const f = el.querySelector(`[name="${k}"]`);
              if (f && typeof v === 'string') f.value = v;
            }
            bar.remove();
            UI.toast('已帶回草稿內容');
          };
          bar.querySelector('#draft-drop').onclick = () => { localStorage.removeItem(draftKey); bar.remove(); };
        }
        const state = document.createElement('div');
        state.id = 'draft-state';
        state.style.cssText = 'font-size:12px;color:var(--muted);margin-top:8px';
        el.appendChild(state);
      }
      el._clearDraft = () => { try { localStorage.removeItem(draftKey); } catch { /* 忽略 */ } };

      const sign = el.querySelector('#sign');
      if (sign) sign.onclick = async () => {
        const msg = App.me.is_intern
          ? '送出後在督導覆核前不可修改，確定送出？'
          : '簽核後此紀錄將無法再修改，確定？';
        if (!await UI.confirm(msg)) return;
        try {
          await PUT(`/notes/${note.id}`, UI.formData(el));
          const r = await POST(`/notes/${note.id}/sign`, {});
          if (el._clearDraft) el._clearDraft();
          UI.toast(r.message || '已簽核定稿');
          close();
          onDone && onDone();
        } catch (e) { UI.err(e); }
      };
      // 督導覆核：通過即定稿，退回需填意見
      const doReview = async (action) => {
        const comment = (el.querySelector('#rvc') || {}).value || '';
        if (action === 'return' && !comment.trim()) { UI.toast('退回補正請填寫意見', true); return; }
        if (action === 'approve' && !await UI.confirm('覆核通過後紀錄即定稿，不可再修改，確定？')) return;
        try {
          await POST(`/notes/${note.id}/review`, { action, comment });
          UI.toast(action === 'approve' ? '已覆核通過並定稿' : '已退回補正');
          close();
          onDone && onDone();
        } catch (e) { UI.err(e); }
      };
      const ok = el.querySelector('#rv-ok'), back = el.querySelector('#rv-back');
      if (ok) ok.onclick = () => doReview('approve');
      if (back) back.onclick = () => doReview('return');
    },
    onSubmit: async el => {
      const data = UI.formData(el);
      if (data.risk_flag !== 'none' && !data.risk_note) throw new Error('已標記風險，請填寫風險評估說明');
      if (note) await PUT(`/notes/${note.id}`, data);
      else await POST('/notes', { ...data, client_id: seed.client_id, appointment_id: seed.appointment_id || null });
      if (el._clearDraft) el._clearDraft();
      UI.toast('已儲存');
      onDone && onDone();
    }
  });
}

// ---- 處遇計畫表單 ----
function planDialog(clientId, plan, onDone) {
  const p = plan || { start_date: UI.today(), status: 'active', goals: [] };
  const goalRow = g => `<div class="goal-row" style="display:grid;grid-template-columns:2fr 1.5fr 90px 32px;gap:6px;margin-bottom:6px">
    <input class="g-content" placeholder="目標內容" value="${UI.esc(g ? g.content : '')}">
    <input class="g-indicator" placeholder="評估指標" value="${UI.esc(g ? g.indicator : '')}">
    <input class="g-progress" type="number" min="0" max="100" placeholder="進度%" value="${g ? g.progress : 0}">
    <button class="btn tiny danger g-del" type="button">×</button></div>`;
  UI.modal({
    title: plan ? '編輯處遇計畫' : '新增處遇計畫',
    wide: true,
    body: `<div class="form-grid">
      ${UI.input('start_date', '計畫起始日', { type: 'date', value: p.start_date })}
      ${UI.input('review_date', '預定檢視日', { type: 'date', value: p.review_date || '' })}
      ${UI.inputList('approach', '治療取向', App.meta.approach_options || [], { value: p.approach || '' })}
      ${UI.input('planned_sessions', '預計次數', { type: 'number', value: p.planned_sessions || '' })}
      ${plan ? UI.select('status', '狀態', App.enumOptions('plan_status'), { value: p.status }) : ''}
      ${UI.textarea('summary', '個案概念化摘要', { value: p.summary || '' })}
      <div class="form-row full"><label>處遇目標</label><div id="goals">${(p.goals || []).map(goalRow).join('') || goalRow(null)}</div>
        <button class="btn tiny secondary" id="add-goal" type="button" style="align-self:flex-start;margin-top:4px">新增一列</button></div>
    </div>`,
    onOpen: el => {
      const box = el.querySelector('#goals');
      const bind = () => box.querySelectorAll('.g-del').forEach(b => {
        b.onclick = () => { if (box.children.length > 1) b.closest('.goal-row').remove(); };
      });
      el.querySelector('#add-goal').onclick = () => { box.insertAdjacentHTML('beforeend', goalRow(null)); bind(); };
      bind();
    },
    onSubmit: async el => {
      const data = UI.formData(el);
      data.goals = [...el.querySelectorAll('.goal-row')].map(r => ({
        content: r.querySelector('.g-content').value.trim(),
        indicator: r.querySelector('.g-indicator').value.trim(),
        progress: Number(r.querySelector('.g-progress').value) || 0
      })).filter(g => g.content);
      if (plan) await PUT(`/plans/${plan.id}`, data);
      else await POST('/plans', { ...data, client_id: clientId });
      UI.toast('已儲存');
      onDone && onDone();
    }
  });
}

// ---- 同意書簽署 ----
async function consentDialog(clientId, key, isMinorDoc, onDone) {
  const { template, signed } = await GET(`/clients/${clientId}/consents/${key}`);
  // 範本宣告的自訂欄位；重新簽署時帶出上次填的，不用重打
  const extraFields = String(template.extra_fields || '').split(/[,，]/).map(x => x.trim()).filter(Boolean);
  let prevExtra = null;
  if (signed && signed.extra_data) { try { prevExtra = JSON.parse(signed.extra_data); } catch { prevExtra = null; } }
  UI.modal({
    title: template.title,
    wide: true,
    submitText: signed ? '重新簽署' : '確認簽署',
    body: `<div style="white-space:pre-wrap;font-size:14px;line-height:1.75;max-height:40vh;overflow:auto;
        padding:12px;background:#f7f9fa;border-radius:8px">${UI.esc(template.body)}</div>
      <div class="form-grid" style="margin-top:14px">
        ${template.allow_decline ? UI.select('agreed', '意願', [[1, '同意'], [0, '不同意']], { value: 1 }) : ''}
        ${UI.input('signer_name', '簽署人姓名', { required: true })}
        ${UI.select('signer_role', '簽署身分', App.enumOptions('signer_role'), { value: isMinorDoc ? 'guardian' : 'client' })}
      </div>
      ${extraFields.length ? `<div class="form-grid" style="margin-top:4px">
        ${extraFields.map(f => UI.input(`x_${f}`, f, { value: (prevExtra && prevExtra[f]) || '' })).join('')}
        <div class="form-row full" style="font-size:12.5px;color:var(--muted);margin-top:-4px">
          這幾欄是這份同意書要填、但系統裡沒有的資料（例如國軍的單位與級職，
          國軍的註冊系統和這裡是分開的）。填了就會印在同意書上，不必再手寫。</div>
      </div>` : ''}
      <div class="form-row full" style="margin-top:10px"><label>個案／法定代理人簽名</label>
        <canvas id="sig" style="border:1px dashed var(--border);border-radius:8px;height:150px;background:#fff;touch-action:none"></canvas>
        <button class="btn tiny secondary" id="clr" type="button" style="align-self:flex-start;margin-top:6px">清除簽名</button></div>
      <div class="form-row full" style="margin-top:10px"><label>心理師簽名</label>
        ${App.me.has_signature
    ? `<div style="font-size:13.5px;color:var(--muted)">會自動蓋上你存檔的簽名。
         要改存檔的簽名請到左下「我的簽名檔」。
         <label style="display:inline-flex;gap:6px;align-items:center;margin-left:8px">
           <input type="checkbox" id="resign" style="width:auto"> 這一份改成當場簽</label></div>
       <div id="staffpad" hidden></div>`
    : `<div style="font-size:13.5px;color:var(--muted);margin-bottom:6px">
         你還沒有存檔簽名。可以在下方當場簽，或到左下「我的簽名檔」存一次，之後每份自動蓋上。</div>
       <div id="staffpad"></div>`}
      </div>
      ${signed ? `<div style="margin-top:10px;font-size:13px;color:var(--muted)">
        已於 ${UI.esc(signed.signed_at)} 由 ${UI.esc(signed.signer_name)} 簽署（版本 ${signed.version}）
        ${signed.staff_name ? `；所方 ${UI.esc(signed.staff_name)} 已簽` : '；<span style="color:var(--warn)">所方尚未簽名</span>'}</div>` : ''}`,
    onOpen: el => {
      const pad = UI.signaturePad(el.querySelector('#sig'));
      el.querySelector('#clr').onclick = () => pad.clear();
      el._pad = pad;
      // 心理師簽名板：沒有存檔簽名時直接顯示；有存檔但想重簽時勾「這一份改成當場簽」才展開
      const box = el.querySelector('#staffpad');
      const mountStaff = () => {
        if (el._spad) return;
        box.innerHTML = `<canvas id="ssig" style="border:1px dashed var(--border);border-radius:8px;
            height:120px;width:100%;background:#fff;touch-action:none"></canvas>
          <button class="btn tiny secondary" id="sclr" type="button"
            style="align-self:flex-start;margin-top:6px">清除簽名</button>`;
        el._spad = UI.signaturePad(el.querySelector('#ssig'));
        el.querySelector('#sclr').onclick = () => el._spad.clear();
      };
      if (!App.me.has_signature) mountStaff();
      const re = el.querySelector('#resign');
      if (re) re.onchange = e => { box.hidden = !e.target.checked; if (e.target.checked) mountStaff(); };
    },
    onSubmit: async el => {
      const d = UI.formData(el);
      if (!d.signer_name) throw new Error('請填寫簽署人姓名');
      const sig = el._pad.dataUrl();
      if (!sig) throw new Error('請完成個案／法定代理人簽名');
      const staffSig = el._spad ? el._spad.dataUrl() : '';
      const extra = {};
      for (const f of extraFields) if (d[`x_${f}`]) extra[f] = d[`x_${f}`];
      const r = await POST(`/clients/${clientId}/consents`, {
        key, agreed: d.agreed === undefined ? 1 : Number(d.agreed),
        signer_name: d.signer_name, signer_role: d.signer_role, signature: sig,
        staff_signature: staffSig, extra_data: extra
      });
      UI.toast(r.staff_signed ? `已完成簽署（心理師簽名：${r.staff_name}）` : '已完成簽署');
      onDone && onDone();
    }
  });
}

// ---- 個案總覽 ----
App.page('client', {
  title: '個案總覽',
  sub: '',
  help: [
    '上方按鈕是這位個案的常用動作：編輯資料、新增預約、撰寫晤談紀錄、登錄危機事件。',
    '方案名額滿了、或想換時段但現在排不進去，按「<strong>加入候補</strong>」把人排進候補名單；'
      + '之後有時段釋出時，「候補遞補」頁就會把他配對出來。',
    '下方分頁依序是晤談紀錄、處遇計畫、量表、附件、危機事件與同意書。',
    '晤談紀錄僅主責心理師、督導與管理者可讀；實習生的紀錄要送督導覆核才定稿。',
    '未成年個案的紀錄自動採用「療育服務紀錄表」的欄位（家長回饋、本次療育目標、療育活動內容、兒童表現、居家療育建議、下次預定討論事項與家長簽名），成人維持 S/O/A/P；依個案年齡自動判斷，不必自己選。',
    '督考要紙本時，在「晤談紀錄」分頁按單筆的「列印」或右上角「列印全部」（A4、一筆一頁）。只印已簽核定稿的 —— 草稿還會改，印出去會跟系統裡不一致。',
    '「晤談歷程」的「異動／備註」欄會標出個案自己按的改期與取消申請。逾期取消時狀態仍是「已預約」，要看這一欄才知道有待處理的取消申請。',
    '基本資料頁的「可在專區代訂的家人」：家長要替孩子、或一方要替伴侶在個案專區排時間時在這裡授權。家人各自是獨立的個案，授權只開放替他排時間、改期與取消，看不到對方的紀錄、量表與費用。',
  ],
  module: 'clients',
  async render(el, id) {
    if (!id) return App.go('clients');
    const c = await GET(`/clients/${id}`);
    document.querySelector('.page-title').textContent = `${c.name}（${c.code}）`;
    document.querySelector('.page-sub').innerHTML =
      `${TW.client_status[c.status]}　主責：${UI.esc(c.counselor_name || '未指定')}　風險：${TW.risk_level[c.risk_level]}`
      + (c.age_group ? `　分層：${{ child: '兒童', teen: '青少年', adult: '成人' }[c.age_group]}${
        c.age !== null && c.age !== undefined ? `（${c.age} 歲）` : ''}` : '') +
      (c.can_view_notes ? '' : '　（您無此個案的晤談紀錄存取權）');

    const head = document.createElement('div');
    head.innerHTML = `<div class="toolbar">
      <button class="btn small" id="edit">編輯資料</button>
      <button class="btn small secondary" id="book">新增預約</button>
      ${App.can('schedule') ? '<button class="btn small secondary" id="towl">加入候補</button>' : ''}
      ${c.can_view_notes && App.can('notes') ? '<button class="btn small secondary" id="newnote">撰寫晤談紀錄</button>' : ''}
      ${App.can('risk') ? '<button class="btn small warn" id="risk">登錄危機事件</button>' : ''}
      <div class="spacer"></div>
      ${c.unpaid ? UI.tag('未收款 ' + UI.fmtMoney(c.unpaid), 'warn') : ''}
      ${c.pending_consents.length ? UI.tag('待簽同意書 ' + c.pending_consents.length, 'danger') : ''}
      <button class="btn small danger" id="deact">停用個案</button>
    </div>
    ${(c.plan_links || []).map(p => `<div class="notice" style="margin-bottom:10px">
      ${UI.esc(p.name)}需另於補助單位系統作業：
      ${p.signin_url ? `<a class="btn tiny" href="${UI.esc(p.signin_url)}" target="_blank" rel="noopener noreferrer">晤談簽到</a>` : ''}
      ${p.register_url ? `<a class="btn tiny secondary" href="${UI.esc(p.register_url)}" target="_blank" rel="noopener noreferrer">個案註冊</a>` : ''}
    </div>`).join('')}`;
    el.innerHTML = '';
    el.appendChild(head);
    head.querySelector('#edit').onclick = () => clientDialog(c, () => App.go('client/' + id));
    head.querySelector('#book').onclick = () => apptDialog({ client_id: c.id, counselor_id: c.counselor_id || App.me.id, date: UI.today(), start_time: '14:00', type: c.status === 'intake' ? 'intake' : 'individual', mode: 'onsite' }, () => App.go('client/' + id));
    // 方案名額滿了、或現在排不進去：排進候補名單，有時段釋出時「候補遞補」頁會配對出來
    const towl = head.querySelector('#towl');
    if (towl) towl.onclick = () => UI.modal({
      title: `加入候補：${c.name}`,
      submitText: '加入候補名單',
      body: `<div class="form-grid">
          ${UI.select('plan_id', '在等哪個方案',
    [['', '不指定方案']].concat((App.meta.plans || []).map(p => [p.id, p.name])), { value: '' })}
          ${UI.select('counselor_id', '指定心理師',
    [['', '不指定']].concat(App.counselorOptions()), { value: c.counselor_id || '' })}
          ${UI.select('urgency', '緊急度', [['normal', '一般'], ['high', '高（優先遞補）'], ['low', '低']],
    { value: 'normal' })}
          ${UI.input('preferred_time', '希望時段', { full: true, placeholder: '如 平日晚上、週六上午' })}
          ${UI.textarea('issue', '想談的主題／原因', { full: true })}
        </div>
        <div style="font-size:12.5px;color:var(--muted);margin-top:8px">
          加入後可在「候補遞補」頁看到；有時段釋出時系統會依指定心理師、緊急度、
          希望時段吻合度與等候天數排出人選。</div>`,
      onSubmit: async form => {
        await POST(`/clients/${c.id}/waitlist`, UI.formData(form));
        UI.toast('已加入候補名單');
      }
    });
    if (head.querySelector('#newnote')) head.querySelector('#newnote').onclick = () => noteDialog({ client_id: c.id, note_format: c.note_format }, () => App.go('client/' + id));
    if (head.querySelector('#risk')) head.querySelector('#risk').onclick = () => riskDialog({ client_id: c.id }, () => App.go('client/' + id));
    head.querySelector('#deact').onclick = async () => {
      // 心理紀錄不做實體刪除：停用後轉為結案並自清單隱藏，歷史資料仍保留供查閱與稽核
      if (!await UI.confirm(`確定停用「${c.name}」？個案將轉為結案並自清單隱藏，未來的預約會一併取消，既有晤談紀錄仍會保留。`)) return;
      const r = await DEL(`/clients/${c.id}`);
      UI.toast(r.cancelled_appointments ? `已停用個案，並取消 ${r.cancelled_appointments} 筆未來預約` : '已停用個案');
      App.go('clients');
    };

    const tabsEl = document.createElement('div');
    el.appendChild(tabsEl);
    const tabs = [
      { key: 'profile', label: '基本資料' },
      { key: 'appointments', label: '晤談歷程' }
    ];
    if (c.can_view_notes && App.can('notes')) tabs.push({ key: 'notes', label: '晤談紀錄' });
    if (c.can_view_notes && App.can('plans')) tabs.push({ key: 'plans', label: '處遇計畫' });
    if (c.can_view_notes && App.can('notes')) tabs.push({ key: 'reports', label: '衡鑑報告' });
    if (App.can('assessments')) tabs.push({ key: 'assessments', label: '心理量表' });
    if (App.can('risk') && !App.hidden('risk')) tabs.push({ key: 'risk', label: '危機事件' });
    // 安全計畫保密層級同晤談紀錄，故一併以 can_view_notes 判斷
    if (App.can('risk') && c.can_view_notes && !App.hidden('safety')) tabs.push({ key: 'safety', label: '安全計畫' });
    if (c.can_view_notes && App.can('notes')) tabs.push({ key: 'aftercare', label: '轉介與追蹤' });
    if (App.can('consents')) tabs.push({ key: 'consents', label: '同意書' });
    if (App.can('billing')) tabs.push({ key: 'billing', label: '費用與方案' });
    tabs.push({ key: 'files', label: '附件' });
    tabs.push({ key: 'summary', label: '結案摘要' });

    UI.tabs(tabsEl, tabs, async (key, body) => {
      if (key === 'profile') {
        const g = (l, v) => `<div><div class="dg-label">${l}</div>${UI.esc(v || '-')}</div>`;
        body.innerHTML = `<div class="card"><h3>基本資料</h3><div class="detail-grid">
            ${g('個案編號', c.code)}${g('姓名', c.name)}${g('身分證統一編號', c.id_no)}${g('性別', TW.gender[c.gender])}
            ${g('出生日期', c.birth_date)}${g('年齡', c.age !== null ? c.age + ' 歲' : '')}
            ${g('手機', c.phone)}${g('Email', c.email)}${g('職業／就學', c.occupation)}${g('教育程度', c.education)}
            ${g('地址', c.address)}${g('轉介來源', c.source)}${g('轉介單位／人', c.referrer)}
            ${g('合作單位', c.partner_name)}${g('初談日期', c.intake_date)}
            ${g('結案日期', c.close_date)}${g('結案原因', c.close_reason)}
            ${c.groups.length ? g('參與團體', c.groups.map(x => x.name).join('、')) : ''}
          </div></div>
          <div class="card"><h3>臨床摘要</h3><div style="font-size:14px;line-height:1.8">
            <strong>主訴：</strong>${UI.nl2br(c.main_issue) || '—'}<br>
            <strong>過往史：</strong>${UI.nl2br(c.history) || '—'}<br>
            <strong>備註：</strong>${UI.nl2br(c.note) || '—'}</div></div>
          <div class="card"><h3>聯絡人</h3><div class="detail-grid">
            ${c.is_minor ? g('法定代理人', `${c.guardian_name}（${c.guardian_relationship}）${c.guardian_phone}`) : ''}
            ${g('緊急聯絡人', `${c.emergency_name}（${c.emergency_relationship}）${c.emergency_phone}`)}
          </div>
          <div style="margin-top:12px"><button class="btn small secondary" id="rst">重設個案端密碼</button></div></div>
          <div class="card"><h3>可在專區代訂的家人</h3>
            <div style="font-size:12.5px;color:var(--muted);margin-bottom:10px">
              家長要替孩子、或一方要替伴侶在個案專區排時間時，在這裡授權。
              每位家人仍是各自獨立的個案（自己的紀錄與收費），這裡只開放「替他排時間、改期、取消」，
              看不到對方的晤談紀錄、量表或費用。授權只能由所方建立。</div>
            <div id="fam"></div></div>`;
        const drawFam = list => {
          const box = body.querySelector('#fam');
          box.innerHTML = `${UI.table(['家人', '關係', '狀態', ''], list.map(f => `<tr>
              <td><a href="#/client/${f.member_id}">${UI.esc(f.member_name)}</a>
                <span style="color:var(--muted);font-size:12px">${UI.esc(f.member_code)}</span></td>
              <td>${UI.esc(f.relationship || '')}</td>
              <td>${f.can_book && f.member_active ? UI.tag('可代訂', 'ok') : UI.tag('已停用', 'warn')}
                ${f.member_line ? UI.tag('LINE 已綁', 'ok') : UI.tag('LINE 未綁', 'warn')}</td>
              <td><button class="btn tiny danger" data-fx="${f.id}">取消授權</button></td></tr>`),
    '尚未授權任何人')}
            <div style="margin-top:10px">
              <button class="btn small secondary" id="fam-add">授權家人代訂</button>
              <button class="btn small secondary" id="fam-suggest">找同手機的家人</button></div>
            ${(c.family_of || []).length ? `<div class="notice" style="margin-top:12px;font-size:13px">
              ${c.family_of.map(x => `${UI.esc(x.name)}（${UI.esc(x.code)}）`).join('、')}
              可在專區替這位個案預約。</div>` : ''}`;
          box.querySelectorAll('[data-fx]').forEach(b => {
            b.onclick = async () => {
              if (!await UI.confirm('取消這筆代訂授權？之後對方就無法在專區替他排時間。')) return;
              try {
                const r = await DEL(`/clients/${c.id}/family/${b.dataset.fx}`);
                UI.toast('已取消授權');
                drawFam(r.family);
              } catch (e) { UI.err(e); }
            };
          });
          // 一個家長帶兩三個孩子來時，逐一授權很費事，漏掉的話家長在專區只看得到其中一個孩子，
          // LINE 提醒也只綁得到一個人。這裡把同手機的個案列出來讓櫃檯勾選，一次授權完。
          box.querySelector('#fam-suggest').onclick = async () => {
            const sg = await GET(`/clients/${c.id}/family/suggest`);
            if (!sg.phone) return UI.toast('這位個案沒有留存手機或法定代理人電話', true);
            if (!sg.rows.length) return UI.toast(`沒有其他個案使用 ${sg.phone}`);
            UI.modal({
              title: '找同手機的家人',
              submitText: '授權勾選的家人',
              body: `<div style="font-size:13.5px;margin-bottom:10px">
                  以下個案與${UI.esc(c.name)}使用同一支電話 <strong>${UI.esc(sg.phone)}</strong>，
                  多半是手足或親子。勾選後，${UI.esc(c.name)}在專區就看得到他們的時段，
                  LINE 綁定也會一組碼一起綁，提醒卡片會寫明是誰的晤談。</div>
                ${UI.table(['', '個案', '出生日期', ''], sg.rows.map(r => `<tr>
                  <td><input type="checkbox" class="fs" value="${r.id}" checked></td>
                  <td>${UI.esc(r.code)} ${UI.esc(r.name)}${r.is_minor ? ' ' + UI.tag('未成年', 'warn') : ''}</td>
                  <td>${UI.esc(r.birth_date || '－')}</td>
                  <td>${r.same_surname ? '' : UI.tag('姓氏不同，請確認', 'warn')}</td></tr>`))}
                <div style="font-size:12.5px;color:var(--muted);margin-top:8px">
                  授權等於讓一位家人看得到另一位的時段，所以系統不會自動建立 ——
                  號碼有可能是打錯的，尤其姓氏不同的那幾筆請先確認。</div>`,
              onSubmit: async form => {
                const picks = [...form.querySelectorAll('.fs')].filter(x => x.checked).map(x => Number(x.value));
                if (!picks.length) throw new Error('請至少勾選一位');
                let last = null;
                const lined = [];
                for (const id of picks) {
                  last = await POST(`/clients/${c.id}/family`, { member_id: id, relationship: '家人' });
                  if (last.line_inherited) lined.push(last.line_inherited);
                }
                UI.toast(lined.length
                  ? `已授權 ${picks.length} 位；${lined.join('、')}的提醒也會送到同一個 LINE`
                  : `已授權 ${picks.length} 位`);
                drawFam(last.family);
              }
            });
          };
          box.querySelector('#fam-add').onclick = async () => {
            const opts = await GET('/clients/options');
            UI.modal({
              title: '授權家人代訂',
              body: `<div class="form-grid">
                  ${UI.picker('member_id', '要被代訂的家人（需已建檔）',
    opts.filter(o => o.id !== c.id).map(o => [o.id, `${o.name}（${o.code}）`]), { full: true })}
                  ${UI.input('relationship', '關係', { placeholder: '子女／配偶／父母', full: true })}
                  ${UI.input('note', '備註', { full: true })}
                </div>
                <div style="font-size:12.5px;color:var(--muted);margin-top:8px">
                  授權後，${UI.esc(c.name)}在個案專區就能替這位家人選方案、排時段與改期取消。</div>`,
              onSubmit: async form => {
                const r = await POST(`/clients/${c.id}/family`, UI.formData(form));
                UI.toast(r.line_inherited
                  ? `已授權，${r.line_inherited}的晤談提醒也會送到同一個 LINE`
                  : '已授權');
                drawFam(r.family);
              }
            });
          };
        };
        drawFam(c.family || []);
        body.querySelector('#rst').onclick = async () => {
          if (!await UI.confirm('將個案端密碼重設為手機末 6 碼？')) return;
          try { const r = await POST(`/clients/${c.id}/reset-password`, {}); UI.toast('已重設為 ' + r.password); }
          catch (e) { UI.err(e); }
        };
      }

      if (key === 'appointments') {
        // 個案自己改期或申請取消，狀態欄仍是「已預約」，只看狀態會以為什麼都沒發生。
        // 這些異動要在同一列講清楚，櫃檯翻歷程時才不會漏掉待處理的取消申請。
        const change = a => [
          a.cancel_requested_at
            ? `${UI.tag('個案申請取消', 'warn')} ${UI.esc(a.cancel_requested_at)}`
              + `${a.cancel_request_reason ? '<br>事由：' + UI.esc(a.cancel_request_reason) : ''}`
            : '',
          a.rescheduled_from
            ? `${UI.tag('已改期', 'ok')} 原 ${UI.esc(a.rescheduled_from)}`
              + `${a.reschedule_count > 1 ? `（共改 ${a.reschedule_count} 次）` : ''}`
            : '',
          a.cancel_reason ? UI.esc(a.cancel_reason) : ''
        ].filter(Boolean).join('<br>');
        // 已從排程刪掉的場次照樣列出來：歷程要留，只是那筆約已經不在排程上了。
        // 兩份資料合在一起依日期排，才讀得出這位個案實際的來往順序。
        const rows = [
          ...c.appointments.map(a => ({ sort: `${a.date} ${a.start_time}`, html: `<tr>
            <td>${a.date}</td><td>${a.start_time}</td>
            <td>${UI.esc(TW.appt_type[a.type] || a.type)}</td><td>${UI.esc(a.counselor_name || '')}</td>
            <td>${stateTag('appt_status', a.status)}</td><td>${UI.fmtMoney(a.fee)}</td>
            <td style="font-size:12.5px">${change(a)}</td></tr>` })),
          // 團體場次：也是這位個案實際來的時間，和一對一的約排在同一條時間軸上看才完整
          ...(c.group_sessions || []).map(s => ({ sort: `${s.date} ${s.start_time}`, html: `<tr>
            <td>${s.date}</td><td>${(s.start_time || '').slice(0, 5)}</td>
            <td>團體<div style="font-size:12px;color:var(--muted)">${UI.esc(s.group_name)}　第 ${s.session_no} 次</div></td>
            <td>${UI.esc(s.counselor_name || '')}</td>
            <td>${s.on_leave ? UI.tag('請假', 'warn')
    : s.status === 'done' ? (s.attended === 0 ? UI.tag('未出席') : UI.tag('已出席', 'ok'))
      : UI.tag('待進行', 'warn')}</td>
            <td style="color:var(--muted)">—</td>
            <td style="font-size:12.5px;color:var(--muted)">
              ${s.room_name ? UI.esc(s.room_name) : ''}${s.leave_reason ? '<br>' + UI.esc(s.leave_reason) : ''}</td></tr>` })),
          ...(c.deleted_appointments || []).map(e => ({ sort: `${e.date} ${e.start_time}`, html: `<tr class="gone">
            <td>${e.date}</td><td>${e.start_time}</td>
            <td style="color:var(--muted)">—</td><td>${UI.esc(e.counselor_name || '')}</td>
            <td>${UI.tag('已從排程刪除', 'warn')}</td><td style="color:var(--muted)">—</td>
            <td style="font-size:12.5px;color:var(--muted)">
              ${UI.esc(e.created_at || '').slice(0, 16)} 由 ${UI.esc(e.actor_name || '所方')} 刪除
              ${e.note ? '<br>' + UI.esc(e.note) : ''}</td></tr>` }))
        ].sort((a, b) => b.sort.localeCompare(a.sort));
        body.innerHTML = `<div class="card">
          ${UI.table(['日期', '時間', '類型', '心理師', '狀態', '費用', '異動／備註'],
    rows.map(r => r.html), '尚無晤談紀錄')}
          ${(c.group_sessions || []).length ? `<div style="font-size:12.5px;color:var(--muted);margin-top:8px">
            「團體」是這位個案參加的團體場次，和一對一的晤談排在同一條時間軸上。
            費用在團體那邊依出席計算，所以這裡不列金額。</div>` : ''}
          ${(c.deleted_appointments || []).length ? `<div style="font-size:12.5px;color:var(--muted);margin-top:8px">
            「已從排程刪除」的是曾經約過、後來整筆從排程移除的場次。
            排程上已經看不到，但歷程保留，才知道這位個案實際來往過幾次。</div>` : ''}</div>`;
      }

      if (key === 'notes') {
        const notes = await GET(`/clients/${c.id}/notes`);
        const signed = notes.filter(n => n.locked).length;
        body.innerHTML = `<div class="card">
          <div class="toolbar" style="margin-top:0">
            <div style="font-size:12.5px;color:var(--muted)">
              每次調閱皆記入稽核軌跡。紀錄簽核後不可修改。督考要紙本時用右邊的列印。</div>
            <div class="spacer"></div>
            <button class="btn small secondary" id="print-all"${signed ? '' : ' disabled'}>列印全部（${signed} 筆已定稿）</button>
          </div>
          ${UI.table(['次數', '日期', '心理師', '風險', '狀態', ''], notes.map(n => `<tr>
            <td>第 ${n.session_no} 次</td><td>${n.date}</td><td>${UI.esc(n.counselor_name || '')}</td>
            <td>${stateTag('risk_flag', n.risk_flag)}</td>
            <td>${n.locked ? UI.tag(n.review_status === 'approved' ? '已覆核定稿' : '已簽核', 'ok')
    : n.review_status === 'pending' ? UI.tag('待督導覆核', 'warn')
      : n.review_status === 'returned' ? UI.tag('退回補正', 'danger') : UI.tag('草稿', 'warn')}</td>
            <td style="white-space:nowrap"><button class="btn tiny secondary" data-n="${n.id}">${n.locked ? '檢視' : n.review_status === 'pending' ? '覆核／檢視' : '編輯'}</button>
              ${n.locked ? `<button class="btn tiny secondary" data-np="${n.id}">列印</button>` : ''}</td></tr>`), '尚無晤談紀錄')}</div>`;
        body.querySelectorAll('[data-n]').forEach(b => {
          b.onclick = () => noteDialog({ id: Number(b.dataset.n), client_id: c.id }, () => tabsRefresh('notes'));
        });
        // 列印開新分頁：伺服器直接吐出可列印的 A4 版面（一筆一頁），督考要幾份就印幾份
        body.querySelectorAll('[data-np]').forEach(b => {
          b.onclick = () => window.open(`/api/notes/${b.dataset.np}/print`, '_blank', 'noopener');
        });
        body.querySelector('#print-all').onclick = () =>
          window.open(`/api/clients/${c.id}/notes/print`, '_blank', 'noopener');
      }

      if (key === 'safety') {
        await safetyPlanTab(c, body, () => tabsRefresh('safety'));
      }

      if (key === 'aftercare') {
        await aftercareTab(c, body, () => tabsRefresh('aftercare'));
      }

      if (key === 'plans') {
        const plans = await GET(`/clients/${c.id}/plans`);
        // 目標進度旁附上量表趨勢，檢視處遇成效時不必再切分頁
        const [ptrend, pscales] = App.can('assessments')
          ? await Promise.all([GET(`/clients/${c.id}/assessment-trend`).catch(() => ({})), GET('/scales').catch(() => ({}))])
          : [{}, {}];
        const trendCards = Object.entries(ptrend).filter(([, rows]) => rows.length > 1)
          .map(([scale, rows]) => `<div class="card"><h3>${scale} 分數變化　${UI.esc(SCALE_NAMES[scale] || '')}</h3>
            ${UI.trendChart(rows, (pscales[scale] && pscales[scale].cuts) || [])}</div>`).join('');
        body.innerHTML = `<div class="toolbar"><div class="spacer"></div><button class="btn small" id="np">新增計畫</button></div>
          ${plans.length ? plans.map(p => `<div class="card"><h3>${p.start_date} 起　${UI.esc(p.approach || '未填取向')}
              ${UI.tag(TW.plan_status[p.status] || p.status, p.status === 'active' ? 'primary' : '')}</h3>
            <div class="detail-grid" style="margin-bottom:10px">
              <div><div class="dg-label">心理師</div>${UI.esc(p.counselor_name || '')}</div>
              <div><div class="dg-label">預計次數</div>${p.planned_sessions || '-'}</div>
              <div><div class="dg-label">預定檢視日</div>${p.review_date || '-'}</div>
            </div>
            <div style="font-size:14px;margin-bottom:10px">${UI.nl2br(p.summary)}</div>
            ${p.goals.map(g => `<div style="margin-bottom:8px">
              <div style="font-size:14px">${UI.esc(g.content)}
                <span style="color:var(--muted);font-size:12.5px">${g.indicator ? '（指標：' + UI.esc(g.indicator) + '）' : ''}</span></div>
              <div style="background:#eef2f5;border-radius:6px;height:9px;margin-top:4px">
                <div style="width:${Math.min(100, g.progress)}%;background:var(--primary);height:9px;border-radius:6px"></div></div>
              <div style="font-size:12px;color:var(--muted)">進度 ${g.progress}%</div></div>`).join('')}
            <button class="btn tiny secondary" data-p="${p.id}" style="margin-top:8px">編輯</button></div>`).join('')
      : '<div class="empty">尚未建立處遇計畫</div>'}
          ${trendCards}`;
        body.querySelector('#np').onclick = () => planDialog(c.id, null, () => tabsRefresh('plans'));
        body.querySelectorAll('[data-p]').forEach(b => {
          b.onclick = () => planDialog(c.id, plans.find(p => p.id === Number(b.dataset.p)), () => tabsRefresh('plans'));
        });
      }

      if (key === 'reports') {
        await renderReportTab(c, body, () => tabsRefresh('reports'));
      }

      if (key === 'assessments') {
        const [trend, scaleDefs] = await Promise.all([
          GET(`/clients/${c.id}/assessment-trend`),
          GET('/scales').catch(() => ({}))
        ]);
        body.innerHTML = `<div class="toolbar">
            <span style="font-size:12.5px;color:var(--muted)">核銷附表1（BSRS-5＋WHO-5 同一張）：</span>
            <button class="btn tiny secondary" data-form="pre">前測</button>
            <button class="btn tiny secondary" data-form="post">後測</button>
            <button class="btn tiny secondary" data-form="">最近一次</button>
            <div class="spacer"></div>
            <button class="btn small secondary" id="assign">指派量表</button>
            <button class="btn small" id="fill">代填量表</button></div>
          ${Object.keys(trend).length ? Object.entries(trend).map(([scale, rows]) => `<div class="card">
            <h3>${scale}　${UI.esc(SCALE_NAMES[scale] || '')}</h3>
            ${UI.trendChart(rows, (scaleDefs[scale] && scaleDefs[scale].cuts) || [])}
            ${rows.length > 1 ? `<div style="font-size:12.5px;color:var(--muted);margin:2px 0 10px">
              虛線為判讀切分點；紅點表示命中危險題。趨勢僅供療效參考，仍須併同臨床評估。</div>` : ''}
            ${UI.table(['日期', '總分', '判讀', '前／後測', '填寫者', ''], rows.slice().reverse().map(r => `<tr>
              <td>${r.date}</td><td><strong>${r.total}</strong></td>
              <td>${r.alert ? UI.tag(r.severity, 'danger') : UI.esc(r.severity)}</td>
              <td>${r.stage === 'pre' ? UI.tag('前測', 'ok') : r.stage === 'post' ? UI.tag('後測', 'ok') : ''}</td>
              <td>${r.filled_by === 'client' ? '個案自填' : '所內登錄'}</td>
              <td><button class="btn tiny secondary" data-ea="${r.id}">修改</button>
                <button class="btn tiny danger" data-da="${r.id}">刪除</button></td></tr>`))}
            ${rows.length > 1 ? `<div style="font-size:13px;color:var(--muted);margin-top:8px">
              首測 ${rows[0].total} 分 → 最近 ${rows[rows.length - 1].total} 分
              （${rows[rows.length - 1].total < rows[0].total ? '下降' : rows[rows.length - 1].total > rows[0].total ? '上升' : '持平'}
              ${Math.abs(rows[rows.length - 1].total - rows[0].total)} 分）</div>` : ''}
          </div>`).join('') : '<div class="empty">尚無量表紀錄</div>'}`;
        body.querySelector('#fill').onclick = () => scaleFillDialog(c.id, () => tabsRefresh('assessments'));
        // 核銷附表1：開新分頁顯示，列印時選「另存為 PDF」即可存檔
        body.querySelectorAll('[data-form]').forEach(b => {
          b.onclick = () => window.open(`/api/clients/${c.id}/scale-form/print?stage=${b.dataset.form}`, '_blank');
        });
        // 日期打錯或要補一句說明時直接改；作答內容不開放修改（改答案分數就對不上，誤填請刪除重登）
        body.querySelectorAll('[data-ea]').forEach(b => {
          b.onclick = async () => {
            const r = await GET(`/assessments/${b.dataset.ea}`);
            UI.modal({
              title: `修改量表紀錄　${r.scale}　${r.total} 分`,
              body: `<div class="form-grid">
                ${UI.input('date', '施測日期', { type: 'date', value: r.date })}
                ${UI.select('stage', '前測／後測', [['', '一般追蹤'], ['pre', '前測（第 1 次）'], ['post', '後測（最後 1 次）']],
    { value: r.stage || '' })}
                ${UI.textarea('note', '備註', { value: r.note || '', rows: 3 })}
                <div class="form-row full" style="font-size:12.5px;color:var(--muted)">
                  標了前測／後測的那一份，列印核銷附表1 時就會自動帶進去。<br>
                  作答內容與分數不可修改；若是填錯人或填錯量表，請刪除後重新登錄。</div>
              </div>`,
              onSubmit: async e => {
                await PUT(`/assessments/${r.id}`, UI.formData(e));
                UI.toast('已修改');
                tabsRefresh('assessments');
              }
            });
          };
        });
        body.querySelectorAll('[data-da]').forEach(b => {
          b.onclick = async () => {
            if (!await UI.confirm('刪除此筆量表結果？（誤填時使用，刪除後不可復原）')) return;
            await DEL(`/assessments/${b.dataset.da}`);
            UI.toast('已刪除');
            tabsRefresh('assessments');
          };
        });
        body.querySelector('#assign').onclick = () => UI.modal({
          title: '指派量表給個案填寫',
          body: `<div class="form-grid">
            ${UI.select('scale', '量表', Object.entries(SCALE_NAMES))}
            ${UI.input('due_date', '填寫期限', { type: 'date', value: UI.addDays(UI.today(), 7) })}
            ${UI.select('stage', '前測／後測', [['', '一般追蹤'], ['pre', '前測（第 1 次）'], ['post', '後測（最後 1 次）']],
    { full: true })}</div>
            <div style="font-size:12.5px;color:var(--muted);margin-top:10px">
              個案登入個案專區後會看到待填提醒。<br>
              這裡選了前測或後測，個案填完就自動標上，核銷列印附表1 時會直接帶進去 ——
              不必讓個案自己判斷這是第幾次。</div>`,
          onSubmit: async e => { await POST('/assessment-tasks', { ...UI.formData(e), client_id: c.id }); UI.toast('已指派'); }
        });
      }

      if (key === 'files') {
        const files = await GET(`/clients/${c.id}/attachments`);
        body.innerHTML = `<div class="toolbar"><div class="spacer"></div>
            <button class="btn small" id="up">上傳附件</button></div>
          <div class="card">${UI.table(['檔名', '類別', '大小', '開放個案端', '上傳者', '上傳時間', ''],
    files.map(f => `<tr>
              <td><a href="#" data-dl="${f.id}"><strong>${UI.esc(f.filename)}</strong></a>
                ${f.note ? '<br><span style="font-size:12px;color:var(--muted)">' + UI.esc(f.note) + '</span>' : ''}</td>
              <td>${UI.esc(f.kind)}</td>
              <td>${UI.fmtSize(f.size)}</td>
              <td>${f.visible_to_client ? UI.tag('已開放', 'ok') : '否'}</td>
              <td>${UI.esc(f.uploader_name || '')}</td>
              <td>${f.created_at.slice(0, 16)}</td>
              <td style="white-space:nowrap">
                ${UI.isPreviewable(f.mime) ? `<button class="btn tiny secondary" data-pv="${f.id}">預覽</button>` : ''}
                <button class="btn tiny secondary" data-ed="${f.id}">編輯</button>
                <button class="btn tiny danger" data-df="${f.id}">刪除</button></td></tr>`),
    '尚無附件')}
            <div style="font-size:12.5px;color:var(--muted);margin-top:8px">
              可存放轉介單、診斷證明、同意書掃描檔與衡鑑報告。單檔上限 20 MB，
              支援 PDF、圖片與 Office 檔。附件屬個案資料，下載行為會記入稽核軌跡。</div></div>`;

        body.querySelector('#up').onclick = () => UI.modal({
          title: '上傳附件',
          body: `<div class="form-grid">
              <div class="form-row full"><label>檔案 *</label>
                <input name="file" type="file" accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.heic,.doc,.docx,.xls,.xlsx,.txt"></div>
              ${UI.select('kind', '類別', (App.meta.attachment_kinds || ['轉介單', '診斷證明', '其他']).map(k => [k, k]))}
              ${UI.input('note', '說明', { full: true })}
              ${UI.checkbox('visible_to_client', '開放個案端下載此檔案', false)}
            </div>`,
          onSubmit: async el2 => {
            const input = el2.querySelector('[name=file]');
            if (!input.files.length) throw new Error('請選擇檔案');
            const fd = new FormData();
            fd.append('file', input.files[0]);
            fd.append('kind', el2.querySelector('[name=kind]').value);
            fd.append('note', el2.querySelector('[name=note]').value);
            fd.append('visible_to_client', el2.querySelector('[name=visible_to_client]').checked ? '1' : '0');
            await POST(`/clients/${c.id}/attachments`, fd);
            UI.toast('已上傳');
            tabsRefresh('files');
          }
        });
        // 下載與預覽都經 API 驗權，故直接開連結而非組 uploads 路徑
        body.querySelectorAll('[data-dl]').forEach(b => {
          b.onclick = e2 => { e2.preventDefault(); window.location.href = `/api/attachments/${b.dataset.dl}/download`; };
        });
        body.querySelectorAll('[data-pv]').forEach(b => {
          b.onclick = () => window.open(`/api/attachments/${b.dataset.pv}/download?inline=1`, '_blank');
        });
        body.querySelectorAll('[data-ed]').forEach(b => {
          const f = files.find(x => x.id === Number(b.dataset.ed));
          b.onclick = () => UI.modal({
            title: '附件資訊',
            body: `<div class="form-grid">
                ${UI.select('kind', '類別', (App.meta.attachment_kinds || ['轉介單', '診斷證明', '其他']).map(k => [k, k]), { value: f.kind })}
                ${UI.input('note', '說明', { value: f.note, full: true })}
                ${UI.checkbox('visible_to_client', '開放個案端下載此檔案', f.visible_to_client)}</div>`,
            onSubmit: async el2 => {
              await PUT(`/attachments/${f.id}`, UI.formData(el2));
              UI.toast('已儲存');
              tabsRefresh('files');
            }
          });
        });
        body.querySelectorAll('[data-df]').forEach(b => {
          b.onclick = async () => {
            const f = files.find(x => x.id === Number(b.dataset.df));
            if (!await UI.confirm(`刪除附件「${f.filename}」？檔案將一併從主機移除，無法復原。`)) return;
            await DEL(`/attachments/${f.id}`);
            UI.toast('已刪除');
            tabsRefresh('files');
          };
        });
      }

      if (key === 'risk') {
        body.innerHTML = `<div class="card">${UI.table(['日期', '類型', '嚴重度', '通報', '狀態', ''],
          c.risk_events.map(r => `<tr><td>${r.date}</td><td>${UI.esc(r.type)}</td>
            <td>${UI.tag(TW.severity[r.severity] || r.severity, r.severity === 'high' ? 'danger' : r.severity === 'medium' ? 'warn' : '')}</td>
            <td>${r.reported ? UI.tag('已通報 ' + UI.esc(r.report_channel), 'ok') : '—'}</td>
            <td>${UI.tag(TW.event_status[r.status], r.status === 'open' ? 'warn' : '')}</td>
            <td><button class="btn tiny secondary" data-r="${r.id}">檢視</button></td></tr>`), '無危機事件紀錄')}</div>`;
        body.querySelectorAll('[data-r]').forEach(b => {
          b.onclick = () => riskDialog(c.risk_events.find(r => r.id === Number(b.dataset.r)), () => App.go('client/' + id));
        });
      }

      if (key === 'consents') {
        const templates = await GET('/consent-templates');
        // 與後端 src/consents.js 同一套規則：有逐案指派就以指派為準，否則年齡分群 + 方案
        const assigned = c.assigned_consents || [];
        const fits = t => {
          if (assigned.length) return assigned.includes(t.key);
          const a = t.audience || '';
          if (a && c.age_group) {
            if (a === 'minor') { if (c.age_group !== 'child' && c.age_group !== 'teen') return false; }
            else if (a !== c.age_group) return false;
          }
          const need = String(t.plan_ids || '').split(',').map(Number).filter(Boolean);
          if (need.length && !need.some(id => (c.plan_ids || []).includes(id))) return false;
          return true;
        };
        // 全部都畫出來，不適用這位個案的先隱藏；勾「顯示全部」就地顯示，不必重新載入整頁
        // 未成年專用的同意書成人看不到，但櫃檯若明確指派了就照指派。
        // 已經簽過的一定要列出來 —— 否則個案滿 18 歲、或範本的適用對象改掉之後，
        // 那份簽好的同意書會整列消失，連列印與補簽都做不到。
        const signedKey = k => c.consents.some(x => x.key === k);
        const list = templates.filter(t => !t.minor_only || c.is_minor || assigned.includes(t.key)
          || signedKey(t.key));
        body.innerHTML = `<div class="card">${UI.table(['同意書', '版本', '狀態', '簽署人', '簽署時間', ''],
          list.map(t => {
            const s = c.consents.find(x => x.key === t.key && x.version === t.version);
            // 已簽過的一律顯示，不因為現在不適用而被藏起來
            const show = fits(t) || !!s;
            return `<tr data-fit="${show ? 1 : 0}"${show ? '' : ' style="display:none"'}>
              <td>${UI.esc(t.title)}${t.required ? ' *' : ''}</td><td>v${t.version}</td>
              <td>${s ? (s.agreed ? UI.tag('已同意', 'ok') : UI.tag('不同意', 'warn')) : UI.tag('未簽署', 'danger')}</td>
              <td>${s ? UI.esc(s.signer_name) + '（' + (TW.signer_role[s.signer_role] || '') + '）' : '-'}</td>
              <td>${s ? UI.esc(s.signed_at) : '-'}
                ${s ? `<br><span style="font-size:12px">${s.staff_signed
    ? `<span style="color:var(--ok)">所方 ${UI.esc(s.staff_name || '')} 已簽</span>`
    : '<span style="color:var(--warn)">所方尚未簽名</span>'}</span>` : ''}</td>
              <td style="white-space:nowrap">
                <button class="btn tiny" data-c="${t.key}" data-minor="${t.minor_only}">${s ? '重新簽署' : '簽署'}</button>
                ${s && !s.staff_signed ? `<button class="btn tiny" data-cs="${s.id}">心理師補簽</button>` : ''}
                ${s ? `<button class="btn tiny secondary" data-cp="${s.id}">列印</button>
                      <button class="btn tiny secondary" data-cw="${s.id}">Word</button>`
    : `<button class="btn tiny secondary" data-bp="${t.key}">列印空白</button>`}</td></tr>`;
          }))}
          <label style="display:block;margin-top:8px;font-size:13px">
            <input type="checkbox" id="allconsents"> 顯示全部同意書（預設只列出${
  assigned.length ? '指派給這位個案' : '適用' + ({ child: '兒童', teen: '青少年', adult: '成人' }[c.age_group] || '這位個案')}的）</label>
          <div style="margin-top:10px"><button class="btn tiny secondary" id="assignconsents">指派同意書…</button>
            <span style="font-size:12.5px;color:var(--muted);margin-left:8px">${assigned.length
    ? `目前指派 ${assigned.length} 張，個案專區只會看到這幾張`
    : '目前依年齡與方案自動判斷；要自己指定就按這裡'}</span></div>
          <div style="font-size:12.5px;color:var(--muted);margin-top:8px">標示 * 為必要同意書；範本內容修改後版本會遞增，需重新簽署。</div></div>`;
        const allBox = body.querySelector('#allconsents');
        if (allBox) {
          allBox.onchange = () => {
            body.querySelectorAll('tr[data-fit="0"]').forEach(tr => {
              tr.style.display = allBox.checked ? '' : 'none';
            });
          };
        }
        // 逐案指派：勾起來的就是這位個案要簽的；全部不勾＝清除指派，回到年齡與方案自動判斷
        body.querySelector('#assignconsents').onclick = () => UI.modal({
          title: '指派同意書給 ' + c.name, wide: true,
          body: `<div style="font-size:13px;color:var(--muted);margin-bottom:10px">
              勾選這位個案需要簽署的同意書。指派後，個案專區的「待簽署同意書」只會列出勾選的這幾張；
              全部取消勾選則回到依年齡與方案自動判斷。</div>
            <div style="display:flex;flex-direction:column;gap:8px">${templates.map(t => `
              <label style="display:flex;gap:8px;align-items:flex-start;font-size:14px">
                <input type="checkbox" class="as-consent" value="${t.key}" style="width:auto;margin-top:3px"${
  (assigned.length ? assigned.includes(t.key) : fits(t) && (!t.minor_only || c.is_minor)) ? ' checked' : ''}>
                <span>${UI.esc(t.title)}${t.required ? ' *' : ''}${
  t.audience || t.plan_ids ? `<br><span style="font-size:12px;color:var(--muted)">自動規則：${
    UI.esc([{ child: '限兒童', teen: '限青少年', minor: '限未成年', adult: '限成人' }[t.audience] || '',
      t.plan_ids ? '限特定方案' : ''].filter(Boolean).join('、'))}</span>` : ''}</span></label>`).join('')}</div>`,
          onSubmit: async e => {
            const keys = [...e.querySelectorAll('.as-consent:checked')].map(i => i.value);
            await PUT(`/clients/${c.id}/consent-assignments`, { keys });
            UI.toast(keys.length ? '已指派' : '已清除指派');
            App.go('client/' + id);
          }
        });
        body.querySelectorAll('[data-c]').forEach(b => {
          b.onclick = () => consentDialog(c.id, b.dataset.c, b.dataset.minor === '1', () => App.go('client/' + id));
        });
        // 紙本流程：未簽的印空白兩聯給個案當場簽，已簽的可印出含簽名的存檔版或匯出 Word
        // 個案自己在專區簽的同意書沒有所方那一欄，這裡補簽 —— 不必請個案重簽一次
        body.querySelectorAll('[data-cs]').forEach(b => {
          b.onclick = () => UI.modal({
            title: '心理師補簽',
            submitText: '補上簽名',
            body: `<div style="font-size:14px;line-height:1.85">
                在這份已簽署的同意書補上<strong>所方的簽名</strong>，個案那一側不會更動、
                也不需要請個案重簽。<br><br>
                ${App.me.has_signature
    ? '會蓋上你存檔的簽名；要改存檔的簽名請到左下「我的簽名檔」。'
    : '你還沒有存檔簽名，請在下方當場簽，或先到左下「我的簽名檔」存一次。'}
              </div>
              ${App.me.has_signature ? `<label style="display:block;margin-top:10px">
                <input type="checkbox" id="resign2" style="width:auto"> 這一份改成當場簽</label>` : ''}
              <div id="spad2"${App.me.has_signature ? ' hidden' : ''}></div>`,
            onOpen: el2 => {
              const box = el2.querySelector('#spad2');
              const mount = () => {
                if (el2._p) return;
                box.innerHTML = `<canvas id="ss2" style="border:1px dashed var(--border);border-radius:8px;
                    height:130px;width:100%;background:#fff;touch-action:none"></canvas>
                  <button class="btn tiny secondary" id="sc2" type="button"
                    style="margin-top:6px">清除簽名</button>`;
                el2._p = UI.signaturePad(el2.querySelector('#ss2'));
                el2.querySelector('#sc2').onclick = () => el2._p.clear();
              };
              if (!App.me.has_signature) mount();
              const re = el2.querySelector('#resign2');
              if (re) re.onchange = e => { box.hidden = !e.target.checked; if (e.target.checked) mount(); };
            },
            onSubmit: async el2 => {
              // 有沒有存檔簽名由伺服器判斷就好。前端的 App.me 是進頁面時讀的，
              // 剛在「我的簽名檔」存完又沒重整的話會停在舊值，照它判斷會把人擋在外面。
              const sig = el2._p && el2._p.drawn() ? el2._p.dataUrl() : '';
              const r = await POST(`/consents/${b.dataset.cs}/staff-sign`, { staff_signature: sig });
              UI.toast(`已補簽（${r.staff_name}）`);
              App.go('client/' + id);
            }
          });
        });
        body.querySelectorAll('[data-bp]').forEach(b => {
          // 從個案頁印空白版時帶上個案，基本資料欄會直接印好，不必手寫
          b.onclick = () => window.open(`/api/consent-templates/${b.dataset.bp}/print?client_id=${c.id}`, '_blank');
        });
        body.querySelectorAll('[data-cp]').forEach(b => {
          b.onclick = () => window.open(`/api/consents/${b.dataset.cp}/print`, '_blank');
        });
        body.querySelectorAll('[data-cw]').forEach(b => {
          b.onclick = () => { location.href = `/api/consents/${b.dataset.cw}/print?format=doc`; };
        });
      }

      if (key === 'billing') {
        body.innerHTML = `<div class="card"><h3>方案</h3>
            ${UI.table(['方案', '總次數', '已用', '剩餘', '金額', '到期', '狀態'], c.packages.map(p => `<tr>
              <td>${UI.esc(p.name)}</td><td>${p.sessions_total}</td><td>${p.sessions_used}</td>
              <td><strong>${p.sessions_total - p.sessions_used}</strong></td><td>${UI.fmtMoney(p.amount)}</td>
              <td>${p.expire_date || '-'}</td><td>${UI.tag(TW.pkg_status[p.status] || p.status, p.status === 'active' ? 'ok' : '')}</td></tr>`), '無方案')}
          </div>
          <div class="card"><h3>收費紀錄</h3>
            ${UI.table(['日期', '項目', '金額', '付款人別', '狀態', '收據號'], c.invoices.map(i => `<tr>
              <td>${i.date}</td><td>${UI.esc(i.item)}</td><td>${UI.fmtMoney(i.amount)}</td>
              <td>${UI.esc(i.payer)}</td><td>${stateTag('inv_status', i.status)}</td>
              <td>${UI.esc(i.receipt_no || '-')}</td></tr>`), '無收費紀錄')}</div>`;
      }

      if (key === 'summary') {
        const s = await GET(`/clients/${c.id}/summary`);
        body.innerHTML = `<div class="card"><h3>結案摘要（可列印）</h3>
          <div style="font-size:14px;line-height:1.9">
            <strong>${UI.esc(s.center_name)}　個案服務摘要</strong><br>
            個案編號：${UI.esc(s.client.code)}（依保密原則，對外文件以編號代替姓名）<br>
            服務期間：${s.first_date || s.client.intake_date || '-'} 至 ${s.last_date || '-'}，共完成 ${s.sessions} 次晤談<br>
            主訴：${UI.esc(s.client.main_issue) || '-'}<br>
            ${s.client.close_date ? `結案日：${s.client.close_date}（${UI.esc(s.client.close_reason)}）<br>` : ''}
          </div>
          ${s.plan ? `<div style="margin-top:12px"><strong>處遇計畫（${UI.esc(s.plan.approach)}）</strong>
            <div style="font-size:14px">${UI.nl2br(s.plan.summary)}</div>
            <ul style="margin:8px 0 0 20px;font-size:14px">${s.plan.goals.map(g =>
          `<li>${UI.esc(g.content)}　達成度 ${g.progress}%</li>`).join('')}</ul></div>` : ''}
          ${s.scales.length ? `<div style="margin-top:12px"><strong>量表變化</strong>
            ${UI.table(['量表', '首測', '末測', '判讀變化'], s.scales.map(x => `<tr><td>${x.scale}</td>
              <td>${x.first_total}（${UI.esc(x.first_severity)}）</td>
              <td>${x.last_total}（${UI.esc(x.last_severity)}）</td>
              <td>${x.last_total < x.first_total ? '改善' : x.last_total > x.first_total ? '惡化' : '持平'}</td></tr>`))}</div>` : ''}
          ${s.risk_events.length ? `<div style="margin-top:12px"><strong>危機事件</strong>
            ${UI.table(['日期', '類型', '嚴重度', '狀態'], s.risk_events.map(r => `<tr><td>${r.date}</td>
              <td>${UI.esc(r.type)}</td><td>${TW.severity[r.severity]}</td><td>${TW.event_status[r.status]}</td></tr>`))}</div>` : ''}
          <button class="btn small secondary" style="margin-top:14px" onclick="window.print()">列印</button></div>`;
      }
    });
    // 分頁內操作完成後重載該分頁
    window.tabsRefresh = k => App.go('client/' + id);
  }
});

// 量表名稱對照（前端顯示用；題目由 /scales 取得）
const SCALE_NAMES = {
  PHQ9: 'PHQ-9 憂鬱症篩檢',
  GAD7: 'GAD-7 廣泛性焦慮',
  BSRS5: 'BSRS-5 心情溫度計',
  PSS10: 'PSS-10 知覺壓力',
  WHO5: 'WHO-5 幸福指標',
  ISI: 'ISI 失眠嚴重度'
};
