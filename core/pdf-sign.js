'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { degrees } = require('pdf-lib');
const { Resvg } = require('@resvg/resvg-js');
const { parsePageRange } = require('./pdf-engine');
const { runFfmpeg, throwIfTaskCancelled, writeTaskOutput } = require('./runner');
const { normalizeHexColor } = require('./utils');
const {
  loadPdfSafe,
  getEffectivePageSize,
  escapeXml,
  renderTextPngWithResvg,
} = require('./pdf-office');

// ---------------------------------------------------------------------------
// 1. SVG 印章生成（圆形公章 / 方形审批章 / 文字签名）
// ---------------------------------------------------------------------------

function buildStarPoints(cx, cy, outerR, innerR) {
  const pts = [];
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const rad = ((-90 + i * 36) * Math.PI) / 180;
    pts.push(`${(cx + r * Math.cos(rad)).toFixed(2)},${(cy + r * Math.sin(rad)).toFixed(2)}`);
  }
  return pts.join(' ');
}

function renderStampPng({
  stampStyle = 'circle',
  stampText = '电子签章专用章',
  stampSubText = '',
  stampColor = '#dc2626',
} = {}) {
  const mainText = String(stampText || '电子签章专用章').trim() || '电子签章专用章';
  const subText = String(stampSubText || '').trim();
  const colorHex = normalizeHexColor(stampColor, 'dc2626');
  const style = ['circle', 'rect', 'text'].includes(stampStyle) ? stampStyle : 'circle';

  let svg;
  if (style === 'circle') {
    const size = 420;
    const cx = 210;
    const cy = 210;
    const chars = Array.from(mainText);
    const arcDeg = Math.min(240, Math.max(90, chars.length * 22));
    const step = chars.length > 1 ? arcDeg / (chars.length - 1) : 0;
    const startDeg = -arcDeg / 2;
    const textR = 142;
    const charFontSize = chars.length > 12 ? 28 : (chars.length > 8 ? 33 : 38);

    const charEls = chars.map((ch, idx) => {
      const deg = chars.length === 1 ? 0 : startDeg + idx * step;
      const rad = (deg * Math.PI) / 180;
      const x = cx + textR * Math.sin(rad);
      const y = cy - textR * Math.cos(rad);
      return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle" dominant-baseline="central" ` +
        `transform="rotate(${deg.toFixed(1)} ${x.toFixed(1)} ${y.toFixed(1)})" ` +
        `font-family="SimSun, Microsoft YaHei, SimHei, serif" font-size="${charFontSize}" font-weight="700" ` +
        `fill="#${colorHex}">${escapeXml(ch)}</text>`;
    }).join('');

    const subEl = subText
      ? `<text x="${cx}" y="316" text-anchor="middle" dominant-baseline="middle" ` +
        `font-family="Microsoft YaHei, SimHei, sans-serif" font-size="${subText.length > 10 ? 22 : 26}" font-weight="700" ` +
        `fill="#${colorHex}">${escapeXml(subText)}</text>`
      : '';

    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
      <circle cx="${cx}" cy="${cy}" r="194" fill="none" stroke="#${colorHex}" stroke-width="11"/>
      <circle cx="${cx}" cy="${cy}" r="180" fill="none" stroke="#${colorHex}" stroke-width="2.5"/>
      <polygon points="${buildStarPoints(cx, cy, 52, 20)}" fill="#${colorHex}"/>
      ${charEls}
      ${subEl}
    </svg>`;
  } else if (style === 'rect') {
    const mainLen = Math.max(mainText.length, subText.length);
    const width = Math.max(300, Math.min(720, mainLen * 44 + 80));
    const height = subText ? 176 : 126;
    const subEl = subText
      ? `<text x="${width / 2}" y="128" text-anchor="middle" dominant-baseline="middle" ` +
        `font-family="Microsoft YaHei, SimHei, sans-serif" font-size="24" font-weight="600" ` +
        `fill="#${colorHex}">${escapeXml(subText)}</text>`
      : '';
    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
      <rect x="8" y="8" width="${width - 16}" height="${height - 16}" rx="14" fill="none" stroke="#${colorHex}" stroke-width="8"/>
      <rect x="18" y="18" width="${width - 36}" height="${height - 36}" rx="8" fill="none" stroke="#${colorHex}" stroke-width="2"/>
      <text x="${width / 2}" y="${subText ? 66 : height / 2 + 2}" text-anchor="middle" dominant-baseline="middle" ` +
        `font-family="Microsoft YaHei, SimHei, sans-serif" font-size="38" font-weight="700" ` +
        `fill="#${colorHex}">${escapeXml(mainText)}</text>
      ${subEl}
    </svg>`;
  } else {
    const width = Math.max(240, Math.min(760, mainText.length * 64 + 80));
    const height = subText ? 164 : 124;
    const subEl = subText
      ? `<text x="${width / 2}" y="130" text-anchor="middle" dominant-baseline="middle" ` +
        `font-family="Microsoft YaHei, sans-serif" font-size="22" font-weight="500" ` +
        `fill="#${colorHex}">${escapeXml(subText)}</text>`
      : '';
    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
      <text x="${width / 2}" y="62" text-anchor="middle" dominant-baseline="middle" font-style="italic" ` +
        `font-family="KaiTi, STKaiti, FangSong, Microsoft YaHei, serif" font-size="52" font-weight="700" ` +
        `fill="#${colorHex}">${escapeXml(mainText)}</text>
      <path d="M 24 96 Q ${width / 2} 108 ${width - 24} 92" fill="none" stroke="#${colorHex}" stroke-width="4" stroke-linecap="round"/>
      ${subEl}
    </svg>`;
  }

  const r = new Resvg(svg, { font: { loadSystemFonts: true, defaultFontFamily: 'Microsoft YaHei' } });
  const rendered = r.render();
  return { png: rendered.asPng(), width: rendered.width, height: rendered.height };
}

function formatLocalDate() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function prepareImageSignBuffer(signImagePath, removeWhiteBg, taskId) {
  if (!signImagePath || !fs.existsSync(signImagePath)) {
    throw new Error('请选择有效的签名或印章图片文件');
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vgt_sign_img_'));
  const outPng = path.join(tmpDir, 'sign.png');
  try {
    const vf = removeWhiteBg !== 'keep'
      ? 'format=rgba,colorkey=0xffffff:0.18:0.08'
      : 'format=rgba';
    await runFfmpeg(taskId, [
      '-i', signImagePath,
      '-vf', vf,
      '-c:v', 'png',
      '-frames:v', '1',
      '-update', '1',
      outPng,
    ], { totalDuration: 0 });
    return fs.readFileSync(outPng);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

function visualToRawCoords(vcx, vcy, cropBox, eff) {
  const ox = cropBox?.x || 0;
  const oy = cropBox?.y || 0;
  if (eff.angle === 90) return { rcx: ox + eff.rawWidth - vcy, rcy: oy + vcx };
  if (eff.angle === 180) return { rcx: ox + eff.rawWidth - vcx, rcy: oy + eff.rawHeight - vcy };
  if (eff.angle === 270) return { rcx: ox + vcy, rcy: oy + eff.rawHeight - vcx };
  return { rcx: ox + vcx, rcy: oy + vcy };
}

function drawCenteredRotatedImage(page, img, vcx, vcy, drawW, drawH, cropBox, eff, userRotation, opacity) {
  const { rcx, rcy } = visualToRawCoords(vcx, vcy, cropBox, eff);
  const totalDeg = eff.angle + userRotation;
  const rad = (totalDeg * Math.PI) / 180;
  const x = rcx - (drawW * Math.cos(rad) - drawH * Math.sin(rad)) / 2;
  const y = rcy - (drawW * Math.sin(rad) + drawH * Math.cos(rad)) / 2;
  page.drawImage(img, {
    x,
    y,
    width: drawW,
    height: drawH,
    opacity,
    rotate: degrees(totalDeg),
  });
}

// ---------------------------------------------------------------------------
// 2. PDF 电子签章主流程
// ---------------------------------------------------------------------------

async function signPdfFile(inputPath, outputPath, opts = {}) {
  const signMode = ['draw', 'image', 'stamp'].includes(opts.signMode) ? opts.signMode : 'stamp';
  const pageTarget = ['last', 'first', 'all', 'custom'].includes(opts.pageTarget) ? opts.pageTarget : 'last';
  const position = ['br', 'bl', 'bc', 'tr', 'center', 'custom'].includes(opts.position) ? opts.position : 'br';
  const widthPct = Math.min(Math.max(Number(opts.widthPct) || 22, 5), 80);
  const posX = Math.min(Math.max(Number(opts.posX) || 78, 0), 100);
  const posY = Math.min(Math.max(Number(opts.posY) || 82, 0), 100);
  const opacity = Math.min(Math.max(Number(opts.opacity) || 0.92, 0.15), 1);
  const userRotation = Number.isFinite(Number(opts.rotation)) ? Number(opts.rotation) : 0;
  const addDate = opts.addDate === 'yes';
  const taskId = opts.taskId || null;
  const onProgress = opts.onProgress || null;

  onProgress?.(0.08);
  let signPngBuf;
  if (signMode === 'draw') {
    const rawUrl = String(opts.signatureDataUrl || '').trim();
    const m = rawUrl.match(/^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/);
    if (!m) {
      throw new Error('请先在手写签字板中书写签名');
    }
    signPngBuf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
    if (signPngBuf.length < 32) {
      throw new Error('手写签名内容为空，请重新签字');
    }
  } else if (signMode === 'image') {
    signPngBuf = await prepareImageSignBuffer(opts.signImage, opts.removeWhiteBg || 'auto', taskId);
  } else {
    const stamp = renderStampPng({
      stampStyle: opts.stampStyle || 'circle',
      stampText: opts.stampText || '电子签章专用章',
      stampSubText: opts.stampSubText || '',
      stampColor: opts.stampColor || '#dc2626',
    });
    signPngBuf = stamp.png;
  }

  onProgress?.(0.32);
  const { doc } = await loadPdfSafe(inputPath);
  const totalPages = doc.getPageCount();
  const allPages = doc.getPages();

  let targetPages;
  if (pageTarget === 'first') targetPages = [1];
  else if (pageTarget === 'last') targetPages = [totalPages];
  else if (pageTarget === 'all') targetPages = Array.from({ length: totalPages }, (_, i) => i + 1);
  else targetPages = parsePageRange(String(opts.pageRange || '').trim(), totalPages);

  const embeddedSign = await doc.embedPng(signPngBuf);
  const imgW = Math.max(1, embeddedSign.width);
  const imgH = Math.max(1, embeddedSign.height);

  let embeddedDate = null;
  let datePtW = 0;
  let datePtH = 0;
  if (addDate) {
    const dateLabel = String(opts.dateText || '').trim() || formatLocalDate();
    const colorHex = signMode === 'stamp'
      ? normalizeHexColor(opts.stampColor, '1e293b')
      : '1e293b';
    const renderedDate = renderTextPngWithResvg(dateLabel, {
      fontSize: 30,
      colorHex,
      opacity: 1,
      bold: false,
    });
    embeddedDate = await doc.embedPng(renderedDate.png);
    datePtW = renderedDate.width / 3;
    datePtH = renderedDate.height / 3;
  }

  for (let i = 0; i < targetPages.length; i++) {
    throwIfTaskCancelled(taskId);
    const pNum = targetPages[i];
    const page = allPages[pNum - 1];
    const cropBox = page.getCropBox() || page.getMediaBox();
    const eff = getEffectivePageSize(page);

    let drawW = eff.width * (widthPct / 100);
    let drawH = drawW * (imgH / imgW);
    const maxH = eff.height * 0.6;
    if (drawH > maxH) {
      drawH = maxH;
      drawW = drawH * (imgW / imgH);
    }

    const margin = Math.min(36, eff.width * 0.06, eff.height * 0.06);
    const extraBottom = embeddedDate ? datePtH + 6 : 0;
    let vcx;
    let vcy;

    if (position === 'custom') {
      vcx = eff.width * (posX / 100);
      vcy = eff.height * (1 - posY / 100);
    } else if (position === 'bl') {
      vcx = margin + drawW / 2;
      vcy = margin + extraBottom + drawH / 2;
    } else if (position === 'bc') {
      vcx = eff.width / 2;
      vcy = margin + extraBottom + drawH / 2;
    } else if (position === 'tr') {
      vcx = eff.width - margin - drawW / 2;
      vcy = eff.height - margin - drawH / 2;
    } else if (position === 'center') {
      vcx = eff.width / 2;
      vcy = eff.height / 2;
    } else {
      vcx = eff.width - margin - drawW / 2;
      vcy = margin + extraBottom + drawH / 2;
    }

    drawCenteredRotatedImage(page, embeddedSign, vcx, vcy, drawW, drawH, cropBox, eff, userRotation, opacity);

    if (embeddedDate) {
      const scaledDateW = Math.min(datePtW, Math.max(drawW * 0.95, 72));
      const scaledDateH = datePtW > 0 ? datePtH * (scaledDateW / datePtW) : datePtH;
      const dateVcy = Math.max(scaledDateH / 2 + 6, vcy - drawH / 2 - scaledDateH / 2 - 4);
      drawCenteredRotatedImage(page, embeddedDate, vcx, dateVcy, scaledDateW, scaledDateH, cropBox, eff, 0, opacity);
    }

    onProgress?.(0.35 + (0.55 * (i + 1)) / targetPages.length);
  }

  const outBytes = await doc.save({ useObjectStreams: false });
  writeTaskOutput(outputPath, outBytes);
  onProgress?.(1);

  return {
    output: outputPath,
    signMode,
    totalPages,
    signedCount: targetPages.length,
    outputSize: outBytes.length,
  };
}

module.exports = {
  renderStampPng,
  signPdfFile,
};
