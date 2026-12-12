/**
 * 单文件自包含 HTML 闭环验收报告生成器 + 增量落盘工具（零第三方依赖）
 *
 * 核心设计原则（对齐 ADR-07）：
 *   1. 文案出处分离：前置条件 / 执行步骤 / 预期结果严格保留用例库原文；实际结果仅来自真实执行。
 *   2. 四态防“假绿”分类：
 *        - PASS          通过（核心断言全部验证通过）
 *        - FAIL_LOCATOR  文案/定位偏差（仅控件微调，非业务缺陷）
 *        - FIX_CASE      疑似用例幻觉/过时（需退回修订用例，严禁改绿）
 *        - SUSPECT_BUG   疑似系统缺陷（脚本标 test.fixme()，需人工/开发确认）
 *      同时兼容旧版 pass / warn / fail 状态值自动映射。
 *   3. 截图 Base64 内嵌：单文件离线双击可看，无外部 CDN 依赖。
 *   4. 增量落盘（原子写）：每条用例跑完即时写入 results_<runId>.json，中断不丢进度。
 */
import fs from 'node:fs';
import path from 'node:path';
import { esc, nowStr, dateStr } from './utils.mjs';

const VERDICT_META = {
  PASS: { label: '通过', cls: 'badge-pass', isPass: true },
  FAIL_LOCATOR: { label: '定位/文案偏差', cls: 'badge-warn', isPass: false },
  FIX_CASE: { label: '疑似用例幻觉', cls: 'badge-case', isPass: false },
  SUSPECT_BUG: { label: '疑似系统缺陷', cls: 'badge-bug', isPass: false },
  WARN: { label: '待核验/有差异', cls: 'badge-warn', isPass: false },
};

/** 归一化执行判定状态（兼容四态与旧版 pass/warn/fail） */
export function normalizeVerdict(status) {
  const s = String(status || '').trim().toUpperCase();
  if (s === 'PASS' || s === 'PASSED') return 'PASS';
  if (s === 'FAIL_LOCATOR' || s === 'LOCATOR') return 'FAIL_LOCATOR';
  if (s === 'FIX_CASE' || s === 'CASE_HALLUCINATION') return 'FIX_CASE';
  if (s === 'SUSPECT_BUG' || s === 'BUG' || s === 'FAIL' || s === 'FAILED') return 'SUSPECT_BUG';
  return 'WARN';
}

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function inlineImageAsDataUri(imgPath, baseDirs = []) {
  if (!imgPath) return '';
  if (String(imgPath).startsWith('data:image/')) return imgPath;
  const candidates = path.isAbsolute(imgPath)
    ? [imgPath]
    : baseDirs.map((d) => path.resolve(d, imgPath));
  for (const abs of candidates) {
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const ext = path.extname(abs).toLowerCase();
      const mime = MIME_BY_EXT[ext] || 'image/png';
      return `data:${mime};base64,${fs.readFileSync(abs).toString('base64')}`;
    }
  }
  return '';
}

const CSS = `
:root{--primary:#1d4ed8;--pass:#15803d;--bug:#dc2626;--warn:#b45309;--case:#7c3aed;--bg:#f8fafc;--card:#fff;--border:#e2e8f0;--text:#0f172a;--muted:#64748b;}
*{margin:0;padding:0;box-sizing:border-box;}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;background:var(--bg);color:var(--text);line-height:1.6;}
.container{max-width:1120px;margin:0 auto;padding:24px;}
.header{background:linear-gradient(135deg,#1e3a8a,#2563eb);color:#fff;padding:28px 32px;border-radius:12px;margin-bottom:20px;}
.header h1{font-size:22px;margin-bottom:8px;}
.header .meta{display:flex;gap:18px;font-size:13px;opacity:.95;flex-wrap:wrap;}
.summary{display:grid;grid-template-columns:repeat(6,1fr);gap:12px;margin-bottom:20px;}
.summary-card{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:16px 10px;text-align:center;}
.summary-card .num{font-size:28px;font-weight:700;}
.summary-card .label{font-size:12px;color:var(--muted);margin-top:4px;}
.c-total .num{color:var(--primary);}.c-pass .num{color:var(--pass);}.c-bug .num{color:var(--bug);}.c-case .num{color:var(--case);}.c-warn .num{color:var(--warn);}
.panel{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:20px;margin-bottom:20px;}
.panel h3{font-size:14px;color:var(--muted);margin-bottom:12px;}
.env-table{width:100%;font-size:13px;border-collapse:collapse;}
.env-table td{padding:5px 0;vertical-align:top;}
.env-table td:first-child{width:140px;color:var(--muted);}
.diff-list{padding-left:20px;font-size:13px;margin:8px 0 12px;}
.diff-list li{margin:4px 0;}
.toolbar{display:flex;justify-content:space-between;align-items:center;padding:14px 20px;border-bottom:1px solid var(--border);flex-wrap:wrap;gap:10px;}
.toolbar-title{font-size:15px;font-weight:600;}
.filter-group{display:flex;gap:8px;flex-wrap:wrap;}
.btn{border:1px solid var(--border);background:#fff;color:var(--text);padding:4px 12px;border-radius:6px;font-size:12px;cursor:pointer;}
.btn.active{background:var(--primary);color:#fff;border-color:var(--primary);}
.section{background:var(--card);border:1px solid var(--border);border-radius:10px;overflow:hidden;margin-bottom:20px;}
.test-case{border-bottom:1px solid var(--border);}
.test-case:last-child{border-bottom:none;}
.test-case.is-fail{border-left:5px solid var(--bug);}
.test-case.is-warn{border-left:5px solid var(--warn);}
.test-case.is-case{border-left:5px solid var(--case);}
.test-case-header{padding:13px 20px;display:flex;justify-content:space-between;align-items:center;cursor:pointer;gap:10px;flex-wrap:wrap;}
.test-case-header:hover{background:#f8fafc;}
.test-case-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.test-case-id{font-size:12px;color:var(--muted);font-family:monospace;}
.test-case-name{font-size:14px;font-weight:500;}
.test-case-body{padding:0 20px 16px;display:none;}
.test-case-body.open{display:block;}
.test-row{display:flex;padding:7px 0;border-bottom:1px dashed #f1f5f9;}
.test-row:last-child{border-bottom:none;}
.test-row .label{width:100px;font-weight:600;color:var(--muted);flex-shrink:0;font-size:13px;}
.test-row .value{font-size:13px;flex:1;word-break:break-word;}
.test-row .value pre{background:#f8fafc;padding:8px 10px;border-radius:6px;font-size:12px;overflow-x:auto;border:1px solid var(--border);white-space:pre-wrap;font-family:inherit;}
.badge{display:inline-block;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600;}
.badge-pass{background:#dcfce7;color:#166534;}
.badge-bug{background:#fee2e2;color:#991b1b;border:1px solid #fca5a5;}
.badge-warn{background:#fef3c7;color:#92400e;border:1px solid #fcd34d;}
.badge-case{background:#ede9fe;color:#5b21b6;border:1px solid #c4b5fd;}
.badge-p0{background:#fee2e2;color:#991b1b;}.badge-p1{background:#dbeafe;color:#1e40af;}.badge-p2{background:#e0e7ff;color:#4338ca;}.badge-p3{background:#f1f5f9;color:#475569;}
.badge-meta{background:#f1f5f9;color:#334155;}
.shot-wrap{padding:12px 0;text-align:center;}
.evidence-img{max-width:100%;border:1px solid var(--border);border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,.08);}
.evidence-img.img-fail{border:3px solid var(--bug);}
.shot-caption{font-size:12px;color:var(--muted);margin-top:6px;}
.note-box{background:#f8fafc;border-left:4px solid var(--primary);padding:10px 12px;border-radius:6px;font-size:12px;color:#334155;margin-top:8px;}
.footer{text-align:center;color:var(--muted);font-size:12px;padding:12px;}
@media(max-width:900px){.summary{grid-template-columns:repeat(3,1fr);}.test-row{flex-direction:column;}.test-row .label{width:100%;margin-bottom:4px;}}
`;

const prioCls = (p) => ({ P0: 'p0', P1: 'p1', P2: 'p2', P3: 'p3' }[String(p).toUpperCase()] || 'p3');

function formatSteps(steps) {
  if (!Array.isArray(steps)) return esc(steps || '');
  return steps.map((s, i) => `#${i + 1}. ${esc(s)}`).join('\n');
}

/**
 * 原子增量写盘：每条用例跑完调用一次，防止长跑中途断网或环境崩溃丢数据。
 * 先写临时文件再 rename，避免写入一半中断导致 JSON 损坏。
 */
export function writeIncrementalResults(jsonPath, payload, { partial = true } = {}) {
  const abs = path.resolve(jsonPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const results = payload.results || [];
  const counts = countVerdicts(results);
  const out = {
    ...payload,
    summary: {
      ...(payload.summary || {}),
      updatedAt: nowStr(),
      total: results.length,
      ...counts,
      partial,
    },
  };
  const tmp = `${abs}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8');
  fs.renameSync(tmp, abs);
  return abs;
}

export function countVerdicts(results = []) {
  const counts = { pass: 0, failLocator: 0, fixCase: 0, suspectBug: 0, warn: 0, nonPass: 0 };
  for (const r of results) {
    const v = normalizeVerdict(r.verdict || r.status);
    if (v === 'PASS') counts.pass++;
    else {
      counts.nonPass++;
      if (v === 'FAIL_LOCATOR') counts.failLocator++;
      else if (v === 'FIX_CASE') counts.fixCase++;
      else if (v === 'SUSPECT_BUG') counts.suspectBug++;
      else counts.warn++;
    }
  }
  return counts;
}

/**
 * 渲染单文件自包含 HTML 测试验收报告
 * @param {object} payload { summary, results, profile? }
 * @param {object} [opts]  { outPath, title, evidenceBaseDir, conclusionNotes }
 */
export function renderReport(payload, opts = {}) {
  const { summary = {}, results = [], profile = {} } = payload || {};
  const baseDirs = [opts.evidenceBaseDir, process.cwd()].filter(Boolean);
  const counts = countVerdicts(results);
  const total = results.length;
  let embeddedImages = 0;

  const caseBlocks = results
    .map((r, idx) => {
      const verdict = normalizeVerdict(r.verdict || r.status);
      const meta = VERDICT_META[verdict] || VERDICT_META.WARN;
      const rowCls =
        verdict === 'PASS'
          ? ''
          : verdict === 'SUSPECT_BUG'
            ? 'is-fail'
            : verdict === 'FIX_CASE'
              ? 'is-case'
              : 'is-warn';

      const shots = Array.isArray(r.shots) ? r.shots : r.shot ? [r.shot] : [];
      const shotHtml = shots
        .map((s) => {
          const uri = inlineImageAsDataUri(s, baseDirs);
          if (!uri) return '';
          embeddedImages++;
          return `<div class="shot-wrap"><img class="evidence-img ${meta.isPass ? '' : 'img-fail'}" src="${uri}" alt="${esc(r.id || idx + 1)}"><div class="shot-caption">${esc(r.id || '')} ${esc(r.label || '')} 实测现场截图（${esc(meta.label)}）</div></div>`;
        })
        .filter(Boolean)
        .join('');

      const durationBadge = r.durationMs ? `<span class="badge badge-meta">${(r.durationMs / 1000).toFixed(1)}s</span>` : '';
      const labelBadge = r.label ? `<span class="badge badge-meta">目标:${esc(r.label)}</span>` : '';

      return `
      <div class="test-case ${rowCls}" data-verdict="${verdict}">
        <div class="test-case-header" onclick="this.nextElementSibling.classList.toggle('open')">
          <div class="test-case-title">
            <span class="test-case-id">${esc(r.id || r.short || String(idx + 1).padStart(3, '0'))}</span>
            <span class="test-case-name">${esc(r.name || '')}</span>
            <span class="badge badge-${prioCls(r.priority)}">${esc(r.priority || 'P2')}</span>
            ${r.type ? `<span class="badge badge-meta">${esc(r.type)}</span>` : ''}
            ${labelBadge}${durationBadge}
          </div>
          <span class="badge ${meta.cls}">${esc(meta.label)}</span>
        </div>
        <div class="test-case-body">
          ${r.pre ? `<div class="test-row"><div class="label">前置条件</div><div class="value">${esc(r.pre)}</div></div>` : ''}
          ${r.steps && r.steps.length ? `<div class="test-row"><div class="label">执行步骤</div><div class="value"><pre>${formatSteps(r.steps)}</pre></div></div>` : ''}
          ${r.exp ? `<div class="test-row"><div class="label">预期结果</div><div class="value"><pre>${esc(r.exp)}</pre></div></div>` : ''}
          <div class="test-row"><div class="label">实际结果</div><div class="value"><pre>${esc(r.detail || '')}</pre></div></div>
          ${r.failReason ? `<div class="test-row"><div class="label">差异归因</div><div class="value"><strong>${esc(r.failReason)}</strong></div></div>` : ''}
          ${r.suggestion ? `<div class="test-row"><div class="label">处理建议</div><div class="value"><div class="note-box">${esc(r.suggestion)}</div></div></div>` : ''}
          ${shotHtml || '<div class="note-box">本次未附带截图证据</div>'}
        </div>
      </div>`;
    })
    .join('\n');

  const nonPassItems = results.filter((r) => normalizeVerdict(r.verdict || r.status) !== 'PASS');
  const diffHtml = nonPassItems.length
    ? `<ul class="diff-list">${nonPassItems
        .map((r) => {
          const v = normalizeVerdict(r.verdict || r.status);
          const m = VERDICT_META[v] || VERDICT_META.WARN;
          return `<li><span class="badge ${m.cls}">${esc(m.label)}</span> <strong>${esc(r.id || '')} ${esc(r.name || '')}</strong> — ${esc(r.failReason || String(r.detail || '').slice(0, 120))}</li>`;
        })
        .join('')}</ul>`
    : '<p style="font-size:13px;color:var(--pass);">本轮全部通过，无差异项。</p>';

  const env = summary.env || {};
  const title = opts.title || profile.name || 'Web 自动化测试闭环报告';
  const startT = summary.startedAt || nowStr();
  const endT = summary.finishedAt || nowStr();
  const notes = opts.conclusionNotes || [
    '文案出处分离：前置条件、执行步骤、预期结果严格取自用例原文，实际结果与截图来自真实浏览器执行。',
    '严防“假绿”：核心业务断言绝不自动降级；差异项按「定位偏差 / 疑似用例幻觉 / 疑似系统缺陷 / 待核验」分流，须人工复核后定性。',
  ];

  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${esc(title)}</title><style>${CSS}</style></head><body><div class="container">
  <div class="header">
    <h1>${esc(title)}</h1>
    <div class="meta">
      <span>模块: ${esc(profile.name || summary.profileName || '-')}</span>
      <span>批次: ${esc(summary.runId || '-')}</span>
      <span>开始: ${esc(startT)}</span>
      <span>结束: ${esc(endT)}</span>
    </div>
  </div>
  <div class="summary">
    <div class="summary-card c-total"><div class="num">${total}</div><div class="label">总计用例</div></div>
    <div class="summary-card c-pass"><div class="num">${counts.pass}</div><div class="label">通过 (PASS)</div></div>
    <div class="summary-card c-bug"><div class="num">${counts.suspectBug}</div><div class="label">疑似系统缺陷</div></div>
    <div class="summary-card c-case"><div class="num">${counts.fixCase}</div><div class="label">疑似用例幻觉</div></div>
    <div class="summary-card c-warn"><div class="num">${counts.failLocator + counts.warn}</div><div class="label">定位偏差/待核验</div></div>
    <div class="summary-card"><div class="num">${embeddedImages}</div><div class="label">内嵌截图</div></div>
  </div>
  <div class="panel">
    <h3>执行环境信息</h3>
    <table class="env-table">
      <tr><td>被测环境</td><td>${esc(env.baseURL || '-')}</td></tr>
      <tr><td>页面路由</td><td>${esc(env.route || '-')}</td></tr>
      <tr><td>执行模式</td><td>${esc(env.mode || 'Playwright 真实浏览器执行')}</td></tr>
      <tr><td>用例范围</td><td>${esc(summary.range || `${total} 条`)}</td></tr>
    </table>
  </div>
  <div class="panel">
    <h3>差异汇总与口径说明</h3>
    ${diffHtml}
    <div class="note-box">${notes.map((n) => `<div>• ${esc(n)}</div>`).join('')}</div>
  </div>
  <div class="section">
    <div class="toolbar">
      <div class="toolbar-title">测试用例明细（${total} 条）</div>
      <div class="filter-group">
        <button class="btn active" onclick="filterCases('ALL', this)">全部 (${total})</button>
        <button class="btn" onclick="filterCases('NON_PASS', this)">仅看差异/缺陷 (${counts.nonPass})</button>
        <button class="btn" onclick="filterCases('PASS', this)">仅看通过 (${counts.pass})</button>
        <button class="btn" onclick="toggleAll(true)">全部展开</button>
        <button class="btn" onclick="toggleAll(false)">全部收起</button>
      </div>
    </div>
    ${caseBlocks}
  </div>
  <div class="footer">单文件离线验收报告 · 生成于 ${esc(nowStr())}</div>
</div>
<script>
function filterCases(mode, btn){
  document.querySelectorAll('.filter-group .btn').forEach(function(b){ if(b.onclick && String(b.onclick).indexOf('filterCases')>-1) b.classList.remove('active'); });
  if(btn) btn.classList.add('active');
  document.querySelectorAll('.test-case').forEach(function(el){
    var v = el.getAttribute('data-verdict');
    var show = mode === 'ALL' || (mode === 'PASS' && v === 'PASS') || (mode === 'NON_PASS' && v !== 'PASS');
    el.style.display = show ? '' : 'none';
  });
}
function toggleAll(open){
  document.querySelectorAll('.test-case-body').forEach(function(el){ el.classList.toggle('open', open); });
}
</script>
</body></html>`;

  const outPath = opts.outPath
    ? path.resolve(opts.outPath)
    : path.resolve('reports', `automation-report_${dateStr()}.html`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, html, 'utf8');

  return {
    outPath,
    sizeBytes: Buffer.byteLength(html, 'utf8'),
    embeddedImages,
    counts,
    total,
  };
}
