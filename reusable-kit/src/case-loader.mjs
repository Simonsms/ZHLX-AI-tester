/**
 * 统一测试用例加载器（.xlsx / .csv / .tsv / .json → 标准用例结构）
 *
 * 相比原版改进：
 *   - 兼容中英文与多种常见表头别名（如「编号/用例编号/ID」「步骤描述/操作步骤/步骤」「预期结果/预期」）
 *   - 支持多行 CSV 引号字段解析（不会因步骤内含换行符被截断）
 *   - 严格保留用例库原文（pre / steps / exp），确保报告文案出处分离
 */
import fs from 'node:fs';
import path from 'node:path';
import { readCasesSheet } from './xlsx-parser.mjs';

function pickField(row, keys, fallback = '') {
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '') {
      return String(row[k]).trim();
    }
  }
  return fallback;
}

/** 将步骤描述拆分为步骤数组，支持数组、#1. / 1. / 1、/ 换行 */
export function splitSteps(input) {
  if (Array.isArray(input)) {
    return input.map((s) => String(s ?? '').trim()).filter(Boolean);
  }
  const t = String(input ?? '').trim();
  if (!t) return [];
  const parts = t
    .split(/\r?\n|(?=#\d+[.、．])|(?=(?:^|\s)\d+[.、．])/)
    .map((s) => s.replace(/^[#\d\s.、．]+/, '').trim())
    .filter(Boolean);
  return parts.length ? parts : [t];
}

/** 将一行原始记录规范化为标准用例对象 */
export function normalizeCase(row, index = 0) {
  const code = pickField(row, ['用例编号', '编号', 'ID', 'id', 'code'], `CASE-${String(index + 1).padStart(3, '0')}`);
  const modules = ['一级模块', '二级模块', '三级模块', '四级模块']
    .map((k) => String(row[k] || '').trim())
    .filter(Boolean);
  const modulePath = modules.length ? modules.join('/') : pickField(row, ['所属模块', '模块', 'module'], '');

  return {
    code,
    short: (code.split(/[_-]/).pop() || String(index + 1)).trim(),
    name: pickField(row, ['用例名称', '名称', '标题', 'name', 'title'], ''),
    module: modulePath,
    priority: pickField(row, ['优先级', '等级', 'priority'], 'P2').toUpperCase(),
    type: pickField(row, ['用例类型', '类型', 'type'], '功能'),
    pre: pickField(row, ['前置条件', '前置', '前置数据', 'pre'], ''),
    steps: splitSteps(row['步骤描述'] ?? row['操作步骤'] ?? row['步骤'] ?? row.steps ?? ''),
    exp: pickField(row, ['预期结果', '预期', 'exp', 'expected'], ''),
    raw: row,
  };
}

/** 支持带引号多行字段的 RFC-4180 风格 CSV/TSV 解析器 */
export function parseDelimited(text, delimiter = ',') {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cur = '';
  let quoted = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(cur.trim());
      cur = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cur.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cur = '';
    } else {
      cur += ch;
    }
  }
  row.push(cur.trim());
  if (row.some(Boolean)) rows.push(row);

  if (rows.length < 2) return [];
  const header = rows[0];
  return rows.slice(1).map((cells) => {
    const obj = {};
    header.forEach((h, idx) => {
      if (h) obj[h] = cells[idx] ?? '';
    });
    return obj;
  });
}

/**
 * 加载测试用例集
 * @param {string} source .xlsx / .xlsm / .csv / .tsv / .json 路径
 * @param {object} [opts] { sheet, limit, only, filter }
 */
export function loadCases(source, opts = {}) {
  const abs = path.resolve(source);
  if (!fs.existsSync(abs)) throw new Error(`用例文件不存在: ${abs}`);
  const ext = path.extname(abs).toLowerCase();
  let rows = [];

  if (ext === '.json') {
    const j = JSON.parse(fs.readFileSync(abs, 'utf8'));
    rows = Array.isArray(j) ? j : j.cases || [];
  } else if (ext === '.csv') {
    rows = parseDelimited(fs.readFileSync(abs, 'utf8'), ',');
  } else if (ext === '.tsv') {
    rows = parseDelimited(fs.readFileSync(abs, 'utf8'), '\t');
  } else if (ext === '.xlsx' || ext === '.xlsm') {
    const r = readCasesSheet(abs, { sheet: opts.sheet, headerPattern: opts.headerPattern });
    rows = r.records;
  } else {
    throw new Error(`不支持的用例文件格式: ${ext}（支持 .xlsx / .csv / .tsv / .json）`);
  }

  let cases = rows.map(normalizeCase).filter((c) => c.name || c.code);
  if (opts.only) {
    const allow = new Set(
      (Array.isArray(opts.only) ? opts.only : String(opts.only).split(','))
        .map((s) => s.trim())
        .filter(Boolean),
    );
    if (allow.size) cases = cases.filter((c) => allow.has(c.short) || allow.has(c.code));
  }
  if (typeof opts.filter === 'function') cases = cases.filter(opts.filter);
  if (opts.limit && opts.limit > 0) cases = cases.slice(0, opts.limit);
  return cases;
}

/** 输出用例集摘要，供执行前确认范围 */
export function summarizeCases(cases) {
  const byPriority = {};
  const byType = {};
  for (const c of cases) {
    byPriority[c.priority] = (byPriority[c.priority] || 0) + 1;
    byType[c.type] = (byType[c.type] || 0) + 1;
  }
  return {
    total: cases.length,
    priority: byPriority,
    type: byType,
    module: cases[0]?.module || '',
    range: cases.length ? `${cases[0].short} ~ ${cases[cases.length - 1].short}` : '',
    sample: cases.slice(0, 3).map((c) => ({ code: c.short, name: c.name, priority: c.priority })),
  };
}
