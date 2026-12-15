// 團體諮商：團體、成員名單、聚會場次與出席、團體歷程紀錄

function groupDialog(g, onDone) {
  const isNew = !g;
  const d = g || { capacity: 8, sessions_total: 8, fee_per_session: 800, status: 'open', counselor_id: App.me.id };
  UI.modal({
    title: isNew ? '新增團體' : '編輯團體',
    wide: true,
    body: `<div class="form-grid">
      ${UI.input('name', '團體名稱', { value: d.name || '', required: true, full: true })}
      ${UI.select('counselor_id', '帶領者', App.counselorOptions(), { value: d.counselor_id })}
      ${UI.select('co_counselor_id', '協同帶領者', [['', '無']].concat(App.counselorOptions()), { value: d.co_counselor_id || '' })}
      ${UI.select('partner_id', '委辦單位', [['', '無（自辦）']].concat((App.meta.partners || []).map(p => [p.id, p.name])), { value: d.partner_id || '' })}
      ${UI.input('capacity', '人數上限', { type: 'number', value: d.capacity })}
      ${UI.input('sessions_total', '總場次', { type: 'number', value: d.sessions_total })}
      ${UI.input('fee_per_session', '每次費用', { type: 'number', value: d.fee_per_session })}
      ${UI.input('lead_fee', '帶領者報酬', { type: 'number', value: d.lead_fee || 0 })}
      ${UI.select('lead_fee_mode', '帶領者計算方式',
    [['session', '每場固定'], ['head', '每位出席者']], { value: d.lead_fee_mode || 'session' })}
      ${UI.input('co_lead_fee', '協同帶領者報酬', { type: 'number', value: d.co_lead_fee || 0 })}
      ${UI.select('co_lead_fee_mode', '協同帶領者計算方式',
    [['session', '每場固定'], ['head', '每位出席者']], { value: d.co_lead_fee_mode || 'session' })}
      <div class="form-row full" style="font-size:12.5px;color:var(--muted);margin-top:-4px">
        填了金額，這個團體每一場點名結束後就會自動進帶領者與協同帶領者的「我的報酬確認」與當月報酬單。
        兩個人各填各的，可以一個按場、一個按人頭。<br>
        選「<strong>每位出席者</strong>」時，金額會乘以該場<strong>實際出席人數</strong> ——
        例如填 300、五個人到就是 1,500，有一個人請假那場就是 1,200。請假與缺席都不計入。<br>
        團體不套方案費率（方案費率算的是一位個案一次晤談，套到團體會算錯）。</div>
      ${UI.input('start_date', '開始日期', { type: 'date', value: d.start_date || '' })}
      ${UI.input('end_date', '結束日期', { type: 'date', value: d.end_date || '' })}
      ${g ? UI.select('status', '狀態', [['open', '招募中'], ['running', '進行中'], ['done', '已結束']], { value: d.status }) : ''}
      ${UI.textarea('description', '團體簡介與收案條件', { value: d.description || '' })}
    </div>`,
    onSubmit: async el => {
      const data = UI.formData(el);
      if (isNew) await POST('/groups', data); else await PUT(`/groups/${d.id}`, data);
      UI.toast('已儲存');
      onDone && onDone();
    }
  });
}

App.page('groups', {
  title: '團體諮商',
  sub: '團體名單、場次排程與出席；歷程紀錄僅帶領者、督導與管理者可讀',
  help: [
    '按「新增團體」建立團體並設定帶領者與期程，再點「管理」加成員、排場次。',
    '團體歷程紀錄僅帶領者、督導與管理者可讀。',
  ],
  module: 'groups',
  async render(el) {
    const draw = async () => {
      const st = el.querySelector('#st').value;
      const q = el.querySelector('#gq').value.trim();
      let rows = await GET('/groups' + (st ? '?status=' + st : ''));
      if (q) rows = rows.filter(g => (g.name + (g.counselor_name || '') + (g.co_counselor_name || '') + (g.partner_name || '')).includes(q));
      el.querySelector('#list').innerHTML = `<div class="card">${
        UI.table(['團體', '帶領者', '委辦單位', '成員', '場次', '每次費用', '期間', '狀態', ''],
          rows.map(g => `<tr>
            <td><strong>${UI.esc(g.name)}</strong></td>
            <td>${UI.esc(g.counselor_name || '')}${g.co_counselor_name ? '／' + UI.esc(g.co_counselor_name) : ''}</td>
            <td>${UI.esc(g.partner_name || '自辦')}</td>
            <td>${g.member_count}/${g.capacity}</td>
            <td>${g.done_sessions}/${g.sessions_total}</td>
            <td>${UI.fmtMoney(g.fee_per_session)}</td>
            <td>${g.start_date || '-'} ~ ${g.end_date || '-'}</td>
            <td>${UI.tag(TW.group_status[g.status] || g.status, g.status === 'running' ? 'primary' : g.status === 'open' ? 'warn' : '')}</td>
            <td><button class="btn tiny" data-g="${g.id}">管理</button></td></tr>`), '沒有符合條件的團體')}</div>`;
      el.querySelectorAll('[data-g]').forEach(b => { b.onclick = () => App.go('group/' + b.dataset.g); });
    };
    el.innerHTML = `<div class="toolbar">
        <input id="gq" placeholder="搜尋團體／帶領者／委辦單位">
        <select id="st"><option value="">全部狀態</option>${
          Object.entries(TW.group_status).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
        <div class="spacer"></div><button class="btn" id="add">新增團體</button>
      </div><div id="list"></div>`;
    el.querySelector('#add').onclick = () => groupDialog(null, () => App.go('groups'));
    el.querySelector('#gq').oninput = () => { clearTimeout(el._t); el._t = setTimeout(draw, 300); };
    el.querySelector('#st').onchange = draw;
    await draw();
  }
});

App.page('group', {
  title: '團體管理',
  help: [
    '「加入成員」把個案放進團體，「新增場次」排定每一次的時間與空間（會出現在預約排程上）。',
    '場次結束後在該場次登記出席，未出席的成員也一併記錄。',
    '已完成的場次不能刪除。',
  ],
  module: 'groups',
  async render(el, id) {
    if (!id) return App.go('groups');
    const g = await GET(`/groups/${id}`);
    document.querySelector('.page-title').textContent = g.name;
    document.querySelector('.page-sub').textContent =
      `${g.counselor_name || ''}${g.co_counselor_name ? '／' + g.co_counselor_name : ''}　` +
      `${TW.group_status[g.status] || g.status}　成員 ${g.members.filter(m => m.status === 'active').length}/${g.capacity}` +
      (g.can_view_note ? '' : '　（您無此團體的歷程紀錄存取權）');

    el.innerHTML = `<div class="toolbar">
        <button class="btn small secondary" id="edit">編輯團體</button>
        <button class="btn small" id="addm">加入成員</button>
        <button class="btn small secondary" id="adds">新增場次</button>
        <div class="spacer"></div>
        <button class="btn small danger" id="delg">刪除團體</button>
        <a class="btn small secondary" href="#groups">回列表</a>
      </div>
      ${g.description ? `<div class="card"><h3>團體簡介</h3><div style="font-size:14px">${UI.nl2br(g.description)}</div></div>` : ''}
      <div class="card"><h3>成員名單</h3>
        ${UI.table(['個案', '風險', '加入日', '狀態', ''], g.members.map(m => `<tr>
          <td><a href="#client/${m.client_id}">${UI.esc(m.client_name)}（${m.client_code}）</a></td>
          <td>${stateTag('risk_level', m.risk_level)}</td>
          <td>${m.joined_at}</td>
          <td>${m.status === 'active' ? UI.tag('參與中', 'ok') : UI.tag('已退出')}</td>
          <td>${m.status === 'active' ? `<button class="btn tiny danger" data-drop="${m.id}">退出</button>` : ''}</td></tr>`), '尚無成員')}</div>
      <div class="card"><h3>場次</h3>
        ${UI.table(['場次', '日期', '時間', '諮商室', '主題', '出席', '狀態', ''], g.sessions.map(s => `<tr>
          <td>第 ${s.session_no} 次</td><td>${s.date}</td><td>${s.start_time}-${s.end_time}</td>
          <td>${s.room_name ? UI.esc(s.room_name)
    : '<span style="color:var(--warn,#b8860b)">未指定</span>'}</td><td>${UI.esc(s.topic || '-')}</td>
          <td>${s.status === 'done' ? s.present + ' 人' : '-'}${
  (s.leaves || []).length ? `<br><span style="font-size:12px;color:var(--muted)">請假 ${s.leaves.length} 人</span>` : ''}</td>
          <td>${UI.tag(TW.gs_status[s.status] || s.status, s.status === 'done' ? 'ok' : 'warn')}</td>
          <td><button class="btn tiny ${s.status === 'done' ? 'secondary' : ''}" data-s="${s.id}">
            ${s.status === 'done' ? '檢視紀錄' : '點名／紀錄'}</button>
            ${s.status !== 'done' ? `<button class="btn tiny secondary" data-es="${s.id}">修改</button>
            <button class="btn tiny danger" data-ds="${s.id}">刪除</button>` : ''}</td></tr>`), '尚未排定場次')}</div>`;

    el.querySelector('#edit').onclick = () => groupDialog(g, () => App.go('group/' + id));
    el.querySelector('#addm').onclick = async () => {
      const clients = await App.clientOptions(true);
      UI.modal({
        title: '加入成員',
        body: `<div class="form-grid">${UI.select('client_id', '個案', clients, { full: true })}</div>`,
        onSubmit: async e => { await POST(`/groups/${id}/members`, UI.formData(e)); UI.toast('已加入'); App.go('group/' + id); }
      });
    };
    // 新增與修改用同一組欄位：場次要改的就是時間、諮商室與這次誰請假
    const activeMembers = (g.members || []).filter(m => m.status === 'active');
    const sessionForm = (d = {}) => `<div class="form-grid">
        ${UI.input('date', '日期', { type: 'date', value: d.date || UI.today() })}
        ${UI.input('start_time', '開始', { type: 'time', value: d.start_time || '19:00' })}
        ${UI.input('end_time', '結束', { type: 'time', value: d.end_time || '21:00' })}
        ${UI.select('room_id', '諮商室', App.roomOptions(), { value: d.room_id || '' })}
        ${UI.inputList('topic', '主題', App.meta.group_topics || [], { value: d.topic || '', full: true })}
        <div class="form-row full" style="font-size:12.5px;color:var(--muted)">
          選了諮商室，預約排程的週檢視就會標出這個團體用哪一間，櫃檯排一對一時才知道那個時段這間已經被占走。
          同時段撞到其他預約或團體會直接擋下。</div>
        <div class="form-row full"><label>這一次請假的成員（不會收到通知）</label>
          <div class="leave-box">${activeMembers.map(m => `<label class="check-item" style="cursor:pointer">
            <input type="checkbox" class="lv" data-c="${m.client_id}"${(d.leaves || []).includes(m.client_id) ? ' checked' : ''}>
            <span class="ci-text">${UI.esc(m.client_name)}（${UI.esc(m.client_code)}）</span></label>`).join('')
    || '<div class="empty">此團體尚無成員</div>'}</div>
          <div style="font-size:12.5px;color:var(--muted);margin-top:4px">
            勾起來的人這一場不會收到「課程排定」與提醒，點名時也預設為未出席（不會誤開收費單）。
            只影響這一場，下一場照常通知。</div></div>
      </div>`;
    // 勾選狀態不是一般表單欄位，UI.formData 收不到，送出前自己撈一次
    const leaveIds = box => [...box.querySelectorAll('.lv')].filter(c => c.checked).map(c => Number(c.dataset.c));
    el.querySelector('#adds').onclick = () => UI.modal({
      title: '新增場次',
      body: sessionForm(),
      onSubmit: async e => {
        await POST(`/groups/${id}/sessions`, { ...UI.formData(e), leave_client_ids: leaveIds(e) });
        UI.toast('已新增'); App.go('group/' + id);
      }
    });
    el.querySelectorAll('[data-es]').forEach(b => {
      b.onclick = () => {
        const s = g.sessions.find(x => String(x.id) === b.dataset.es);
        UI.modal({
          title: `修改第 ${s.session_no} 次場次`,
          body: sessionForm(s),
          onSubmit: async e => {
            await PUT(`/group-sessions/${s.id}`, { ...UI.formData(e), leave_client_ids: leaveIds(e) });
            UI.toast('已修改'); App.go('group/' + id);
          }
        });
      };
    });
    el.querySelector('#delg').onclick = async () => {
      if (!await UI.confirm(`確定刪除團體「${g.name}」？成員名單與未進行的場次會一併移除。`)) return;
      try { await DEL(`/groups/${id}`); UI.toast('已刪除'); App.go('groups'); } catch (e) { UI.err(e); }
    };
    el.querySelectorAll('[data-drop]').forEach(b => {
      b.onclick = async () => {
        if (!await UI.confirm('將此成員標記為已退出？')) return;
        await PUT(`/group-members/${b.dataset.drop}`, { status: 'dropped' });
        App.go('group/' + id);
      };
    });
    el.querySelectorAll('[data-ds]').forEach(b => {
      b.onclick = async () => {
        if (!await UI.confirm('刪除此場次？')) return;
        try { await DEL(`/group-sessions/${b.dataset.ds}`); App.go('group/' + id); } catch (e) { UI.err(e); }
      };
    });
    el.querySelectorAll('[data-s]').forEach(b => {
      b.onclick = async () => {
        const s = await GET(`/group-sessions/${b.dataset.s}`);
        // 已完成的場次預設唯讀，但助理按錯、或當天其實有人沒來，一定要改得回來。
        // 按「修改點名」才解鎖，避免只是進來看紀錄時誤觸勾選框。
        const open = (edit = false) => {
          const locked = s.status === 'done' && !edit;
          UI.modal({
            title: `第 ${s.session_no} 次　${s.date}${s.status === 'done' ? '（已完成）' : ''}`,
            wide: true,
            hideFooter: locked,
            submitText: s.status === 'done' ? '存檔並更新收費' : '完成場次並存檔',
            body: `<div class="form-grid">
              ${locked
    ? `<div class="form-row full"><label>主題</label><div>${UI.esc(s.topic || '—')}</div></div>`
    : UI.inputList('topic', '主題', App.meta.group_topics || [], { value: s.topic, full: true })}
            </div>
            <div class="form-row full" style="margin-top:10px"><label>出席點名</label>
              <div>${s.attendance.map(a => `<label class="check-item"${locked ? '' : ' style="cursor:pointer"'}>
                <input type="checkbox" class="att" data-c="${a.client_id}"${a.attended ? ' checked' : ''}${locked ? ' disabled' : ''}>
                <span class="ci-text">${UI.esc(a.client_name)}（${a.client_code}）${
  a.on_leave ? '<span class="state-tag">請假</span>' : ''}</span></label>`).join('')
    || '<div class="empty">此團體尚無成員</div>'}</div></div>
            ${locked ? '' : `<div class="form-row full"><label>這一次請假（不送通知、預設未出席）</label>
              <div class="leave-box">${s.attendance.map(a => `<label class="check-item" style="cursor:pointer">
                <input type="checkbox" class="lv2" data-c="${a.client_id}"${a.on_leave ? ' checked' : ''}>
                <span class="ci-text">${UI.esc(a.client_name)}</span></label>`).join('')}</div></div>`}
            ${s.can_view_note
    ? (locked
      ? `<div class="form-row full"><label>團體歷程紀錄</label>
                  <div style="white-space:pre-wrap;font-size:14px;padding:10px;background:#f7f9fa;border-radius:8px">${UI.esc(s.process_note || '—')}</div></div>`
      : UI.textarea('process_note', '團體歷程紀錄（成員互動、主題進展、需追蹤事項）', { value: s.process_note, rows: 6 }))
    : '<div style="font-size:13px;color:var(--muted);margin-top:10px">您無此團體的歷程紀錄存取權。</div>'}
            ${locked
    ? `<div class="toolbar" style="margin-top:12px">
                <button class="btn small secondary" id="reopen" type="button">修改點名</button>
                <span style="font-size:12.5px;color:var(--muted);margin-left:8px">
                  點錯了、或當天有人沒來都可以改。改成未出席會一併取消那筆還沒收款的收費單。</span></div>`
    : `<div style="font-size:12.5px;color:var(--muted);margin-top:10px">${s.status === 'done'
      ? '存檔後會重新對帳：新勾的人補開收費單，取消勾選的人若收費單尚未收款就一併取消。已經收過錢的不會自動退，系統會提醒你去辦退費。'
      : '完成後將依團體收費為出席者產生收費單（合作單位付費之個案不另開單）。'}</div>`}`,
            onOpen: (el2, close) => {
              const r = el2.querySelector('#reopen');
              if (r) r.onclick = () => { close(); open(true); };
            },
            onSubmit: async el2 => {
              const attendance = [...el2.querySelectorAll('.att')].map(c => ({ client_id: Number(c.dataset.c), attended: c.checked }));
              const leave_client_ids = [...el2.querySelectorAll('.lv2')].filter(c => c.checked).map(c => Number(c.dataset.c));
              const out = await POST(`/group-sessions/${s.id}/complete`,
                { ...UI.formData(el2), attendance, leave_client_ids });
              // 已收款的收費單系統不會自己退，一定要讓櫃檯看到名單，否則帳面上有人付了沒來的課
              if ((out.paid_kept || []).length) {
                await UI.confirm('這幾位已經收過款，收費單沒有自動取消，請到收費管理辦理退費：\n'
                  + out.paid_kept.map(x => `${x.client_name}（${x.client_code}）${UI.fmtMoney(x.amount)}`).join('\n'));
              } else {
                UI.toast(out.reopened ? '已更新點名與收費' : '已完成');
              }
              App.go('group/' + id);
            }
          });
        };
        open();
      };
    });
  }
});
