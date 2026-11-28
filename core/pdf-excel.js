'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const { PDFName } = require('pdf-lib');
const { parsePageRange, renderPdfPagesToPngs } = require('./pdf-engine');
const { writeTaskOutput, throwIfTaskCancelled } = require('./runner');
const { runWinRtOcrOnImages, cleanOcrLineText } = require('./image-ocr');
const {
  loadPdfSafe,
  getPageContentsBuffer,
  extractPageStructuredElements,
  extractTablesFromPage,
  groupFragmentsToVisualLines,
  joinLineItemsToRuns,
  estimateTextWidthPt,
  isGarbledText,
  escapeXml,
} = require('./pdf-office');

// ---------------------------------------------------------------------------
// 1. XLSX OOXML 打包器（纯 Node + AdmZip）
// ---------------------------------------------------------------------------

function colIndexToLetters(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function sanitizeSheetName(raw, usedSet) {
  let clean = String(raw || 'Sheet')
    .replace(/[:\\/?*\[\]]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) clean = 'Sheet';
  clean = clean.slice(0, 31);
  let cand = clean;
  let idx = 2;
  while (usedSet.has(cand.toLowerCase())) {
    const suffix = `_${idx++}`;
    cand = clean.slice(0, Math.max(1, 31 - suffix.length)) + suffix;
  }
  usedSet.add(cand.toLowerCase());
  return cand;
}

function parseExcelNumber(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  // 含前导零的编码（如 00123 / 010-1234）保留为文本，避免丢失前导零
  if (/^-?0\d+$/.test(s)) return null;
  const cleaned = s.replace(/,/g, '');
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const digitsOnly = cleaned.replace(/[-.]/g, '');
  if (digitsOnly.length > 15) return null;
  const val = Number(cleaned);
  return Number.isFinite(val) ? val : null;
}

function measureDisplayWidth(str) {
  let w = 0;
  for (const ch of String(str || '')) {
    w += ch.charCodeAt(0) > 255 ? 2 : 1;
  }
  return w;
}

function buildXlsxArchive({ sheets, title = 'Workbook' }) {
  const zip = new AdmZip();
  const usedNames = new Set();
  const normalizedSheets = (sheets && sheets.length ? sheets : [{ name: '数据', rows: [['（空）']], headerRows: new Set(), merges: [], isTable: false }])
    .map((s) => ({
      name: sanitizeSheetName(s.name, usedNames),
      rows: Array.isArray(s.rows) ? s.rows : [],
      headerRows: s.headerRows instanceof Set ? s.headerRows : (s.isTable ? new Set([0]) : new Set()),
      merges: Array.isArray(s.merges) ? s.merges : [],
      isTable: !!s.isTable,
    }));

  const sharedStrings = [];
  const sharedMap = new Map();
  const internString = (str) => {
    const s = String(str ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '');
    if (sharedMap.has(s)) return sharedMap.get(s);
    const id = sharedStrings.length;
    sharedStrings.push(s);
    sharedMap.set(s, id);
    return id;
  };

  const sheetOverrides = normalizedSheets.map((_s, idx) =>
    `<Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
  ).join('\n  ');

  zip.addFile('[Content_Types].xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
  ${sheetOverrides}
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`, 'utf8'));

  zip.addFile('_rels/.rels', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`, 'utf8'));

  const nowIso = new Date().toISOString();
  zip.addFile('docProps/core.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(title)}</dc:title>
  <dc:creator>MediaKiln</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:created>
</cp:coreProperties>`, 'utf8'));

  zip.addFile('docProps/app.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>MediaKiln</Application>
</Properties>`, 'utf8'));

  zip.addFile('xl/styles.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><color rgb="FF1E293B"/><name val="微软雅黑"/></font>
    <font><b/><sz val="11"/><color rgb="FF0F172A"/><name val="微软雅黑"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEEF2FF"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="4">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`, 'utf8'));

  const wbRels = [
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    '<Relationship Id="rIdStrings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>',
    ...normalizedSheets.map((_s, idx) =>
      `<Relationship Id="rIdSheet${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`),
  ];

  zip.addFile('xl/_rels/workbook.xml.rels', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${wbRels.join('\n  ')}
</Relationships>`, 'utf8'));

  const sheetsDecl = normalizedSheets.map((s, idx) =>
    `<sheet name="${escapeXml(s.name)}" sheetId="${idx + 1}" r:id="rIdSheet${idx + 1}"/>`).join('\n    ');

  zip.addFile('xl/workbook.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheetsDecl}
  </sheets>
</workbook>`, 'utf8'));

  for (let sIdx = 0; sIdx < normalizedSheets.length; sIdx++) {
    const sh = normalizedSheets[sIdx];
    const colWidths = [];
    const rowsXml = [];

    for (let r = 0; r < sh.rows.length; r++) {
      const row = sh.rows[r] || [];
      const isHeader = sh.headerRows.has(r);
      const cellsXml = [];
      for (let c = 0; c < row.length; c++) {
        const rawVal = row[c];
        const strVal = rawVal === null || rawVal === undefined ? '' : String(rawVal);
        const w = measureDisplayWidth(strVal);
        colWidths[c] = Math.max(colWidths[c] || 9, Math.min(54, w + 3));

        const ref = `${colIndexToLetters(c)}${r + 1}`;
        const numVal = !isHeader ? parseExcelNumber(strVal) : null;
        if (numVal !== null) {
          const styleId = sh.isTable ? 3 : 0;
          cellsXml.push(`<c r="${ref}" s="${styleId}"><v>${numVal}</v></c>`);
        } else {
          const styleId = isHeader ? 1 : (sh.isTable ? 2 : 0);
          if (!strVal && styleId === 0) continue;
          const sstIdx = internString(strVal);
          cellsXml.push(`<c r="${ref}" t="s" s="${styleId}"><v>${sstIdx}</v></c>`);
        }
      }
      if (cellsXml.length) {
        rowsXml.push(`<row r="${r + 1}">${cellsXml.join('')}</row>`);
      }
    }

    const colsXml = colWidths.length
      ? `<cols>${colWidths.map((w, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
      : '';

    const mergesXml = sh.merges.length
      ? `<mergeCells count="${sh.merges.length}">${sh.merges.map((m) =>
        `<mergeCell ref="${colIndexToLetters(m.c1)}${m.r1 + 1}:${colIndexToLetters(m.c2)}${m.r2 + 1}"/>`).join('')}</mergeCells>`
      : '';

    zip.addFile(`xl/worksheets/sheet${sIdx + 1}.xml`, Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  ${colsXml}
  <sheetData>
    ${rowsXml.join('\n    ')}
  </sheetData>
  ${mergesXml}
</worksheet>`, 'utf8'));
  }

  const sstItems = sharedStrings.map((s) => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`).join('');
  zip.addFile('xl/sharedStrings.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">
  ${sstItems}
</sst>`, 'utf8'));

  return zip.toBuffer();
}

// ---------------------------------------------------------------------------
// 2. PDF 表格与结构化行提取 → Excel (.xlsx)
// ---------------------------------------------------------------------------

function tableObjToGrid(table) {
  const numRows = table.rows.length;
  const numCols = table.colWidthsPt?.length || Math.max(...table.rows.map((r) => r.length), 1);
  const grid = Array.from({ length: numRows }, () => new Array(numCols).fill(''));
  const merges = [];

  for (let r = 0; r < numRows; r++) {
    let colCursor = 0;
    const rowCells = table.rows[r] || [];
    for (const cell of rowCells) {
      while (colCursor < numCols && grid[r][colCursor] === '__SPAN_OCCUPIED__') {
        colCursor++;
      }
      if (colCursor >= numCols) break;
      const colSpan = Math.max(1, cell.colSpan || 1);
      const text = (cell.blocks || []).map((b) => b.text || '').filter(Boolean).join('\n');

      if (cell.vMerge === 'continue') {
        for (let cc = colCursor; cc < Math.min(numCols, colCursor + colSpan); cc++) {
          grid[r][cc] = '';
        }
        colCursor += colSpan;
        continue;
      }

      let rowSpan = 1;
      if (cell.vMerge === 'restart') {
        while (r + rowSpan < numRows) {
          const below = findCellAtColumn(table.rows[r + rowSpan], colCursor);
          if (below && below.vMerge === 'continue') rowSpan++;
          else break;
        }
      }

      grid[r][colCursor] = text;
      if (colSpan > 1 || rowSpan > 1) {
        merges.push({
          r1: r,
          c1: colCursor,
          r2: Math.min(numRows - 1, r + rowSpan - 1),
          c2: Math.min(numCols - 1, colCursor + colSpan - 1),
        });
        for (let rr = r; rr < Math.min(numRows, r + rowSpan); rr++) {
          for (let cc = colCursor; cc < Math.min(numCols, colCursor + colSpan); cc++) {
            if (rr === r && cc === colCursor) continue;
            grid[rr][cc] = '__SPAN_OCCUPIED__';
          }
        }
      }
      colCursor += colSpan;
    }
  }

  for (let r = 0; r < numRows; r++) {
    for (let c = 0; c < numCols; c++) {
      if (grid[r][c] === '__SPAN_OCCUPIED__') grid[r][c] = '';
    }
  }

  return { grid, merges, isTable: true };
}

function findCellAtColumn(rowCells, targetCol) {
  if (!Array.isArray(rowCells)) return null;
  let col = 0;
  for (const cell of rowCells) {
    const span = Math.max(1, cell.colSpan || 1);
    if (col === targetCol) return cell;
    col += span;
    if (col > targetCol) return null;
  }
  return null;
}

function clusterXAnchors(xs, tol = 14) {
  if (!xs.length) return [];
  const sorted = xs.slice().sort((a, b) => a - b);
  const clusters = [[sorted[0]]];
  for (let i = 1; i < sorted.length; i++) {
    const cur = clusters[clusters.length - 1];
    if (sorted[i] - cur[cur.length - 1] <= tol) cur.push(sorted[i]);
    else clusters.push([sorted[i]]);
  }
  return clusters.map((c) => c.reduce((s, v) => s + v, 0) / c.length);
}

function fragmentsToColumnRows(fragments) {
  const rawLines = groupFragmentsToVisualLines(fragments);
  if (!rawLines.length) return null;

  const splitLines = [];
  const allStartX = [];
  for (const ln of rawLines) {
    const bodyFs = ln.maxFont || 11;
    const splitGap = Math.max(16, bodyFs * 1.4);
    const segs = [];
    let cur = [];
    let prevEnd = null;
    for (const it of ln.items) {
      const clean = String(it.text || '').trim();
      if (!clean) continue;
      const w = it.width || estimateTextWidthPt(it.text, it.fontSize || bodyFs);
      if (prevEnd !== null && it.x - prevEnd >= splitGap) {
        segs.push(cur);
        cur = [it];
      } else {
        cur.push(it);
      }
      prevEnd = Math.max(prevEnd || 0, it.x + w);
    }
    if (cur.length) segs.push(cur);

    const normSegs = segs.map((items) => {
      const { text } = joinLineItemsToRuns(items);
      const sx = items.reduce((m, it) => Math.min(m, it.x), Infinity);
      return { text, x: sx };
    }).filter((s) => s.text);

    if (normSegs.length) {
      for (const s of normSegs) allStartX.push(s.x);
      splitLines.push({ y: ln.y, segs: normSegs });
    }
  }

  if (!splitLines.length) return null;
  const anchors = clusterXAnchors(allStartX, 16);
  const numCols = Math.max(1, anchors.length);
  const grid = [];

  for (const ln of splitLines) {
    const row = new Array(numCols).fill('');
    for (const seg of ln.segs) {
      let bestC = 0;
      let bestDist = Infinity;
      for (let c = 0; c < numCols; c++) {
        const d = Math.abs(seg.x - anchors[c]);
        if (d < bestDist) {
          bestDist = d;
          bestC = c;
        }
      }
      row[bestC] = row[bestC] ? `${row[bestC]} ${seg.text}` : seg.text;
    }
    grid.push(row);
  }

  return { grid, merges: [], isTable: numCols >= 2 };
}

function ocrLinesToGrid(ocrLines) {
  const cleaned = (ocrLines || [])
    .map((l) => {
      const text = cleanOcrLineText(l.text);
      const b = Array.isArray(l.bounds) && l.bounds.length === 4 ? l.bounds : null;
      return {
        text,
        left: b ? b[0] : (Number(l.x) || 0) / 1000,
        top: b ? b[1] : (Number(l.y) || 0) / 1000,
        h: b ? Math.max(0.008, b[3] - b[1]) : Math.max(0.01, (Number(l.h) || 18) / 1000),
      };
    })
    .filter((l) => l.text);

  if (!cleaned.length) return null;
  cleaned.sort((a, b) => (Math.abs(a.top - b.top) > 0.006 ? a.top - b.top : a.left - b.left));

  const rows = [];
  for (const ln of cleaned) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.top - ln.top) <= Math.max(last.h, ln.h) * 0.65) {
      last.items.push(ln);
    } else {
      rows.push({ top: ln.top, h: ln.h, items: [ln] });
    }
  }
  const allLefts = [];
  for (const r of rows) {
    r.items.sort((a, b) => a.left - b.left);
    for (const it of r.items) allLefts.push(it.left);
  }
  const anchors = clusterXAnchors(allLefts, 0.045);
  const numCols = Math.max(1, anchors.length);
  const grid = rows.map((r) => {
    const row = new Array(numCols).fill('');
    for (const it of r.items) {
      let bestC = 0;
      let bestDist = Infinity;
      for (let c = 0; c < numCols; c++) {
        const d = Math.abs(it.left - anchors[c]);
        if (d < bestDist) {
          bestDist = d;
          bestC = c;
        }
      }
      row[bestC] = row[bestC] ? `${row[bestC]} ${it.text}` : it.text;
    }
    return row;
  });

  return { grid, merges: [], isTable: numCols >= 2 };
}

async function convertPdfToExcel(inputPath, outputPath, opts = {}) {
  const extractMode = ['tables', 'allText', 'ocr'].includes(opts.extractMode) ? opts.extractMode : 'tables';
  const sheetMode = ['perTable', 'perPage', 'single'].includes(opts.sheetMode) ? opts.sheetMode : 'perTable';
  const ocrLang = ['auto', 'zh', 'en'].includes(opts.ocrLang) ? opts.ocrLang : 'auto';
  const pageRange = String(opts.pageRange || '').trim();
  const taskId = opts.taskId || null;
  const onProgress = opts.onProgress || null;

  onProgress?.(0.05);
  const { doc } = await loadPdfSafe(inputPath);
  const totalPages = doc.getPageCount();
  const targetPages = parsePageRange(pageRange, totalPages);
  const title = path.basename(inputPath, path.extname(inputPath));
  const allPages = doc.getPages();

  const pageBlocks = targetPages.map((pNum) => ({ pageNum: pNum, blocks: [] }));
  const needOcrIndices = [];
  let detectedTables = 0;

  if (extractMode === 'ocr') {
    for (let i = 0; i < targetPages.length; i++) needOcrIndices.push(i);
  } else {
    const context = doc.context;
    const imageCache = new Map();
    for (let idx = 0; idx < targetPages.length; idx++) {
      throwIfTaskCancelled(taskId);
      const pNum = targetPages[idx];
      const page = allPages[pNum - 1];
      const cropBox = page.getCropBox() || page.getMediaBox();
      const pageWidth = cropBox?.width || 595;
      const resources = page.node.Resources()
        || context.lookup(page.node.getInheritableAttribute(PDFName.of('Resources')));
      const buf = getPageContentsBuffer(context, page.node);
      const parsed = buf.length
        ? extractPageStructuredElements(context, buf, resources, [1, 0, 0, 1, 0, 0], 0, imageCache, true)
        : { fragments: [], hSegments: [], vSegments: [], images: [] };

      const { tables, consumedIds } = extractTablesFromPage(
        parsed.fragments,
        parsed.hSegments,
        parsed.vSegments,
        pageWidth,
      );
      const remFrags = parsed.fragments.filter((f) => !consumedIds.has(f.id));
      const fullText = parsed.fragments.map((f) => f.text || '').join('');
      const hasReadable = fullText.trim().length > 0 && !isGarbledText(fullText);

      if (!hasReadable && !tables.length) {
        needOcrIndices.push(idx);
      } else if (extractMode === 'tables') {
        if (tables.length) {
          for (const t of tables) {
            detectedTables++;
            pageBlocks[idx].blocks.push({ ...tableObjToGrid(t), yTop: t.yTop || 0 });
          }
        } else {
          const fallback = fragmentsToColumnRows(parsed.fragments);
          if (fallback) {
            if (fallback.isTable) detectedTables++;
            pageBlocks[idx].blocks.push({ ...fallback, yTop: 0 });
          }
        }
      } else {
        const items = [];
        for (const t of tables) {
          detectedTables++;
          items.push({ ...tableObjToGrid(t), yTop: t.yTop || 0 });
        }
        if (remFrags.length) {
          const remBlock = fragmentsToColumnRows(remFrags);
          if (remBlock) items.push({ ...remBlock, yTop: remFrags[0]?.y || 0 });
        }
        items.sort((a, b) => (b.yTop || 0) - (a.yTop || 0));
        pageBlocks[idx].blocks.push(...items);
      }
      onProgress?.(0.08 + (0.3 * (idx + 1)) / targetPages.length);
    }
  }

  let ocrPages = 0;
  if (needOcrIndices.length) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vgt_pdf2xlsx_ocr_'));
    try {
      const ocrPageNums = needOcrIndices.map((idx) => targetPages[idx]);
      const pngs = await renderPdfPagesToPngs(inputPath, tmpDir, {
        pages: ocrPageNums,
        scale: 2,
        taskId,
        onProgress: (r) => onProgress?.(0.4 + r * 0.25),
      });
      const ocrResults = await runWinRtOcrOnImages(pngs, {
        ocrLang,
        taskId,
        includeBounds: true,
        onProgress: (r) => onProgress?.(0.65 + r * 0.25),
      });
      for (let i = 0; i < needOcrIndices.length; i++) {
        const idx = needOcrIndices[i];
        const block = ocrLinesToGrid(ocrResults[i] || []);
        if (block) {
          if (block.isTable) detectedTables++;
          pageBlocks[idx].blocks.push(block);
        }
        ocrPages++;
      }
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  const sheets = [];
  let totalRows = 0;

  if (sheetMode === 'perTable') {
    for (const pg of pageBlocks) {
      for (let bIdx = 0; bIdx < pg.blocks.length; bIdx++) {
        const blk = pg.blocks[bIdx];
        totalRows += blk.grid.length;
        sheets.push({
          name: pg.blocks.length > 1 ? `第${pg.pageNum}页_表${bIdx + 1}` : `第${pg.pageNum}页`,
          rows: blk.grid,
          headerRows: blk.isTable ? new Set([0]) : new Set(),
          merges: blk.merges,
          isTable: blk.isTable,
        });
      }
    }
  } else if (sheetMode === 'perPage') {
    for (const pg of pageBlocks) {
      if (!pg.blocks.length) continue;
      const rows = [];
      const merges = [];
      const headerRows = new Set();
      let hasTable = false;
      for (let bIdx = 0; bIdx < pg.blocks.length; bIdx++) {
        const blk = pg.blocks[bIdx];
        if (blk.isTable) hasTable = true;
        if (bIdx > 0) rows.push([]);
        const baseRow = rows.length;
        if (blk.isTable) headerRows.add(baseRow);
        for (const r of blk.grid) rows.push(r);
        for (const m of blk.merges) {
          merges.push({ r1: m.r1 + baseRow, c1: m.c1, r2: m.r2 + baseRow, c2: m.c2 });
        }
      }
      totalRows += rows.length;
      sheets.push({ name: `第${pg.pageNum}页`, rows, headerRows, merges, isTable: hasTable });
    }
  } else {
    const rows = [];
    const merges = [];
    const headerRows = new Set();
    let hasTable = false;
    for (const pg of pageBlocks) {
      for (let bIdx = 0; bIdx < pg.blocks.length; bIdx++) {
        const blk = pg.blocks[bIdx];
        if (blk.isTable) hasTable = true;
        if (rows.length > 0) rows.push([]);
        if (pageBlocks.length > 1 || pg.blocks.length > 1) {
          headerRows.add(rows.length);
          rows.push([`第 ${pg.pageNum} 页${pg.blocks.length > 1 ? ` · 表 ${bIdx + 1}` : ''}`]);
        }
        const baseRow = rows.length;
        if (blk.isTable) headerRows.add(baseRow);
        for (const r of blk.grid) rows.push(r);
        for (const m of blk.merges) {
          merges.push({ r1: m.r1 + baseRow, c1: m.c1, r2: m.r2 + baseRow, c2: m.c2 });
        }
      }
    }
    if (rows.length) {
      totalRows += rows.length;
      sheets.push({ name: '全部数据', rows, headerRows, merges, isTable: hasTable });
    }
  }

  if (!sheets.length) {
    sheets.push({
      name: '空白结果',
      rows: [['未在所选页面检测到可提取的表格或文本（若是扫描件，请尝试切换到“扫描件全文 OCR 提取”模式）']],
      headerRows: new Set(),
      merges: [],
      isTable: false,
    });
  }

  const xlsxBuf = buildXlsxArchive({ sheets, title });
  writeTaskOutput(outputPath, xlsxBuf);
  onProgress?.(1);

  return {
    output: outputPath,
    extractMode,
    sheetMode,
    pageCount: targetPages.length,
    totalPages,
    sheetCount: sheets.length,
    tableCount: detectedTables,
    rowCount: totalRows,
    ocrPages,
    outputSize: xlsxBuf.length,
  };
}

module.exports = {
  buildXlsxArchive,
  convertPdfToExcel,
};
