/**
 * 纯 Node 零依赖 .xlsx 读取器（仅依赖 node:fs 与 node:zlib）
 *
 * 适用场景：纯内网 / 受限桌面环境（如银河麒麟 V10）无外网安装 xlsx/openpyxl 时，
 * 直接解压 OOXML zip 容器并解析工作表 XML。
 *
 * 已知边界：
 *   - 仅支持标准 OOXML (.xlsx / .xlsm)，不支持旧版二进制 OLE (.xls)；
 *     遇到 OLE 文件头时会给出明确转换指引（另存为 .xlsx 或导出 .csv）。
 */
import fs from 'node:fs';
import zlib from 'node:zlib';

const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const DEFAULT_HEADER_PATTERN = /用例编号|用例名称|编号|名称|ID|title/i;

/** 解析 zip 中央目录，返回 { entryName -> Buffer } */
export function readZip(fileBuffer) {
  const buf = Buffer.isBuffer(fileBuffer) ? fileBuffer : Buffer.from(fileBuffer);

  if (buf.length >= 8 && buf.subarray(0, 8).equals(OLE_MAGIC)) {
    throw new Error(
      '检测到旧版二进制 Excel（OLE/.xls）格式，零依赖解析器仅支持标准 OOXML (.xlsx)。' +
      '请在 WPS/Excel 中「另存为 .xlsx」或导出为 UTF-8 .csv 后重试。',
    );
  }

  // 1) 定位 EOCD（尾部 0x06054b50）
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error('不是有效的 .xlsx 文件（未找到 ZIP 中央目录尾记录 EOCD）');
  }

  const cdCount = buf.readUInt16LE(eocd + 10);
  let cdOffset = buf.readUInt32LE(eocd + 16);

  const out = {};
  for (let n = 0; n < cdCount; n++) {
    if (cdOffset + 46 > buf.length || buf.readUInt32LE(cdOffset) !== ZIP_CD_SIG) break;
    const method = buf.readUInt16LE(cdOffset + 10);
    const compSize = buf.readUInt32LE(cdOffset + 20);
    const nameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localOff = buf.readUInt32LE(cdOffset + 42);
    const name = buf.toString('utf8', cdOffset + 46, cdOffset + 46 + nameLen);

    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);

    if (method === 8) {
      out[name] = zlib.inflateRawSync(raw);
    } else if (method === 0) {
      out[name] = Buffer.from(raw);
    } else {
      throw new Error(`不支持的 ZIP 压缩方式 (${method})：${name}`);
    }

    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** 解码 XML 命名实体、十进制字符实体与十六进制字符实体 */
export function decodeXmlEntities(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
}

/** 解析 sharedStrings.xml → 字符串数组 */
export function parseSharedStrings(xml) {
  if (!xml) return [];
  const out = [];
  const siRe = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>|<si\s+[^>]*\/>/g;
  let m;
  while ((m = siRe.exec(xml))) {
    const inner = m[1] || '';
    const parts = [];
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let t;
    while ((t = tRe.exec(inner))) parts.push(decodeXmlEntities(t[1]));
    out.push(parts.join(''));
  }
  return out;
}

const colOf = (ref) => (String(ref || '').match(/^([A-Z]+)/i) || [])[1]?.toUpperCase() || '';

/** 解析 worksheet XML → [{ [col]: value }]（按行） */
export function parseSheet(xml, shared = []) {
  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const inner = rm[1];
    const cells = {};
    const cRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cRe.exec(inner))) {
      const attrs = cm[1] || '';
      const body = cm[2] || '';
      const r = (attrs.match(/\br\s*=\s*"([^"]+)"/) || [])[1] || '';
      const t = (attrs.match(/\bt\s*=\s*"([^"]+)"/) || [])[1] || '';
      let v = (body.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/) || [])[1];
      if (v === undefined) {
        const ism = body.match(/<is(?:\s[^>]*)?>([\s\S]*?)<\/is>/);
        if (ism) {
          const ts = [];
          const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
          let tm;
          while ((tm = tRe.exec(ism[1]))) ts.push(decodeXmlEntities(tm[1]));
          v = ts.join('');
        }
      }
      if (v === undefined) v = '';
      v = decodeXmlEntities(String(v));
      if (t === 's' && v !== '' && /^\d+$/.test(v)) {
        v = shared[Number(v)] ?? '';
      }
      const col = colOf(r);
      if (col) cells[col] = v;
    }
    rows.push(cells);
  }
  return rows;
}

/** 行数组 → [{ 列名: 值 }]（在前 maxHeaderScan 行内自动寻找表头行） */
function toRecords(rows, { headerPattern = DEFAULT_HEADER_PATTERN, maxHeaderScan = 8 } = {}) {
  let headerIdx = -1;
  for (let i = 0; i < Math.min(maxHeaderScan, rows.length); i++) {
    const joined = Object.values(rows[i]).join(' ');
    if (headerPattern.test(joined)) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return [];

  const header = {};
  for (const [col, v] of Object.entries(rows[headerIdx])) {
    const name = String(v || '').trim();
    if (name) header[col] = name;
  }

  const out = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const rec = {};
    for (const [col, name] of Object.entries(header)) {
      rec[name] = String(rows[i][col] ?? '').trim();
    }
    if (Object.values(rec).some(Boolean)) out.push(rec);
  }
  return out;
}

/**
 * 读取 .xlsx 中的用例表
 * @param {string} xlsxPath
 * @param {object} [opts] { sheet, headerPattern }
 * @returns {{ sheetName: string, sheets: string[], records: Array<Record<string, string>> }}
 */
export function readCasesSheet(xlsxPath, opts = {}) {
  const { sheet, headerPattern = DEFAULT_HEADER_PATTERN } = opts;
  const zip = readZip(fs.readFileSync(xlsxPath));
  const shared = parseSharedStrings(zip['xl/sharedStrings.xml']?.toString('utf8'));

  const wbXml = zip['xl/workbook.xml']?.toString('utf8') || '';
  const relsXml = zip['xl/_rels/workbook.xml.rels']?.toString('utf8') || '';

  const rels = {};
  const relRe = /<Relationship\b([^>]*?)\/?>/g;
  let rr;
  while ((rr = relRe.exec(relsXml))) {
    const id = (rr[1].match(/\bId\s*=\s*"([^"]+)"/) || [])[1];
    const target = (rr[1].match(/\bTarget\s*=\s*"([^"]+)"/) || [])[1];
    if (id && target) {
      rels[id] = target.replace(/^\/?xl\//, '').replace(/^\//, '');
    }
  }

  const sheets = [];
  const shRe = /<sheet\b([^>]*?)\/?>/g;
  let sm;
  while ((sm = shRe.exec(wbXml))) {
    const name = (sm[1].match(/\bname\s*=\s*"([^"]+)"/) || [])[1];
    const rid = (sm[1].match(/\br:id\s*=\s*"([^"]+)"/) || [])[1];
    const target = rels[rid];
    const entryPath = target ? `xl/${target}` : null;
    if (name && entryPath && zip[entryPath]) {
      sheets.push({ name: decodeXmlEntities(name), path: entryPath });
    }
  }
  if (!sheets.length) throw new Error('xlsx 中没有可读取的 worksheet');

  let picked = null;
  if (sheet) {
    picked =
      sheets.find((s) => s.name === sheet) ||
      (/^\d+$/.test(String(sheet)) ? sheets[Number(sheet) - 1] : null);
    if (!picked) {
      throw new Error(`未找到 sheet「${sheet}」，可用：${sheets.map((s) => s.name).join(', ')}`);
    }
  } else {
    let bestRows = -1;
    for (const s of sheets) {
      let recs = [];
      try {
        recs = toRecords(parseSheet(zip[s.path].toString('utf8'), shared), { headerPattern });
      } catch {
        continue;
      }
      if (recs.length > bestRows) {
        bestRows = recs.length;
        picked = s;
      }
    }
    picked = picked || sheets[0];
  }

  const rows = parseSheet(zip[picked.path].toString('utf8'), shared);
  return {
    sheetName: picked.name,
    sheets: sheets.map((s) => s.name),
    records: toRecords(rows, { headerPattern }),
  };
}
