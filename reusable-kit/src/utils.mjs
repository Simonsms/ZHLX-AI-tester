/**
 * 零依赖基础工具函数（时间格式化、HTML 转义、等待、安全测试数据命名）
 */

export function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 规范可读时间：YYYY-MM-DD HH:mm:ss */
export function nowStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 仅日期：YYYY-MM-DD */
export function dateStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** HTML 实体转义（防报告渲染 XSS / 标签破坏） */
export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 生成符合 ADR-07 规范的唯一测试数据名称（默认 AUTO_YYYYMMDD_HHMMSS_xxxx）
 * 便于自动化精准检索、避免重名冲突，并与真实业务数据隔离。
 */
export function safeDataName(prefix = 'AUTO', suffix = '') {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const ymd = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
  const hms = `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  const tail = suffix ? `_${suffix}` : '';
  return `${prefix}_${ymd}_${hms}_${rand}${tail}`;
}
