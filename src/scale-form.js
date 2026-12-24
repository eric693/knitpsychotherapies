// 補助方案核銷用的「附表1」：簡式健康量表（BSRS-5）＋幸福指標量表（WHO-5）同一頁，
// 版面比照主管機關發的那張表 —— 核銷要附的就是那張，自己重排一份對方不收。
//
// 列印即可另存 PDF（瀏覽器內建），所以不帶 PDF 套件；與同意書、報酬單同一套做法。
const { SCALES } = require('./scales');
const { getSetting } = require('./db');

const esc = v => String(v === null || v === undefined ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// 表上的選項由高分排到低分（4→0），與紙本一致；系統內部存的是題目的得分
const BSRS_COLS = [['4', '非常厲害'], ['3', '厲害'], ['2', '中等程度'], ['1', '輕微'], ['0', '完全沒有']];
const WHO_COLS = [['5', '全部的時間'], ['4', '大部分的時間'], ['3', '一半以上的時間'],
  ['2', '少於一半的時間'], ['1', '有時候'], ['0', '從來沒有']];

// 勾選框：有作答就在對應的格子打勾，沒作答就是空白表
function box(value, answer) {
  const on = answer !== null && answer !== undefined && String(answer) === String(value);
  return `<span class="bx${on ? ' on' : ''}">${on ? '✓' : ''}</span>${value}`;
}

function table(cols, items, answers, numbered) {
  const head = `<tr><th class="q">${numbered ? '<span class="no"></span>在過去的兩週內' : ''}</th>`
    + cols.map(([, label]) => `<th>${esc(label)}</th>`).join('') + '</tr>';
  const body = items.map((text, i) => {
    const a = answers ? answers[i] : null;
    return `<tr><td class="q">${numbered ? `<span class="no">${i + 1}</span>` : ''}${esc(text)}</td>`
      + cols.map(([v]) => `<td class="c">${box(v, a)}</td>`).join('') + '</tr>';
  }).join('');
  return `<table>${head}${body}</table>`;
}

// stage：pre 前測（第 1 次）／post 後測（最後 1 次）／空白則兩個都不勾
function scaleFormHtml({ client = {}, bsrs = null, who = null, stage = '', forWord = false }) {
  const b = SCALES.BSRS5, w = SCALES.WHO5;
  // 紙本的附加題排在第六列，系統內部也是第六題，順序一致
  const bsrsItems = ['睡眠困難，譬如難以入睡、易醒或早醒', '感覺緊張不安', '覺得容易苦惱或動怒',
    '感覺憂鬱、心情低落', '覺得比不上別人', '☆附加題、有自殺的想法'];
  const bAns = bsrs ? bsrs.answers : null;
  const wAns = who ? who.answers : null;
  const whoTotal = who ? who.total : '';
  const mark = s => `<span class="bx${stage === s ? ' on' : ''}">${stage === s ? '✓' : ''}</span>`;
  const center = getSetting('center_name', '');

  return `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<title>附表1 簡式健康量表及幸福指標量表</title>
<style>
  @page { size: A4; margin: 14mm 16mm; }
  body { font-family: "Times New Roman", "標楷體", DFKai-sb, serif; font-size: 13px; color: #000; }
  .top { display: flex; justify-content: space-between; align-items: flex-start; }
  .stage { font-size: 12.5px; line-height: 1.9; white-space: nowrap; }
  h1 { font-size: 19px; text-align: center; margin: 2px 0 10px; letter-spacing: 2px; }
  h2 { font-size: 18px; text-align: center; margin: 18px 0 10px; letter-spacing: 2px; }
  .intro { line-height: 1.9; margin-bottom: 8px; text-align: justify; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border: 1px solid #000; padding: 6px 4px; text-align: center; font-size: 12.5px; }
  th { font-weight: normal; }
  td.q, th.q { text-align: left; width: 31%; padding-left: 6px; line-height: 1.6; }
  .no { display: inline-block; width: 16px; }
  .bx { display: inline-block; width: 12px; height: 12px; border: 1px solid #000;
        margin-right: 3px; vertical-align: -1px; line-height: 11px; font-size: 11px; }
  .bx.on { font-weight: bold; }
  .note { font-size: 11.5px; line-height: 1.7; margin-top: 4px; }
  .sum td { height: 26px; }
  .who-head th.q { width: 31%; }
  .meta { margin: 10px 0 0; font-size: 12.5px; line-height: 1.9; }
  .meta span { margin-right: 18px; }
  @media print { .noprint { display: none; } }
  .noprint { margin-top: 16px; }
  .btn { font-size: 14px; padding: 7px 16px; cursor: pointer; }
</style></head><body>
  <div class="top">
    <div>附表1</div>
    <div class="stage">${mark('pre')}前測(第 1 次)<br>${mark('post')}後測(最後 1 次)</div>
  </div>
  <h1>簡式健康量表（BSRS-5）</h1>
  <div class="intro">${esc(b.intro ? '' : '')}下列所舉的問題是為協助您瞭解您的身心適應狀況，請您仔細回想<strong>在最近一星期中(包括今天)</strong>，這些問題使您感到困擾或苦惱的程度，然後勾選一個您認為最能代表您感覺的答案。</div>
  ${table(BSRS_COLS, bsrsItems, bAns, false)}
  <div class="note">說明：前五題總分大於 15 分或附加題分數大於 2 分以上者，服務機構應協助轉介至合作醫療機構尋求精神醫療專業諮詢。
    ${bsrs ? `<br><strong>本次前五題總分：${esc(bsrs.total)} 分　${esc(bsrs.severity || '')}</strong>` : ''}</div>

  <h2>幸福指標量表（WHO-5）</h2>
  <div class="intro">請針對以下五個句子，選出在過去兩週中最接近您的感受。請注意數字越高代表愈幸福。例如：如果在過去兩週內，有一半以上的時間，您感到愉悅且很有精神，請在右上角數字 3 的格子中打勾。</div>
  ${table(WHO_COLS, w.items, wAns, true)}
  <table><tr class="sum"><td class="q" style="text-align:center">總分</td>
    <td colspan="${WHO_COLS.length}">${whoTotal === '' ? '' : `<strong>${esc(whoTotal)}</strong>`}</td></tr></table>

  <div class="meta">
    <span>機構：${esc(center)}</span>
    <span>個案：${esc(client.name || '')}${client.code ? `（${esc(client.code)}）` : ''}</span>
    <span>填寫日期：${esc((bsrs && bsrs.date) || (who && who.date) || '')}</span>
  </div>
  ${forWord ? '' : `<div class="noprint"><button class="btn" onclick="window.print()">列印／另存 PDF</button>
    <span style="font-size:12.5px;color:#555;margin-left:8px">
      列印視窗的「目的地」選「另存為 PDF」就會存成 PDF 檔。</span></div>`}
</body></html>`;
}

module.exports = { scaleFormHtml };
