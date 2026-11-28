'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const AdmZip = require('adm-zip');
const { PDFDocument, PDFName } = require('pdf-lib');
const {
  parsePageRange,
  getPdfPageCount,
  renderPdfPagesToPngs,
  getJpegDimensions,
} = require('./pdf-engine');
const { renderHtmlFileToPdf } = require('./md-renderer');
const { probe, runFfmpeg, registerCancelableTask, throwIfTaskCancelled, writeTaskOutput } = require('./runner');
const { runWinRtOcrOnImages, cleanOcrLineText } = require('./image-ocr');
const {
  loadPdfSafe,
  tryConvertViaLibreOffice,
  getPageContentsBuffer,
  extractPageStructuredElements,
  extractTablesFromPage,
  groupFragmentsToVisualLines,
  joinLineItemsToRuns,
  estimateTextWidthPt,
  isGarbledText,
  getEffectivePageSize,
  escapeXml,
  escapeHtml,
  decodeXmlEntities,
  extractBalancedElements,
  getTagAttr,
  normalizeZipTarget,
} = require('./pdf-office');

const EMU_PER_INCH = 914400;
const EMU_PER_PT = 12700;
const EMU_PER_PX = 9525; // 96 DPI: 914400 / 96 = 9525
const DEFAULT_SLIDE_CX = 12192000; // 16:9 widescreen (13.333 in)
const DEFAULT_SLIDE_CY = 6858000;  // 16:9 widescreen (7.5 in)

let pptComCircuitBroken = false;

// ---------------------------------------------------------------------------
// 1. PPT / PPTX → PDF（原生 PowerPoint / WPS / LibreOffice + 内置 HTML 引擎）
// ---------------------------------------------------------------------------

function tryConvertViaPptCom(inputPath, { taskId = null, timeoutMs = 15000 } = {}) {
  throwIfTaskCancelled(taskId);
  if (process.env.VGT_DISABLE_OFFICE_COM === '1') {
    return Promise.resolve({ ok: false, reason: 'disabled' });
  }
  if (pptComCircuitBroken) {
    return Promise.resolve({ ok: false, broken: true, reason: 'circuit_broken' });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vgt_pptcom_'));
  const ext = path.extname(String(inputPath || '')).toLowerCase() || '.pptx';
  const stagedIn = path.join(tmpDir, `input${ext}`);
  const outPdf = path.join(tmpDir, 'output.pdf');
  fs.copyFileSync(inputPath, stagedIn);

  const psScript = `
$ErrorActionPreference = 'Stop'
$inPath = $env:VGT_OFFICE_IN
$outPath = $env:VGT_OFFICE_OUT
$hasPpt  = Test-Path 'Registry::HKEY_CLASSES_ROOT\\PowerPoint.Application'
$hasKwpp = Test-Path 'Registry::HKEY_CLASSES_ROOT\\KWPP.Application'
$hasWpp  = Test-Path 'Registry::HKEY_CLASSES_ROOT\\WPP.Application'
if (-not ($hasPpt -or $hasKwpp -or $hasWpp)) {
  [Console]::Out.WriteLine('NO_PPT_COM')
  exit 2
}
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class VgtPptWin32 {
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@
$candidates = @()
if ($hasPpt)  { $candidates += @{ ProgId = 'PowerPoint.Application'; Proc = 'POWERPNT'; Engine = 'powerpoint' } }
if ($hasKwpp) { $candidates += @{ ProgId = 'KWPP.Application';       Proc = 'wpp';      Engine = 'wps' } }
if ($hasWpp)  { $candidates += @{ ProgId = 'WPP.Application';        Proc = 'wpp';      Engine = 'wps' } }
$lastErr = ''
foreach ($cand in $candidates) {
  $app = $null
  $pres = $null
  $appPid = [uint32]0
  try {
    $before = @(Get-Process -Name $cand.Proc -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
    $app = New-Object -ComObject $cand.ProgId
    try { $app.DisplayAlerts = 1 } catch {}
    try { $app.AutomationSecurity = 3 } catch {}
    try {
      $hwnd = [IntPtr]$app.HWND
      if ($hwnd -ne [IntPtr]::Zero) {
        [void][VgtPptWin32]::GetWindowThreadProcessId($hwnd, [ref]$appPid)
      }
    } catch {}
    if ($appPid -eq 0) {
      $after = @(Get-Process -Name $cand.Proc -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
      $diff = @($after | Where-Object { $before -notcontains $_ })
      if ($diff.Count -gt 0) { $appPid = [uint32]$diff[0] }
    }
    if ($appPid -gt 0) {
      [Console]::Out.WriteLine("OFFICE_PID:$appPid")
      [Console]::Out.Flush()
    }
    try {
      $pres = $app.Presentations.Open($inPath, -1, 0, 0)
    } catch {
      $pres = $app.Presentations.Open($inPath)
    }
    try {
      $pres.SaveAs($outPath, 32)
    } catch {
      $pres.ExportAsFixedFormat($outPath, 2)
    }
    if (Test-Path $outPath) {
      [Console]::Out.WriteLine("ENGINE_USED:$($cand.Engine)")
      [Console]::Out.Flush()
      exit 0
    }
    $lastErr = 'PPT COM did not produce PDF output'
  } catch {
    $lastErr = $_.Exception.Message
  } finally {
    if ($pres) {
      try { $pres.Close() } catch {}
      try { [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($pres) } catch {}
    }
    if ($app) {
      try { $app.Quit() } catch {}
      try { [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($app) } catch {}
    }
    if ($appPid -gt 0) {
      Start-Sleep -Milliseconds 150
      $still = Get-Process -Id $appPid -ErrorAction SilentlyContinue
      if ($still) {
        try { Stop-Process -Id $appPid -Force -ErrorAction SilentlyContinue } catch {}
      }
    }
  }
}
[Console]::Error.WriteLine($lastErr)
exit 1
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let trackedOfficePid = 0;
    let engineUsed = 'powerpoint';
    let lineBuf = '';
    let stderr = '';

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        env: { ...process.env, VGT_OFFICE_IN: stagedIn, VGT_OFFICE_OUT: outPdf },
      },
    );

    const killAll = () => {
      if (trackedOfficePid > 0) {
        try { spawn('taskkill', ['/pid', String(trackedOfficePid), '/T', '/F'], { windowsHide: true }); } catch {}
      }
      if (child.pid) {
        try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch {}
      }
    };

    const timer = setTimeout(() => {
      if (!settled) {
        timedOut = true;
        pptComCircuitBroken = true;
        killAll();
      }
    }, Math.max(3000, Number(timeoutMs) || 15000));

    const release = registerCancelableTask(taskId, () => {
      cancelled = true;
      killAll();
      return true;
    });

    const handleLine = (line) => {
      const mPid = line.match(/^OFFICE_PID:(\d+)$/);
      if (mPid) trackedOfficePid = parseInt(mPid[1], 10) || 0;
      const mEng = line.match(/^ENGINE_USED:(powerpoint|wps)$/);
      if (mEng) engineUsed = mEng[1];
    };

    child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() || '';
      for (const l of lines) {
        if (l.trim()) handleLine(l.trim());
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });

    const cleanup = () => {
      clearTimeout(timer);
      release();
      try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: false, reason: err?.message || 'spawn_error' });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (lineBuf.trim()) handleLine(lineBuf.trim());
      if (cancelled) {
        cleanup();
        return resolve({ ok: false, cancelled: true, reason: 'cancelled' });
      }
      if (timedOut) {
        cleanup();
        return resolve({ ok: false, timedOut: true, broken: true, reason: 'timeout' });
      }
      if (code === 0 && fs.existsSync(outPdf)) {
        try {
          const buf = fs.readFileSync(outPdf);
          if (buf.length > 64 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
            cleanup();
            return resolve({ ok: true, engineUsed, pdfBuf: buf });
          }
        } catch (err) {
          cleanup();
          return resolve({ ok: false, reason: err?.message || 'read_error' });
        }
      }
      cleanup();
      resolve({ ok: false, reason: stderr.trim() || `exit_${code}` });
    });
  });
}

async function convertPptToPdfNative(inputPath, opts = {}) {
  const loRes = await tryConvertViaLibreOffice(inputPath, null, {
    taskId: opts.taskId,
    timeoutMs: opts.libreTimeoutMs,
  });
  if (loRes.ok || loRes.cancelled) return loRes;

  return tryConvertViaPptCom(inputPath, {
    taskId: opts.taskId,
    timeoutMs: opts.comTimeoutMs,
  });
}

function parsePptRels(zip, relsPath, baseDir) {
  const map = new Map();
  const entry = zip.getEntry(relsPath);
  if (!entry) return map;
  const xml = entry.getData().toString('utf8');
  const relRe = /<Relationship\b[^>]*>/gi;
  let m;
  while ((m = relRe.exec(xml))) {
    const tag = m[0];
    const id = getTagAttr(tag, 'Id');
    const target = getTagAttr(tag, 'Target');
    const mode = getTagAttr(tag, 'TargetMode');
    if (!id || !target || /^External$/i.test(mode)) continue;
    map.set(id, normalizeZipTarget(baseDir, target));
  }
  return map;
}

function parsePptThemeColors(zip) {
  const defaults = {
    dk1: '1e293b', lt1: 'ffffff', dk2: '334155', lt2: 'f1f5f9',
    accent1: '4f46e5', accent2: '0ea5e9', accent3: '10b981',
    accent4: 'f59e0b', accent5: 'ef4444', accent6: '8b5cf6',
    hlink: '2563eb', folHlink: '7c3aed',
  };
  const entry = zip.getEntry('ppt/theme/theme1.xml');
  if (entry) {
    const xml = entry.getData().toString('utf8');
    const schemeM = xml.match(/<a:clrScheme\b[^>]*>([\s\S]*?)<\/a:clrScheme>/i);
    if (schemeM) {
      const body = schemeM[1];
      for (const key of Object.keys(defaults)) {
        const tagM = body.match(new RegExp(`<a:${key}\\b[^>]*>([\\s\\S]*?)<\\/a:${key}>`, 'i'));
        if (!tagM) continue;
        const srgb = tagM[1].match(/<a:srgbClr\b[^>]*\bval\s*=\s*["']([0-9a-f]{6})["']/i);
        const sys = tagM[1].match(/<a:sysClr\b[^>]*\blastClr\s*=\s*["']([0-9a-f]{6})["']/i);
        if (srgb) defaults[key] = srgb[1].toLowerCase();
        else if (sys) defaults[key] = sys[1].toLowerCase();
      }
    }
  }
  defaults.tx1 = defaults.dk1;
  defaults.bg1 = defaults.lt1;
  defaults.tx2 = defaults.dk2;
  defaults.bg2 = defaults.lt2;
  return defaults;
}

function resolveColorXml(xmlFragment, themeColors) {
  if (!xmlFragment) return '';
  const srgb = xmlFragment.match(/<a:srgbClr\b([^>]*)(?:\/>|>([\s\S]*?)<\/a:srgbClr>)/i);
  if (srgb) {
    const hex = getTagAttr(srgb[1], 'val');
    if (/^[0-9a-f]{6}$/i.test(hex)) {
      const alphaM = (srgb[2] || '').match(/<a:alpha\b[^>]*\bval\s*=\s*["'](\d+)["']/i);
      if (alphaM) {
        const a = Math.min(1, Math.max(0, Number(alphaM[1]) / 100000));
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        return `rgba(${r},${g},${b},${a.toFixed(2)})`;
      }
      return `#${hex.toLowerCase()}`;
    }
  }
  const scheme = xmlFragment.match(/<a:schemeClr\b[^>]*\bval\s*=\s*["']([^"']+)["']/i);
  if (scheme && themeColors[scheme[1]]) {
    return `#${themeColors[scheme[1]]}`;
  }
  const prst = xmlFragment.match(/<a:prstClr\b[^>]*\bval\s*=\s*["']([^"']+)["']/i);
  if (prst) {
    const map = { black: '#000000', white: '#ffffff', red: '#dc2626', blue: '#2563eb', green: '#16a34a', gray: '#64748b' };
    if (map[prst[1].toLowerCase()]) return map[prst[1].toLowerCase()];
  }
  return '';
}

function parseTransformBox(spPrXml) {
  const xfrmM = String(spPrXml || '').match(/<a:xfrm\b([^>]*)>([\s\S]*?)<\/a:xfrm>/i);
  if (!xfrmM) return null;
  const attrs = xfrmM[1];
  const inner = xfrmM[2];
  const offM = inner.match(/<a:off\b([^>]*)\/?>/i);
  const extM = inner.match(/<a:ext\b([^>]*)\/?>/i);
  const chOffM = inner.match(/<a:chOff\b([^>]*)\/?>/i);
  const chExtM = inner.match(/<a:chExt\b([^>]*)\/?>/i);
  const rotRaw = Number(getTagAttr(attrs, 'rot') || 0);
  const box = {
    x: Number(getTagAttr(offM?.[1] || '', 'x') || 0),
    y: Number(getTagAttr(offM?.[1] || '', 'y') || 0),
    cx: Number(getTagAttr(extM?.[1] || '', 'cx') || 0),
    cy: Number(getTagAttr(extM?.[1] || '', 'cy') || 0),
    rotDeg: Number.isFinite(rotRaw) ? rotRaw / 60000 : 0,
  };
  if (chOffM && chExtM) {
    box.chX = Number(getTagAttr(chOffM[1], 'x') || 0);
    box.chY = Number(getTagAttr(chOffM[1], 'y') || 0);
    box.chCx = Number(getTagAttr(chExtM[1], 'cx') || box.cx || 1);
    box.chCy = Number(getTagAttr(chExtM[1], 'cy') || box.cy || 1);
  }
  return box;
}

function mapBoxInGroup(box, groupTransform) {
  if (!box) return null;
  if (!groupTransform) return box;
  const { parentBox, chX, chY, chCx, chCy } = groupTransform;
  const sx = chCx > 0 ? parentBox.cx / chCx : 1;
  const sy = chCy > 0 ? parentBox.cy / chCy : 1;
  return {
    x: parentBox.x + (box.x - chX) * sx,
    y: parentBox.y + (box.y - chY) * sy,
    cx: box.cx * sx,
    cy: box.cy * sy,
    rotDeg: (box.rotDeg || 0) + (parentBox.rotDeg || 0),
  };
}

function renderPptParagraphsHtml(txBodyXml, themeColors, defaultColor = '#1e293b', defaultSizePt = 14) {
  if (!txBodyXml) return '';
  const bodyPrM = txBodyXml.match(/<a:bodyPr\b([^>]*)/i);
  const anchor = getTagAttr(bodyPrM?.[1] || '', 'anchor');
  const alignItems = anchor === 'ctr' ? 'center' : (anchor === 'b' ? 'flex-end' : 'flex-start');

  const paras = extractBalancedElements(txBodyXml, new Set(['a:p']));
  const parasHtml = [];
  let autoNum = 0;

  for (const pEl of paras) {
    const pPrM = pEl.inner.match(/<a:pPr\b([^>]*)(?:\/>|>([\s\S]*?)<\/a:pPr>)/i);
    const pPrAttrs = pPrM?.[1] || '';
    const pPrInner = pPrM?.[2] || '';
    const algn = getTagAttr(pPrAttrs, 'algn').toLowerCase();
    const textAlign = algn === 'ctr' ? 'center' : (algn === 'r' ? 'right' : (algn === 'just' ? 'justify' : 'left'));
    const marL = Number(getTagAttr(pPrAttrs, 'marL') || 0);
    const indentPx = marL > 0 ? Math.round(marL / EMU_PER_PX) : 0;

    let bulletHtml = '';
    const buCharM = pPrInner.match(/<a:buChar\b[^>]*\bchar\s*=\s*["']([^"']*)["']/i);
    const buAutoM = pPrInner.match(/<a:buAutoNum\b/i);
    if (buCharM && buCharM[1]) {
      bulletHtml = `<span class="ppt-bullet">${escapeHtml(decodeXmlEntities(buCharM[1]))}</span>`;
      autoNum = 0;
    } else if (buAutoM && !/<a:buNone\b/i.test(pPrInner)) {
      autoNum++;
      bulletHtml = `<span class="ppt-bullet">${autoNum}.</span>`;
    } else {
      autoNum = 0;
    }

    const runs = extractBalancedElements(pEl.inner, new Set(['a:r', 'a:br', 'a:fld']));
    const runHtmlParts = [];
    for (const rEl of runs) {
      if (rEl.tag === 'a:br') {
        runHtmlParts.push('<br/>');
        continue;
      }
      const rPrM = rEl.inner.match(/<a:rPr\b([^>]*)(?:\/>|>([\s\S]*?)<\/a:rPr>)/i);
      const rAttrs = rPrM?.[1] || '';
      const rInner = rPrM?.[2] || '';
      const tM = rEl.inner.match(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/i);
      if (!tM) continue;
      const txt = decodeXmlEntities(tM[1]);

      const szRaw = Number(getTagAttr(rAttrs, 'sz') || 0);
      const fontPt = szRaw > 0 ? szRaw / 100 : defaultSizePt;
      const bold = getTagAttr(rAttrs, 'b') === '1';
      const italic = getTagAttr(rAttrs, 'i') === '1';
      const uVal = getTagAttr(rAttrs, 'u');
      const underline = uVal && uVal !== 'none';
      const strikeVal = getTagAttr(rAttrs, 'strike');
      const strike = strikeVal && strikeVal !== 'noStrike';

      const solidM = rInner.match(/<a:solidFill\b[^>]*>([\s\S]*?)<\/a:solidFill>/i);
      const color = (solidM ? resolveColorXml(solidM[1], themeColors) : '') || defaultColor;
      const eaM = rInner.match(/<a:ea\b[^>]*\btypeface\s*=\s*["']([^"']+)["']/i);
      const latinM = rInner.match(/<a:latin\b[^>]*\btypeface\s*=\s*["']([^"']+)["']/i);
      const fontFaces = [eaM?.[1], latinM?.[1], 'Microsoft YaHei', 'Calibri', 'sans-serif']
        .filter((f) => f && !f.startsWith('+'))
        .map((f) => `"${escapeHtml(f)}"`)
        .join(',');

      const styles = [
        `font-size:${fontPt.toFixed(1)}pt`,
        `color:${color}`,
        fontFaces ? `font-family:${fontFaces}` : '',
        bold ? 'font-weight:700' : '',
        italic ? 'font-style:italic' : '',
        underline || strike ? `text-decoration:${[underline ? 'underline' : '', strike ? 'line-through' : ''].filter(Boolean).join(' ')}` : '',
      ].filter(Boolean).join(';');

      runHtmlParts.push(`<span style="${styles}">${escapeHtml(txt)}</span>`);
    }

    if (!runHtmlParts.length) {
      parasHtml.push('<div class="ppt-p" style="min-height:0.9em"></div>');
    } else {
      const pStyle = `text-align:${textAlign}${indentPx ? `;padding-left:${indentPx}px` : ''}`;
      parasHtml.push(`<div class="ppt-p" style="${pStyle}">${bulletHtml}${runHtmlParts.join('')}</div>`);
    }
  }

  return `<div class="ppt-tx" style="justify-content:${alignItems}">${parasHtml.join('')}</div>`;
}

function renderPptTableHtml(tblXml, boxPx, themeColors) {
  const rows = extractBalancedElements(tblXml, new Set(['a:tr']));
  if (!rows.length) return '';
  const colMatches = [...tblXml.matchAll(/<a:gridCol\b[^>]*\bw\s*=\s*["'](\d+)["']/gi)];
  const totalW = colMatches.reduce((s, m) => s + Number(m[1] || 0), 0);
  const colWidthsPct = totalW > 0
    ? colMatches.map((m) => `${((Number(m[1]) / totalW) * 100).toFixed(2)}%`)
    : [];

  const rowsHtml = [];
  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const tr = rows[rIdx];
    const cells = extractBalancedElements(tr.inner, new Set(['a:tc']));
    const cellsHtml = [];
    for (let cIdx = 0; cIdx < cells.length; cIdx++) {
      const tc = cells[cIdx];
      if (/\bhMerge\s*=\s*["'](?:1|true)["']/i.test(tc.attrs) || /\bvMerge\s*=\s*["'](?:1|true)["']/i.test(tc.attrs)) {
        continue;
      }
      const gridSpan = Math.max(1, parseInt(getTagAttr(tc.attrs, 'gridSpan') || '1', 10) || 1);
      const rowSpan = Math.max(1, parseInt(getTagAttr(tc.attrs, 'rowSpan') || '1', 10) || 1);
      const tcPrM = tc.inner.match(/<a:tcPr\b[^>]*>([\s\S]*?)<\/a:tcPr>/i);
      const tcFillM = tcPrM?.[1]?.match(/<a:solidFill\b[^>]*>([\s\S]*?)<\/a:solidFill>/i);
      const bg = tcFillM ? resolveColorXml(tcFillM[1], themeColors) : (rIdx === 0 ? '#f1f5f9' : '#ffffff');
      const txBodyM = tc.inner.match(/<a:txBody\b[^>]*>([\s\S]*?)<\/a:txBody>/i);
      const innerHtml = txBodyM ? renderPptParagraphsHtml(txBodyM[1], themeColors, '#1e293b', 11) : '';
      const spanAttrs = [
        gridSpan > 1 ? `colspan="${gridSpan}"` : '',
        rowSpan > 1 ? `rowspan="${rowSpan}"` : '',
      ].filter(Boolean).join(' ');
      const widthStyle = colWidthsPct[cIdx] && gridSpan === 1 ? `width:${colWidthsPct[cIdx]};` : '';
      cellsHtml.push(`<td ${spanAttrs} style="${widthStyle}background:${bg || '#ffffff'}">${innerHtml}</td>`);
    }
    rowsHtml.push(`<tr>${cellsHtml.join('')}</tr>`);
  }

  return `<div class="ppt-el" style="left:${boxPx.left}px;top:${boxPx.top}px;width:${boxPx.width}px;height:${boxPx.height}px">
    <table class="ppt-tbl">${rowsHtml.join('')}</table>
  </div>`;
}

function resolveSlideBackgroundStyle(slideXml, relsMap, zip, mediaDir, slideIdx, themeColors) {
  const bgM = slideXml.match(/<p:bg\b[^>]*>([\s\S]*?)<\/p:bg>/i);
  if (!bgM) return 'background:#ffffff';
  const body = bgM[1];
  const blipM = body.match(/<a:blip\b[^>]*\br:embed\s*=\s*["']([^"']+)["']/i);
  if (blipM) {
    const zipTarget = relsMap.get(blipM[1]);
    const entry = zipTarget ? zip.getEntry(zipTarget) : null;
    if (entry) {
      const ext = path.extname(zipTarget).slice(1).toLowerCase() || 'png';
      const outImg = path.join(mediaDir, `bg_${slideIdx}.${ext}`);
      fs.writeFileSync(outImg, entry.getData());
      return `background:url("${escapeHtml(path.basename(outImg))}") center/cover no-repeat`;
    }
  }
  const gradM = body.match(/<a:gradFill\b[^>]*>([\s\S]*?)<\/a:gradFill>/i);
  if (gradM) {
    const stops = [...gradM[1].matchAll(/<a:gs\b[^>]*>([\s\S]*?)<\/a:gs>/gi)]
      .map((m) => resolveColorXml(m[1], themeColors))
      .filter(Boolean);
    if (stops.length >= 2) {
      return `background:linear-gradient(135deg, ${stops[0]}, ${stops[stops.length - 1]})`;
    }
  }
  const solidM = body.match(/<a:solidFill\b[^>]*>([\s\S]*?)<\/a:solidFill>/i);
  const bgColor = solidM ? resolveColorXml(solidM[1], themeColors) : '';
  return `background:${bgColor || '#ffffff'}`;
}

function renderShapeTreeElements(xml, relsMap, zip, mediaDir, slideIdx, themeColors, groupTransform, imgCounter) {
  const parts = [];
  const children = extractBalancedElements(xml, new Set(['p:sp', 'p:pic', 'p:graphicFrame', 'p:grpSp']));

  for (const el of children) {
    if (el.tag === 'p:grpSp') {
      const grpPrM = el.inner.match(/<p:grpSpPr\b[^>]*>([\s\S]*?)<\/p:grpSpPr>/i);
      const rawGrpBox = parseTransformBox(grpPrM?.[1] || '');
      if (!rawGrpBox) continue;
      const mappedParent = mapBoxInGroup(rawGrpBox, groupTransform);
      const nextTransform = {
        parentBox: mappedParent,
        chX: rawGrpBox.chX ?? rawGrpBox.x,
        chY: rawGrpBox.chY ?? rawGrpBox.y,
        chCx: rawGrpBox.chCx ?? rawGrpBox.cx,
        chCy: rawGrpBox.chCy ?? rawGrpBox.cy,
      };
      parts.push(...renderShapeTreeElements(
        el.inner, relsMap, zip, mediaDir, slideIdx, themeColors, nextTransform, imgCounter,
      ));
      continue;
    }

    const spPrM = el.inner.match(/<p:spPr\b[^>]*>([\s\S]*?)<\/p:spPr>/i)
      || el.inner.match(/<p:xfrm\b[^>]*>[\s\S]*?<\/p:xfrm>/i);
    const rawBox = el.tag === 'p:graphicFrame'
      ? (() => {
          const xf = el.inner.match(/<p:xfrm\b([^>]*)>([\s\S]*?)<\/p:xfrm>/i);
          if (!xf) return null;
          return parseTransformBox(`<a:xfrm ${xf[1]}>${xf[2]}</a:xfrm>`);
        })()
      : parseTransformBox(spPrM?.[1] || spPrM?.[0] || '');
    const box = mapBoxInGroup(rawBox, groupTransform);
    if (!box || box.cx <= 0 || box.cy <= 0) continue;

    const boxPx = {
      left: (box.x / EMU_PER_PX).toFixed(1),
      top: (box.y / EMU_PER_PX).toFixed(1),
      width: Math.max(4, box.cx / EMU_PER_PX).toFixed(1),
      height: Math.max(4, box.cy / EMU_PER_PX).toFixed(1),
    };
    const rotStyle = Math.abs(box.rotDeg || 0) > 0.2 ? `transform:rotate(${box.rotDeg.toFixed(1)}deg);` : '';

    if (el.tag === 'p:pic') {
      const blipM = el.inner.match(/<a:blip\b[^>]*\br:embed\s*=\s*["']([^"']+)["']/i);
      const zipTarget = blipM ? relsMap.get(blipM[1]) : '';
      const entry = zipTarget ? zip.getEntry(zipTarget) : null;
      if (!entry) continue;
      const ext = path.extname(zipTarget).slice(1).toLowerCase() || 'png';
      const fileName = `s${slideIdx}_img${++imgCounter.n}.${ext}`;
      fs.writeFileSync(path.join(mediaDir, fileName), entry.getData());
      parts.push(
        `<img class="ppt-el ppt-pic" src="media/${escapeHtml(fileName)}" alt="" ` +
        `style="left:${boxPx.left}px;top:${boxPx.top}px;width:${boxPx.width}px;height:${boxPx.height}px;${rotStyle}" />`,
      );
      continue;
    }

    if (el.tag === 'p:graphicFrame') {
      const tblM = el.inner.match(/<a:tbl\b[^>]*>[\s\S]*<\/a:tbl>/i);
      if (tblM) {
        parts.push(renderPptTableHtml(tblM[0], boxPx, themeColors));
      }
      continue;
    }

    if (el.tag === 'p:sp') {
      const spPrInner = spPrM?.[1] || '';
      const solidM = spPrInner.match(/<a:solidFill\b[^>]*>([\s\S]*?)<\/a:solidFill>/i);
      const noFill = /<a:noFill\b/i.test(spPrInner);
      const fill = !noFill && solidM ? resolveColorXml(solidM[1], themeColors) : '';

      const lnM = spPrInner.match(/<a:ln\b([^>]*)>([\s\S]*?)<\/a:ln>/i);
      let borderCss = '';
      if (lnM && !/<a:noFill\b/i.test(lnM[2])) {
        const lnW = Math.max(1, Math.round((Number(getTagAttr(lnM[1], 'w') || 12700)) / EMU_PER_PX));
        const lnColor = resolveColorXml(lnM[2], themeColors) || '#94a3b8';
        borderCss = `border:${lnW}px solid ${lnColor};`;
      }

      const geomM = spPrInner.match(/<a:prstGeom\b[^>]*\bprst\s*=\s*["']([^"']+)["']/i);
      const prst = geomM?.[1] || '';
      const radiusCss = prst === 'ellipse'
        ? 'border-radius:50%;'
        : (prst === 'roundRect' ? 'border-radius:10px;' : '');

      const txBodyM = el.inner.match(/<p:txBody\b[^>]*>([\s\S]*?)<\/p:txBody>/i);
      const txHtml = txBodyM ? renderPptParagraphsHtml(txBodyM[1], themeColors) : '';
      if (!fill && !borderCss && !txHtml) continue;

      const bgCss = fill ? `background:${fill};` : '';
      parts.push(
        `<div class="ppt-el ppt-sp" style="left:${boxPx.left}px;top:${boxPx.top}px;width:${boxPx.width}px;height:${boxPx.height}px;${bgCss}${borderCss}${radiusCss}${rotStyle}">${txHtml}</div>`,
      );
    }
  }
  return parts;
}

async function convertPptToPdfBuiltin(inputPath, outputPath, opts = {}) {
  const AdmZip = require('adm-zip');
  let zip;
  try {
    zip = new AdmZip(inputPath);
  } catch {
    throw new Error('无法解析该 .pptx 文件（可能已损坏或并非标准 PowerPoint 演示文稿）');
  }

  const presEntry = zip.getEntry('ppt/presentation.xml');
  if (!presEntry) {
    throw new Error('无效的 .pptx 文档（缺少 ppt/presentation.xml）');
  }
  const presXml = presEntry.getData().toString('utf8');
  const presRels = parsePptRels(zip, 'ppt/_rels/presentation.xml.rels', 'ppt');

  const sldSzM = presXml.match(/<p:sldSz\b([^>]*)/i);
  const slideCx = Number(getTagAttr(sldSzM?.[1] || '', 'cx')) || DEFAULT_SLIDE_CX;
  const slideCy = Number(getTagAttr(sldSzM?.[1] || '', 'cy')) || DEFAULT_SLIDE_CY;

  const widthIn = Math.max(2, slideCx / EMU_PER_INCH);
  const heightIn = Math.max(2, slideCy / EMU_PER_INCH);
  const widthPx = Math.round(slideCx / EMU_PER_PX);
  const heightPx = Math.round(slideCy / EMU_PER_PX);

  const slideFiles = [];
  const sldIdListM = presXml.match(/<p:sldIdLst\b[^>]*>([\s\S]*?)<\/p:sldIdLst>/i);
  if (sldIdListM) {
    const idRe = /<p:sldId\b[^>]*\br:id\s*=\s*["']([^"']+)["']/gi;
    let m;
    while ((m = idRe.exec(sldIdListM[1]))) {
      const target = presRels.get(m[1]);
      if (target && zip.getEntry(target)) slideFiles.push(target);
    }
  }
  if (!slideFiles.length) {
    const fallback = zip.getEntries()
      .map((e) => String(e.entryName || '').replace(/\\/g, '/'))
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    slideFiles.push(...fallback);
  }
  if (!slideFiles.length) {
    throw new Error('该 .pptx 文档中未找到任何幻灯片');
  }

  const targetPages = parsePageRange(String(opts.pageRange || '').trim(), slideFiles.length);
  const themeColors = parsePptThemeColors(zip);
  const showPageNum = opts.pageNumbers === 'yes';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vgt_ppt2pdf_'));
  const mediaDir = path.join(tmpDir, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });

  try {
    const slidesHtml = [];
    const imgCounter = { n: 0 };
    for (let i = 0; i < targetPages.length; i++) {
      throwIfTaskCancelled(opts.taskId);
      const slideIdx = targetPages[i];
      const slidePath = slideFiles[slideIdx - 1];
      const slideXml = zip.getEntry(slidePath).getData().toString('utf8');
      const base = path.posix.basename(slidePath);
      const relsPath = `ppt/slides/_rels/${base}.rels`;
      const relsMap = parsePptRels(zip, relsPath, 'ppt/slides');

      const bgStyle = resolveSlideBackgroundStyle(slideXml, relsMap, zip, mediaDir, slideIdx, themeColors);
      const spTreeM = slideXml.match(/<p:spTree\b[^>]*>([\s\S]*?)<\/p:spTree>/i);
      const els = spTreeM
        ? renderShapeTreeElements(spTreeM[1], relsMap, zip, mediaDir, slideIdx, themeColors, null, imgCounter)
        : [];

      const numBadge = showPageNum
        ? `<div class="slide-num">${slideIdx} / ${slideFiles.length}</div>`
        : '';

      slidesHtml.push(
        `<section class="slide" style="${bgStyle.replace(/url\("([^"]+)"\)/, 'url("media/$1")')}">` +
        `${els.join('\n')}${numBadge}</section>`,
      );
      opts.onProgress?.(0.1 + (0.45 * (i + 1)) / targetPages.length);
    }

    const title = path.basename(inputPath, path.extname(inputPath));
    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(title)}</title>
<style>
  @page { size: ${widthIn.toFixed(4)}in ${heightIn.toFixed(4)}in; margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; font-family: "Microsoft YaHei", "Calibri", sans-serif; }
  .slide {
    position: relative;
    width: ${widthPx}px;
    height: ${heightPx}px;
    overflow: hidden;
    page-break-after: always;
    break-after: page;
  }
  .slide:last-child { page-break-after: auto; break-after: auto; }
  .ppt-el { position: absolute; overflow: hidden; }
  .ppt-pic { object-fit: fill; }
  .ppt-sp { display: flex; flex-direction: column; padding: 4px 8px; }
  .ppt-tx { display: flex; flex-direction: column; width: 100%; height: 100%; }
  .ppt-p { margin: 0 0 2px; line-height: 1.3; word-break: break-word; }
  .ppt-bullet { margin-right: 6px; }
  .ppt-tbl { width: 100%; height: 100%; border-collapse: collapse; table-layout: fixed; }
  .ppt-tbl td { border: 1px solid #cbd5e1; padding: 4px 6px; vertical-align: middle; overflow: hidden; }
  .slide-num {
    position: absolute; right: 18px; bottom: 12px;
    font-size: 12px; color: #64748b; background: rgba(255,255,255,0.78);
    padding: 2px 8px; border-radius: 6px;
  }
</style>
</head>
<body>
${slidesHtml.join('\n')}
</body>
</html>`;

    const htmlPath = path.join(tmpDir, 'slides.html');
    fs.writeFileSync(htmlPath, html, 'utf8');

    await renderHtmlFileToPdf(htmlPath, outputPath, {
      customPageSize: { widthIn, heightIn, landscape: widthIn > heightIn },
      customMarginsIn: { top: 0, bottom: 0, left: 0, right: 0 },
      pageNumbers: 'no',
      taskId: opts.taskId,
    });

    opts.onProgress?.(1);
    const pageCount = await getPdfPageCount(outputPath);
    return {
      output: outputPath,
      title,
      pageCount,
      totalSlides: slideFiles.length,
      engineUsed: 'builtin',
      outputSize: fs.statSync(outputPath).size,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  }
}

async function sliceAndWriteNativePdf(pdfBuf, outputPath, pageRange) {
  const rangeStr = String(pageRange || '').trim();
  if (!rangeStr) {
    writeTaskOutput(outputPath, pdfBuf);
    return getPdfPageCount(outputPath);
  }
  const srcDoc = await PDFDocument.load(pdfBuf, { updateMetadata: false });
  const total = srcDoc.getPageCount();
  const targetPages = parsePageRange(rangeStr, total);
  const outDoc = await PDFDocument.create();
  const copied = await outDoc.copyPages(srcDoc, targetPages.map((p) => p - 1));
  for (const pg of copied) outDoc.addPage(pg);
  const outBuf = await outDoc.save({ useObjectStreams: false });
  writeTaskOutput(outputPath, outBuf);
  return targetPages.length;
}

async function convertPptToPdf(inputPath, outputPath, opts = {}) {
  const ext = path.extname(String(inputPath || '')).slice(1).toLowerCase();
  if (ext !== 'pptx' && ext !== 'ppt') {
    throw new Error('请选择 PowerPoint (.pptx / .ppt) 文档');
  }
  const engine = ['auto', 'builtin', 'office'].includes(opts.engine) ? opts.engine : 'auto';
  const pageRange = String(opts.pageRange || '').trim();
  const title = path.basename(inputPath, path.extname(inputPath));

  if (ext === 'ppt') {
    if (engine === 'builtin') {
      throw new Error('旧版 .ppt 二进制格式需使用本机 PowerPoint / WPS / LibreOffice 引擎（请将转换引擎设为“智能双引擎”或另存为 .pptx）');
    }
    const nativeRes = await convertPptToPdfNative(inputPath, opts);
    if (nativeRes.cancelled) throw new Error('任务已取消');
    if (nativeRes.ok) {
      const pageCount = await sliceAndWriteNativePdf(nativeRes.pdfBuf, outputPath, pageRange);
      return {
        output: outputPath,
        title,
        pageCount,
        totalSlides: pageCount,
        engineUsed: nativeRes.engineUsed,
        outputSize: fs.statSync(outputPath).size,
      };
    }
    throw new Error('转换旧版 .ppt 需本机已激活可用的 PowerPoint、WPS 或 LibreOffice；当前未检测到可用组件或组件无响应，请先另存为 .pptx');
  }

  if (engine === 'office') {
    const nativeRes = await convertPptToPdfNative(inputPath, opts);
    if (nativeRes.cancelled) throw new Error('任务已取消');
    if (nativeRes.ok) {
      const pageCount = await sliceAndWriteNativePdf(nativeRes.pdfBuf, outputPath, pageRange);
      return {
        output: outputPath,
        title,
        pageCount,
        totalSlides: pageCount,
        engineUsed: nativeRes.engineUsed,
        outputSize: fs.statSync(outputPath).size,
      };
    }
    if (nativeRes.broken) {
      throw new Error('本机 PowerPoint / WPS 组件无响应已自动保护终止，请关闭弹窗或切换为「智能双引擎 / 内置离线引擎」');
    }
    throw new Error('未检测到可用的本机 PowerPoint / WPS / LibreOffice 原生引擎，请切换为「智能双引擎」或「内置离线引擎」');
  }

  const preferBuiltin = opts.pageNumbers === 'yes';
  if (engine === 'auto' && !preferBuiltin) {
    const nativeRes = await convertPptToPdfNative(inputPath, opts);
    if (nativeRes.cancelled) throw new Error('任务已取消');
    if (nativeRes.ok) {
      const pageCount = await sliceAndWriteNativePdf(nativeRes.pdfBuf, outputPath, pageRange);
      return {
        output: outputPath,
        title,
        pageCount,
        totalSlides: pageCount,
        engineUsed: nativeRes.engineUsed,
        outputSize: fs.statSync(outputPath).size,
      };
    }
  }

  return convertPptToPdfBuiltin(inputPath, outputPath, opts);
}

// ---------------------------------------------------------------------------
// 2. PPTX 打包器与 PDF → PPT (.pptx)
// ---------------------------------------------------------------------------

function buildPptxArchive({ slides, slideCx = DEFAULT_SLIDE_CX, slideCy = DEFAULT_SLIDE_CY, title = 'Presentation', mediaFiles = [] }) {
  const zip = new AdmZip();

  const mediaExtensions = Array.from(new Set(mediaFiles.map((m) => m.ext)));
  const mediaTypes = mediaExtensions.map((ext) => {
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext || 'png'}`;
    return `<Default Extension="${ext}" ContentType="${mime}"/>`;
  }).join('\n  ');

  const slideOverrides = slides.map((_s, idx) =>
    `<Override PartName="/ppt/slides/slide${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
  ).join('\n  ');

  zip.addFile('[Content_Types].xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${mediaTypes}
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
  <Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>
  <Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>
  <Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>
  ${slideOverrides}
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`, 'utf8'));

  zip.addFile('_rels/.rels', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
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
  <Slides>${slides.length}</Slides>
</Properties>`, 'utf8'));

  const presRels = [
    '<Relationship Id="rIdMaster1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
    '<Relationship Id="rIdTheme1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>',
    '<Relationship Id="rIdPresProps" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps" Target="presProps.xml"/>',
    '<Relationship Id="rIdViewProps" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps" Target="viewProps.xml"/>',
    '<Relationship Id="rIdTableStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/>',
    ...slides.map((_s, idx) =>
      `<Relationship Id="rIdSlide${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${idx + 1}.xml"/>`),
  ];

  zip.addFile('ppt/_rels/presentation.xml.rels', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${presRels.join('\n  ')}
</Relationships>`, 'utf8'));

  const sldIdsXml = slides.map((_s, idx) => `<p:sldId id="${256 + idx}" r:id="rIdSlide${idx + 1}"/>`).join('');
  zip.addFile('ppt/presentation.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdMaster1"/></p:sldMasterIdLst>
  <p:sldIdLst>${sldIdsXml}</p:sldIdLst>
  <p:sldSz cx="${Math.round(slideCx)}" cy="${Math.round(slideCy)}"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`, 'utf8'));

  zip.addFile('ppt/presProps.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presProps xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`, 'utf8'));

  zip.addFile('ppt/viewProps.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:viewProps xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`, 'utf8'));

  zip.addFile('ppt/tableStyles.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`, 'utf8'));

  zip.addFile('ppt/theme/theme1.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="MediaKilnTheme">
  <a:themeElements>
    <a:clrScheme name="Office">
      <a:dk1><a:srgbClr val="1E293B"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="334155"/></a:dk2>
      <a:lt2><a:srgbClr val="F1F5F9"/></a:lt2>
      <a:accent1><a:srgbClr val="4F46E5"/></a:accent1>
      <a:accent2><a:srgbClr val="0EA5E9"/></a:accent2>
      <a:accent3><a:srgbClr val="10B981"/></a:accent3>
      <a:accent4><a:srgbClr val="F59E0B"/></a:accent4>
      <a:accent5><a:srgbClr val="EF4444"/></a:accent5>
      <a:accent6><a:srgbClr val="8B5CF6"/></a:accent6>
      <a:hlink><a:srgbClr val="2563EB"/></a:hlink>
      <a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="Office">
      <a:majorFont><a:latin typeface="Calibri"/><a:ea typeface="微软雅黑"/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="微软雅黑"/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Office">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`, 'utf8'));

  zip.addFile('ppt/slideMasters/_rels/slideMaster1.xml.rels', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`, 'utf8'));

  zip.addFile('ppt/slideMasters/slideMaster1.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`, 'utf8'));

  zip.addFile('ppt/slideLayouts/_rels/slideLayout1.xml.rels', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`, 'utf8'));

  zip.addFile('ppt/slideLayouts/slideLayout1.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">
  <p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>
</p:sldLayout>`, 'utf8'));

  for (let i = 0; i < slides.length; i++) {
    const s = slides[i];
    const rels = [
      '<Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
      ...(s.rels || []).map((r) =>
        `<Relationship Id="${r.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${r.filename}"/>`),
    ];
    zip.addFile(`ppt/slides/_rels/slide${i + 1}.xml.rels`, Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${rels.join('\n  ')}
</Relationships>`, 'utf8'));

    zip.addFile(`ppt/slides/slide${i + 1}.xml`, Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      ${s.xmlBody}
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`, 'utf8'));
  }

  for (const m of mediaFiles) {
    zip.addFile(`ppt/media/${m.filename}`, m.buffer);
  }

  return zip.toBuffer();
}

function buildPptPicXml(id, rId, name, x, y, cx, cy) {
  return `<p:pic>
  <p:nvPicPr><p:cNvPr id="${id}" name="${escapeXml(name)}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>
  <p:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
  <p:spPr>
    <a:xfrm><a:off x="${Math.round(x)}" y="${Math.round(y)}"/><a:ext cx="${Math.max(12700, Math.round(cx))}" cy="${Math.max(12700, Math.round(cy))}"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
  </p:spPr>
</p:pic>`;
}

function buildPptRunsXml(runs, fontPt, defaultColor = '1E293B') {
  const sz = Math.min(9600, Math.max(600, Math.round(fontPt * 100)));
  const list = Array.isArray(runs) && runs.length ? runs : [{ text: '', bold: false, colorHex: '' }];
  return list.filter((r) => r && r.text).map((r) => {
    const hex = /^[0-9a-f]{6}$/i.test(r.colorHex || '') ? r.colorHex.toUpperCase() : defaultColor;
    return `<a:r>
      <a:rPr lang="zh-CN" sz="${sz}" b="${r.bold ? '1' : '0'}" dirty="0">
        <a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>
        <a:latin typeface="Calibri"/>
        <a:ea typeface="微软雅黑"/>
      </a:rPr>
      <a:t>${escapeXml(r.text)}</a:t>
    </a:r>`;
  }).join('');
}

function buildPptTextBoxXml(id, name, x, y, cx, cy, paragraphs) {
  const parasXml = paragraphs.map((p) => {
    const runsXml = buildPptRunsXml(p.runs, p.fontPt || 12);
    return `<a:p>${runsXml || '<a:endParaRPr lang="zh-CN" sz="1200"/>'}</a:p>`;
  }).join('');
  return `<p:sp>
  <p:nvSpPr><p:cNvPr id="${id}" name="${escapeXml(name)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
  <p:spPr>
    <a:xfrm><a:off x="${Math.round(x)}" y="${Math.round(y)}"/><a:ext cx="${Math.max(127000, Math.round(cx))}" cy="${Math.max(127000, Math.round(cy))}"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
    <a:noFill/>
  </p:spPr>
  <p:txBody>
    <a:bodyPr wrap="square" lIns="36000" tIns="18000" rIns="36000" bIns="18000"/>
    <a:lstStyle/>
    ${parasXml}
  </p:txBody>
</p:sp>`;
}

function buildPptTableXml(id, name, table, coordMapper) {
  const { x, y, cx, cy } = coordMapper.box(table.x, table.yBot, table.x2 - table.x, table.yTop - table.yBot);
  const colWidthsPt = table.colWidthsPt?.length ? table.colWidthsPt : [100];
  const totalPt = colWidthsPt.reduce((s, w) => s + w, 0) || 1;
  const colEmu = colWidthsPt.map((w) => Math.max(127000, Math.round((w / totalPt) * cx)));
  const gridColsXml = colEmu.map((w) => `<a:gridCol w="${w}"/>`).join('');

  const numRows = table.rows.length;
  const numCols = colWidthsPt.length;
  const rowH = Math.max(180000, Math.round(cy / Math.max(1, numRows)));

  // Precompute vertical merge span counts
  const rowSpanAt = Array.from({ length: numRows }, () => new Array(numCols).fill(1));
  for (let c = 0; c < numCols; c++) {
    for (let r = 0; r < numRows; r++) {
      const cell = table.rows[r]?.[c];
      if (cell && cell.vMerge === 'restart') {
        let span = 1;
        while (r + span < numRows && table.rows[r + span]?.[c]?.vMerge === 'continue') span++;
        rowSpanAt[r][c] = span;
      }
    }
  }

  const trsXml = [];
  for (let r = 0; r < numRows; r++) {
    const tcs = [];
    for (let c = 0; c < numCols; c++) {
      const cell = table.rows[r]?.[c];
      if (!cell) {
        tcs.push(`<a:tc hMerge="1"><a:txBody><a:bodyPr/><a:lstStyle/><a:p/></a:txBody><a:tcPr/></a:tc>`);
        continue;
      }
      const attrs = [];
      const colSpan = Math.max(1, cell.colSpan || 1);
      const rSpan = rowSpanAt[r][c] || 1;
      if (colSpan > 1) attrs.push(`gridSpan="${colSpan}"`);
      if (rSpan > 1) attrs.push(`rowSpan="${rSpan}"`);
      if (cell.vMerge === 'continue') attrs.push('vMerge="1"');

      const paras = (cell.blocks || []).map((b) =>
        `<a:p>${buildPptRunsXml(b.runs || [{ text: b.text || '', bold: r === 0 }], 10.5)}</a:p>`,
      ).join('') || '<a:p/>';
      const fillHex = r === 0 ? 'F1F5F9' : 'FFFFFF';
      const border = '<a:solidFill><a:srgbClr val="CBD5E1"/></a:solidFill>';
      tcs.push(`<a:tc${attrs.length ? ' ' + attrs.join(' ') : ''}>
        <a:txBody><a:bodyPr lIns="45720" rIns="45720" tIns="27432" bIns="27432"/><a:lstStyle/>${paras}</a:txBody>
        <a:tcPr>
          <a:lnL w="12700">${border}</a:lnL><a:lnR w="12700">${border}</a:lnR>
          <a:lnT w="12700">${border}</a:lnT><a:lnB w="12700">${border}</a:lnB>
          <a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>
        </a:tcPr>
      </a:tc>`);
      for (let extra = 1; extra < colSpan; extra++) {
        tcs.push(`<a:tc hMerge="1"><a:txBody><a:bodyPr/><a:lstStyle/><a:p/></a:txBody><a:tcPr/></a:tc>`);
      }
    }
    trsXml.push(`<a:tr h="${rowH}">${tcs.join('')}</a:tr>`);
  }

  return `<p:graphicFrame>
  <p:nvGraphicFramePr><p:cNvPr id="${id}" name="${escapeXml(name)}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>
  <p:xfrm><a:off x="${Math.round(x)}" y="${Math.round(y)}"/><a:ext cx="${Math.max(127000, Math.round(cx))}" cy="${Math.max(127000, Math.round(cy))}"/></p:xfrm>
  <a:graphic>
    <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
      <a:tbl>
        <a:tblPr firstRow="1" bandRow="1"/>
        <a:tblGrid>${gridColsXml}</a:tblGrid>
        ${trsXml.join('')}
      </a:tbl>
    </a:graphicData>
  </a:graphic>
</p:graphicFrame>`;
}

function buildPptTextBlocksFromFragments(fragments, pageBox) {
  const rawLines = groupFragmentsToVisualLines(fragments);
  if (!rawLines.length) return [];

  // Split horizontally wide gaps (so columns/labels don't stretch across the slide)
  const segs = [];
  for (const ln of rawLines) {
    const bodyFs = ln.maxFont || 11;
    const splitGap = Math.max(20, bodyFs * 2.0);
    let cur = [];
    let prevEnd = null;
    for (const it of ln.items) {
      const w = it.width || estimateTextWidthPt(it.text, it.fontSize || bodyFs);
      if (prevEnd !== null && it.x - prevEnd >= splitGap) {
        segs.push({ y: ln.y, maxFont: bodyFs, items: cur });
        cur = [it];
      } else {
        cur.push(it);
      }
      prevEnd = Math.max(prevEnd || 0, it.x + w);
    }
    if (cur.length) segs.push({ y: ln.y, maxFont: bodyFs, items: cur });
  }

  const lines = segs.map((s) => {
    const { text, runs } = joinLineItemsToRuns(s.items);
    const minX = s.items.reduce((m, it) => Math.min(m, it.x), Infinity);
    const maxX = s.items.reduce((m, it) => Math.max(m, it.endX || (it.x + estimateTextWidthPt(it.text, it.fontSize))), -Infinity);
    return {
      text,
      runs,
      y: s.y,
      x: Number.isFinite(minX) ? minX : 0,
      x2: Number.isFinite(maxX) ? maxX : 0,
      fontSize: s.maxFont,
    };
  }).filter((l) => l.text);

  lines.sort((a, b) => (Math.abs(b.y - a.y) > 2 ? b.y - a.y : a.x - b.x));

  const boxes = [];
  for (const ln of lines) {
    const prev = boxes[boxes.length - 1];
    const aligned = prev && Math.abs(prev.x - ln.x) <= 18 && Math.abs(prev.fontSize - ln.fontSize) <= 2.5;
    const gap = prev ? prev.lastY - ln.y : Infinity;
    if (prev && aligned && gap >= 0 && gap <= ln.fontSize * 1.9) {
      prev.paragraphs.push({ runs: ln.runs, fontPt: ln.fontSize });
      prev.lastY = ln.y;
      prev.yBot = Math.min(prev.yBot, ln.y - ln.fontSize * 0.35);
      prev.x = Math.min(prev.x, ln.x);
      prev.x2 = Math.max(prev.x2, ln.x2);
    } else {
      boxes.push({
        x: ln.x,
        x2: Math.max(ln.x + 24, ln.x2),
        yTop: ln.y + ln.fontSize * 1.15,
        yBot: ln.y - ln.fontSize * 0.35,
        lastY: ln.y,
        fontSize: ln.fontSize,
        paragraphs: [{ runs: ln.runs, fontPt: ln.fontSize }],
      });
    }
  }
  return boxes;
}

function buildOcrSlideBoxes(ocrLines, slideCx, slideCy) {
  const cleaned = (ocrLines || [])
    .map((l) => ({
      text: cleanOcrLineText(l.text),
      bounds: Array.isArray(l.bounds) && l.bounds.length === 4 ? l.bounds : null,
      x: Number(l.x) || 0,
      y: Number(l.y) || 0,
      h: Math.max(10, Number(l.h) || 18),
    }))
    .filter((l) => l.text);
  if (!cleaned.length) return [];

  cleaned.sort((a, b) => {
    const ay = a.bounds ? a.bounds[1] : a.y;
    const by = b.bounds ? b.bounds[1] : b.y;
    return Math.abs(ay - by) > 0.008 ? ay - by : (a.bounds?.[0] ?? a.x) - (b.bounds?.[0] ?? b.x);
  });

  const boxes = [];
  for (const ln of cleaned) {
    const left = ln.bounds ? ln.bounds[0] * slideCx : slideCx * 0.06;
    const top = ln.bounds ? ln.bounds[1] * slideCy : slideCy * 0.08;
    const right = ln.bounds ? ln.bounds[2] * slideCx : slideCx * 0.94;
    const bottom = ln.bounds ? ln.bounds[3] * slideCy : top + slideCy * 0.05;
    const hEmu = Math.max(160000, bottom - top);
    const fontPt = Math.min(48, Math.max(9, (hEmu / EMU_PER_PT) * 0.72));

    const prev = boxes[boxes.length - 1];
    const aligned = prev && Math.abs(prev.x - left) <= slideCx * 0.03 && Math.abs(prev.fontPt - fontPt) <= 3;
    const vGap = prev ? top - prev.bottom : Infinity;
    if (prev && aligned && vGap >= -hEmu * 0.2 && vGap <= hEmu * 1.1) {
      prev.paragraphs.push({ runs: [{ text: ln.text, bold: false, colorHex: '1E293B' }], fontPt });
      prev.x = Math.min(prev.x, left);
      prev.right = Math.max(prev.right, right);
      prev.bottom = Math.max(prev.bottom, bottom);
    } else {
      boxes.push({
        x: left,
        y: top,
        right,
        bottom,
        fontPt,
        paragraphs: [{ runs: [{ text: ln.text, bold: fontPt >= 18, colorHex: '1E293B' }], fontPt }],
      });
    }
  }
  return boxes;
}

function resolveSlideCanvasSize(slideSize, firstPage) {
  if (slideSize === '16:9') return { slideCx: 12192000, slideCy: 6858000 };
  if (slideSize === '4:3') return { slideCx: 9144000, slideCy: 6858000 };
  if (!firstPage) return { slideCx: DEFAULT_SLIDE_CX, slideCy: DEFAULT_SLIDE_CY };
  const eff = getEffectivePageSize(firstPage);
  let cx = eff.width * EMU_PER_PT;
  let cy = eff.height * EMU_PER_PT;
  const maxEmu = 56 * EMU_PER_INCH;
  const minEmu = 1 * EMU_PER_INCH;
  if (cx > maxEmu || cy > maxEmu) {
    const s = maxEmu / Math.max(cx, cy);
    cx *= s;
    cy *= s;
  }
  if (cx < minEmu || cy < minEmu) {
    const s = minEmu / Math.min(cx, cy);
    cx *= s;
    cy *= s;
  }
  return { slideCx: Math.round(cx), slideCy: Math.round(cy) };
}

function createCoordMapper(pageBox, slideCx, slideCy) {
  const pw = Math.max(1, pageBox.width || 595);
  const ph = Math.max(1, pageBox.height || 842);
  const scale = Math.min(slideCx / pw, slideCy / ph);
  const offsetX = (slideCx - pw * scale) / 2;
  const offsetY = (slideCy - ph * scale) / 2;

  return {
    scalePt: scale / EMU_PER_PT,
    box(pdfX, pdfYBot, pdfW, pdfH) {
      const x = offsetX + (pdfX - (pageBox.x || 0)) * scale;
      const pdfTop = pdfYBot + pdfH;
      const y = offsetY + ((pageBox.y || 0) + ph - pdfTop) * scale;
      return {
        x,
        y,
        cx: Math.max(12700, pdfW * scale),
        cy: Math.max(12700, pdfH * scale),
      };
    },
  };
}

async function convertPdfToPpt(inputPath, outputPath, opts = {}) {
  const mode = ['editable', 'layout', 'ocr'].includes(opts.mode) ? opts.mode : 'editable';
  const slideSize = ['auto', '16:9', '4:3'].includes(opts.slideSize) ? opts.slideSize : 'auto';
  const ocrLang = ['auto', 'zh', 'en'].includes(opts.ocrLang) ? opts.ocrLang : 'auto';
  const dpiScale = Math.min(Math.max(Number(opts.dpiScale) || 2, 1.5), 3);
  const pageRange = String(opts.pageRange || '').trim();
  const taskId = opts.taskId || null;
  const onProgress = opts.onProgress || null;

  onProgress?.(0.05);
  const { doc } = await loadPdfSafe(inputPath);
  const totalPages = doc.getPageCount();
  const targetPages = parsePageRange(pageRange, totalPages);
  const title = path.basename(inputPath, path.extname(inputPath));
  const allPages = doc.getPages();
  const { slideCx, slideCy } = resolveSlideCanvasSize(slideSize, allPages[targetPages[0] - 1]);

  if (mode === 'layout') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vgt_pdf2ppt_lay_'));
    try {
      const pngs = await renderPdfPagesToPngs(inputPath, tmpDir, {
        pages: targetPages,
        scale: dpiScale,
        taskId,
        onProgress: (r) => onProgress?.(0.08 + r * 0.5),
      });

      const slides = [];
      const mediaFiles = [];
      for (let i = 0; i < pngs.length; i++) {
        throwIfTaskCancelled(taskId);
        const jpgPath = path.join(tmpDir, `slide_${i + 1}.jpg`);
        await runFfmpeg(taskId, [
          '-i', pngs[i],
          '-filter_complex',
          '[0:v]setsar=1,format=rgba,split[__fg][__bgsrc];[__bgsrc]drawbox=x=0:y=0:w=iw:h=ih:color=0xffffff@1:t=fill[__bg];[__bg][__fg]overlay=0:0:shortest=1:format=rgb,format=rgb24[vout]',
          '-map', '[vout]',
          '-map_metadata', '-1',
          '-c:v', 'mjpeg', '-q:v', '3', '-update', '1', '-frames:v', '1',
          jpgPath,
        ], { totalDuration: 0 });
        const jpgBuf = fs.readFileSync(jpgPath);
        let dims = getJpegDimensions(jpgBuf);
        if (!dims) {
          const info = await probe(jpgPath);
          dims = { width: info.width || 1000, height: info.height || 750 };
        }
        const filename = `slide_${String(i + 1).padStart(4, '0')}.jpg`;
        const rId = 'rIdImg1';
        mediaFiles.push({ filename, buffer: jpgBuf, ext: 'jpg' });
        const scale = Math.min(slideCx / Math.max(1, dims.width), slideCy / Math.max(1, dims.height));
        const cx = Math.round(dims.width * scale);
        const cy = Math.round(dims.height * scale);
        const x = Math.round((slideCx - cx) / 2);
        const y = Math.round((slideCy - cy) / 2);
        slides.push({
          rels: [{ rId, filename }],
          xmlBody: buildPptPicXml(2, rId, filename, x, y, cx, cy),
        });
        onProgress?.(0.6 + (0.3 * (i + 1)) / pngs.length);
      }

      const pptxBuf = buildPptxArchive({ slides, slideCx, slideCy, title, mediaFiles });
      writeTaskOutput(outputPath, pptxBuf);
      onProgress?.(1);
      return {
        output: outputPath,
        mode,
        slideSize,
        pageCount: targetPages.length,
        totalPages,
        nativePages: 0,
        ocrPages: 0,
        tableCount: 0,
        imageCount: slides.length,
        outputSize: pptxBuf.length,
      };
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  const pagePlans = [];
  const needOcrIndices = [];
  let nativePages = 0;

  if (mode === 'editable') {
    const context = doc.context;
    const imageCache = new Map();

    for (let idx = 0; idx < targetPages.length; idx++) {
      throwIfTaskCancelled(taskId);
      const pNum = targetPages[idx];
      const page = allPages[pNum - 1];
      const cropBox = page.getCropBox() || page.getMediaBox();
      const pageBox = {
        x: cropBox?.x || 0,
        y: cropBox?.y || 0,
        width: cropBox?.width || 595,
        height: cropBox?.height || 842,
      };
      const resources = page.node.Resources()
        || context.lookup(page.node.getInheritableAttribute(PDFName.of('Resources')));
      const buf = getPageContentsBuffer(context, page.node);
      const parsed = buf.length
        ? extractPageStructuredElements(context, buf, resources, [1, 0, 0, 1, 0, 0], 0, imageCache)
        : { fragments: [], hSegments: [], vSegments: [], images: [] };

      const { tables, consumedIds } = extractTablesFromPage(
        parsed.fragments,
        parsed.hSegments,
        parsed.vSegments,
        pageBox.width,
      );
      const remFrags = parsed.fragments.filter((f) => !consumedIds.has(f.id));
      const textBoxes = buildPptTextBlocksFromFragments(remFrags, pageBox);

      const nativeText = [
        ...textBoxes.map((b) => b.paragraphs.map((p) => p.runs.map((r) => r.text).join('')).join('')),
        ...tables.flatMap((t) => t.rows.flatMap((r) => r.flatMap((c) => (c.blocks || []).map((b) => b.text || '')))),
      ].join('');
      const hasReadable = nativeText.trim().length > 0 && !isGarbledText(nativeText);

      if (!hasReadable) {
        pagePlans.push({ pageNum: pNum, pageBox, textBoxes: [], tables: [], rawImages: parsed.images, ocrLines: null });
        needOcrIndices.push(idx);
      } else {
        const filteredImgs = parsed.images.filter(
          (img) => !(img.dispW >= pageBox.width * 0.9 && img.dispH >= pageBox.height * 0.9),
        );
        pagePlans.push({ pageNum: pNum, pageBox, textBoxes, tables, rawImages: filteredImgs, ocrLines: null });
        nativePages++;
      }
      onProgress?.(0.08 + (0.25 * (idx + 1)) / targetPages.length);
    }
  } else {
    for (let idx = 0; idx < targetPages.length; idx++) {
      pagePlans.push({ pageNum: targetPages[idx], pageBox: null, textBoxes: [], tables: [], rawImages: [], ocrLines: [] });
      needOcrIndices.push(idx);
    }
  }

  let ocrPages = 0;
  if (needOcrIndices.length) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vgt_pdf2ppt_ocr_'));
    try {
      const ocrPageNums = needOcrIndices.map((idx) => targetPages[idx]);
      const pngs = await renderPdfPagesToPngs(inputPath, tmpDir, {
        pages: ocrPageNums,
        scale: 2,
        taskId,
        onProgress: (r) => onProgress?.(0.35 + r * 0.25),
      });
      const ocrResults = await runWinRtOcrOnImages(pngs, {
        ocrLang,
        taskId,
        includeBounds: true,
        onProgress: (r) => onProgress?.(0.6 + r * 0.32),
      });
      for (let i = 0; i < needOcrIndices.length; i++) {
        const idx = needOcrIndices[i];
        const pg = pagePlans[idx];
        pg.ocrLines = ocrResults[i] || [];
        if (pg.rawImages?.length && pg.pageBox) {
          const pw = pg.pageBox.width || 595;
          const ph = pg.pageBox.height || 842;
          if (pg.ocrLines.length) {
            pg.rawImages = pg.rawImages.filter((img) => img.dispW * img.dispH < pw * ph * 0.8);
          }
        }
        ocrPages++;
      }
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  const slides = [];
  const mediaFiles = [];
  let imgSeq = 0;
  let totalTables = 0;
  let totalImages = 0;

  for (let sIdx = 0; sIdx < pagePlans.length; sIdx++) {
    const pg = pagePlans[sIdx];
    const rels = [];
    const shapes = [];
    let nextShapeId = 2;

    if (pg.pageBox) {
      const mapper = createCoordMapper(pg.pageBox, slideCx, slideCy);

      for (const img of pg.rawImages || []) {
        imgSeq++;
        totalImages++;
        const ext = img.ext === 'jpeg' ? 'jpg' : (img.ext || 'png');
        const filename = `img_${String(imgSeq).padStart(4, '0')}.${ext}`;
        const rId = `rIdImg${rels.length + 1}`;
        mediaFiles.push({ filename, buffer: img.buffer, ext });
        rels.push({ rId, filename });
        const box = mapper.box(img.x, img.yBot, img.dispW, img.dispH);
        shapes.push(buildPptPicXml(nextShapeId++, rId, filename, box.x, box.y, box.cx, box.cy));
      }

      for (const tbl of pg.tables || []) {
        totalTables++;
        shapes.push(buildPptTableXml(nextShapeId++, `Table_${totalTables}`, tbl, mapper));
      }

      for (const tb of pg.textBoxes || []) {
        const box = mapper.box(tb.x, tb.yBot, tb.x2 - tb.x, tb.yTop - tb.yBot);
        const paddedW = Math.min(slideCx - Math.max(0, box.x), box.cx * 1.12 + 120000);
        const scaledParas = tb.paragraphs.map((p) => ({
          ...p,
          fontPt: Math.max(8, (p.fontPt || 12) * mapper.scalePt),
        }));
        shapes.push(buildPptTextBoxXml(
          nextShapeId++,
          `TextBox_${nextShapeId}`,
          Math.max(0, box.x),
          Math.max(0, box.y),
          paddedW,
          Math.max(180000, box.cy * 1.15),
          scaledParas,
        ));
      }
    }

    if (pg.ocrLines && pg.ocrLines.length) {
      const ocrBoxes = buildOcrSlideBoxes(pg.ocrLines, slideCx, slideCy);
      for (const ob of ocrBoxes) {
        const w = Math.min(slideCx - ob.x, (ob.right - ob.x) * 1.1 + 120000);
        const h = Math.max(180000, (ob.bottom - ob.y) * 1.15);
        shapes.push(buildPptTextBoxXml(nextShapeId++, `OcrBox_${nextShapeId}`, ob.x, ob.y, w, h, ob.paragraphs));
      }
    }

    slides.push({ rels, xmlBody: shapes.join('\n') });
  }

  const pptxBuf = buildPptxArchive({ slides, slideCx, slideCy, title, mediaFiles });
  writeTaskOutput(outputPath, pptxBuf);
  onProgress?.(1);

  return {
    output: outputPath,
    mode,
    slideSize,
    pageCount: targetPages.length,
    totalPages,
    nativePages,
    ocrPages,
    tableCount: totalTables,
    imageCount: totalImages,
    outputSize: pptxBuf.length,
  };
}

module.exports = {
  convertPptToPdf,
  convertPdfToPpt,
  buildPptxArchive,
};
