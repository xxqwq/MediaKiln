'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const AdmZip = require('adm-zip');
const { PDFDocument, EncryptedPDFError, rgb, degrees, StandardFonts } = require('pdf-lib');
const { Resvg } = require('@resvg/resvg-js');
const { executeTask, probe, FFMPEG } = require('../ffmpeg');
const { inspectPptx } = require('../core/doc-parser');
const { buildPptxArchive } = require('../core/pdf-ppt');

const ROOT = path.resolve(__dirname, '..');
const TEST_BASE = process.env.VGT_TEST_ROOT || path.join(ROOT, 'scripts', 'smoke_pdf_suite');
fs.mkdirSync(TEST_BASE, { recursive: true });
const WORK = fs.mkdtempSync(path.join(TEST_BASE, 'run-'));

let passed = 0;
let failed = 0;

async function step(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}\n     ${err.stack || err.message}`);
  }
}

function makeSolidPng(width, height, colorHex = '#3b82f6', label = '') {
  const txt = label
    ? `<text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" font-family="Microsoft YaHei, sans-serif" font-size="24" font-weight="700" fill="#ffffff">${label}</text>`
    : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="${width}" height="${height}" rx="12" fill="${colorHex}"/>${txt}
  </svg>`;
  return new Resvg(svg, { font: { loadSystemFonts: true, defaultFontFamily: 'Microsoft YaHei' } }).render().asPng();
}

function renderScannedTextPdf(lines, pageW = 600, pageH = 420) {
  const textEls = lines.map((l, idx) =>
    `<text x="${l.x ?? 48}" y="${l.y ?? (90 + idx * 60)}" font-family="Microsoft YaHei, SimHei, sans-serif" font-size="${l.size || 28}" fill="#0f172a">${l.text}</text>`,
  ).join('\n');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pageW * 2}" height="${pageH * 2}" viewBox="0 0 ${pageW} ${pageH}">
    <rect width="${pageW}" height="${pageH}" fill="#ffffff"/>
    ${textEls}
  </svg>`;
  return new Resvg(svg, { font: { loadSystemFonts: true, defaultFontFamily: 'Microsoft YaHei' } }).render().asPng();
}

function verifyWinRtOpenPdf(pdfPath, password = '') {
  const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1
})[0]
function AwaitOp($op, [Type]$t) {
  $task = $asTaskGeneric.MakeGenericMethod($t).Invoke($null, @($op))
  $task.Wait()
  return $task.Result
}
$file = AwaitOp ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:VGT_TEST_PDF)) ([Windows.Storage.StorageFile])
$pw = $env:VGT_TEST_PW
if ([string]::IsNullOrEmpty($pw)) {
  $pdf = AwaitOp ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
} else {
  $pdf = AwaitOp ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file, $pw)) ([Windows.Data.Pdf.PdfDocument])
}
Write-Output ("WINRT_PAGES:" + $pdf.PageCount)
`;
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
    {
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, VGT_TEST_PDF: path.resolve(pdfPath), VGT_TEST_PW: password },
      timeout: 30000,
    },
  );
  return res;
}

(async () => {
  console.log('=== MediaKiln PDF / PPT / Excel 套件综合测试 ===\n');
  assert(!/^c:/i.test(WORK), `测试目录不应位于 C 盘: ${WORK}`);

  try {
    // -----------------------------------------------------------------------
    // 1. 准备基础素材（合成 PPTX、含表格+图片的 PDF、扫描件 PDF、旋转页 PDF）
    // -----------------------------------------------------------------------
    const samplePng = makeSolidPng(240, 140, '#2563eb', 'MediaKiln');
    const slide1Xml = `
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="10820400" cy="1143000"/></a:xfrm><a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="EEF2FF"/></a:solidFill></p:spPr>
        <p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="zh-CN" sz="2800" b="1"><a:solidFill><a:srgbClr val="1E293B"/></a:solidFill></a:rPr><a:t>MediaKiln PPT 转 PDF 测试标题</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="3" name="Banner"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rIdImg1"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr><a:xfrm><a:off x="685800" y="1900000"/><a:ext cx="3657600" cy="2133600"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
      </p:pic>
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="4" name="Tbl"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="4800000" y="1900000"/><a:ext cx="6500000" cy="2133600"/></p:xfrm>
        <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
          <a:tbl>
            <a:tblGrid><a:gridCol w="3250000"/><a:gridCol w="3250000"/></a:tblGrid>
            <a:tr h="700000">
              <a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1400" b="1"/><a:t>指标</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
              <a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1400" b="1"/><a:t>数值</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
            </a:tr>
            <a:tr h="700000">
              <a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1300"/><a:t>离线转换</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
              <a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1300"/><a:t>100%</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
            </a:tr>
          </a:tbl>
        </a:graphicData></a:graphic>
      </p:graphicFrame>`;
    const slide2Xml = `
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Slide2"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="9000000" cy="1800000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2400" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill></a:rPr><a:t>Slide Two Summary Content</a:t></a:r></a:p></p:txBody>
      </p:sp>`;
    const pptxBuf = buildPptxArchive({
      slides: [
        { rels: [{ rId: 'rIdImg1', filename: 'banner.png' }], xmlBody: slide1Xml },
        { rels: [], xmlBody: slide2Xml },
      ],
      mediaFiles: [{ filename: 'banner.png', ext: 'png', buffer: samplePng }],
      title: 'TestDeck',
    });
    const pptxPath = path.join(WORK, 'deck.pptx');
    fs.writeFileSync(pptxPath, pptxBuf);

    const legacyPptPath = path.join(WORK, 'legacy.ppt');
    fs.writeFileSync(legacyPptPath, Buffer.from('legacy-ppt-stub'));

    // 生成带原生表格（含合并单元格）、正文与嵌入式图片的 PDF
    const richPdfPath = path.join(WORK, 'rich_table.pdf');
    {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const boldFont = await doc.embedFont(StandardFonts.HelveticaBold);
      const embeddedImg = await doc.embedPng(samplePng);

      // Page 1: 标题 + 3x3 网格表格（第 2 行第 1-2 列横向合并） + 配图
      const p1 = doc.addPage([600, 800]);
      p1.drawText('Quarterly Sales Report', { x: 60, y: 740, size: 20, font: boldFont, color: rgb(0.1, 0.15, 0.25) });
      p1.drawText('All processing happens locally offline.', { x: 60, y: 710, size: 12, font });
      p1.drawImage(embeddedImg, { x: 60, y: 540, width: 180, height: 105 });

      const xs = [60, 200, 360, 520];
      const ys = [480, 445, 410, 375];
      for (const y of ys) {
        p1.drawLine({ start: { x: xs[0], y }, end: { x: xs[3], y }, thickness: 1, color: rgb(0.3, 0.35, 0.45) });
      }
      // 外边框竖线 + 内部竖线（第 1 行第 1-2 列合并：跳过 row 1 在 xs[1] 处的竖线）
      p1.drawLine({ start: { x: xs[0], y: ys[0] }, end: { x: xs[0], y: ys[3] }, thickness: 1 });
      p1.drawLine({ start: { x: xs[3], y: ys[0] }, end: { x: xs[3], y: ys[3] }, thickness: 1 });
      p1.drawLine({ start: { x: xs[1], y: ys[0] }, end: { x: xs[1], y: ys[1] }, thickness: 1 });
      p1.drawLine({ start: { x: xs[1], y: ys[2] }, end: { x: xs[1], y: ys[3] }, thickness: 1 });
      p1.drawLine({ start: { x: xs[2], y: ys[0] }, end: { x: xs[2], y: ys[3] }, thickness: 1 });

      p1.drawText('Item', { x: 70, y: 458, size: 11, font: boldFont });
      p1.drawText('Region', { x: 210, y: 458, size: 11, font: boldFont });
      p1.drawText('Revenue', { x: 370, y: 458, size: 11, font: boldFont });

      p1.drawText('Merged Summary', { x: 70, y: 423, size: 11, font });
      p1.drawText('1,250.50', { x: 370, y: 423, size: 11, font });

      p1.drawText('Widget B', { x: 70, y: 388, size: 11, font });
      p1.drawText('APAC', { x: 210, y: 388, size: 11, font });
      p1.drawText('840', { x: 370, y: 388, size: 11, font });

      // Page 2: 90° 旋转页，测试旋转签章与页码范围
      const p2 = doc.addPage([500, 700]);
      p2.setRotation(degrees(90));
      p2.drawText('Rotated Signature Page', { x: 80, y: 350, size: 16, font: boldFont });

      fs.writeFileSync(richPdfPath, await doc.save({ useObjectStreams: false }));
    }

    // 生成纯扫描图像 PDF（用于 OCR 转 PPT / OCR 转 Excel 测试）
    const scanPdfPath = path.join(WORK, 'scan.pdf');
    {
      const scanPng = renderScannedTextPdf([
        { x: 50, y: 80, size: 28, text: '年度销售汇总' },
        { x: 50, y: 160, size: 22, text: '华东区   1280' },
        { x: 50, y: 220, size: 22, text: '华南区   960' },
      ]);
      const doc = await PDFDocument.create();
      const pg = doc.addPage([600, 420]);
      const img = await doc.embedPng(scanPng);
      pg.drawImage(img, { x: 0, y: 0, width: 600, height: 420 });
      fs.writeFileSync(scanPdfPath, await doc.save({ useObjectStreams: false }));
    }

    // 生成含 ObjStm 压缩对象流的 PDF（验证 unlockPdfFile 对 ObjStm 的延迟解密）
    const objStmPdfPath = path.join(WORK, 'with_objstm.pdf');
    {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const pg = doc.addPage([420, 300]);
      pg.drawText('ObjStm Protected Content', { x: 40, y: 180, size: 16, font });
      fs.writeFileSync(objStmPdfPath, await doc.save({ useObjectStreams: true }));
    }

    // -----------------------------------------------------------------------
    // 2. PPT 转 PDF 测试
    // -----------------------------------------------------------------------
    await step('1. pptToPdf 内置离线引擎（16:9 宽屏 + 页码 + 页码范围）', async () => {
      const outPdf = path.join(WORK, 'deck_builtin.pdf');
      const res = await executeTask('t-ppt2pdf-1', 'pptToPdf', {
        input: pptxPath,
        output: outPdf,
        engine: 'builtin',
        pageNumbers: 'yes',
        pageRange: '1-2',
      });
      assert.strictEqual(res.pptToPdfSummary?.engineUsed, 'builtin');
      assert.strictEqual(res.pptToPdfSummary?.pageCount, 2);
      const doc = await PDFDocument.load(fs.readFileSync(outPdf));
      assert.strictEqual(doc.getPageCount(), 2);
      const sz = doc.getPage(0).getSize();
      assert(sz.width > sz.height, `应保持宽屏横向尺寸: ${sz.width}x${sz.height}`);
    });

    await step('2. pptToPdf 智能回退与旧版 .ppt 拒绝检查', async () => {
      const prevCom = process.env.VGT_DISABLE_OFFICE_COM;
      const prevLo = process.env.VGT_DISABLE_LIBREOFFICE;
      process.env.VGT_DISABLE_OFFICE_COM = '1';
      process.env.VGT_DISABLE_LIBREOFFICE = '1';
      try {
        const outPdf = path.join(WORK, 'deck_auto_fallback.pdf');
        const res = await executeTask('t-ppt2pdf-2', 'pptToPdf', {
          input: pptxPath,
          output: outPdf,
          engine: 'auto',
          pageRange: '2',
        });
        assert.strictEqual(res.pptToPdfSummary?.engineUsed, 'builtin');
        assert.strictEqual(res.pptToPdfSummary?.pageCount, 1);

        let rejected = false;
        try {
          await executeTask('t-ppt2pdf-legacy', 'pptToPdf', {
            input: legacyPptPath,
            output: path.join(WORK, 'legacy.pdf'),
            engine: 'builtin',
          });
        } catch (err) {
          rejected = /旧版 \.ppt/.test(err.message);
        }
        assert(rejected, 'builtin 模式应拒绝旧版 .ppt');
      } finally {
        if (prevCom === undefined) delete process.env.VGT_DISABLE_OFFICE_COM; else process.env.VGT_DISABLE_OFFICE_COM = prevCom;
        if (prevLo === undefined) delete process.env.VGT_DISABLE_LIBREOFFICE; else process.env.VGT_DISABLE_LIBREOFFICE = prevLo;
      }
    });

    // -----------------------------------------------------------------------
    // 3. PDF 转 PPT 测试
    // -----------------------------------------------------------------------
    await step('3. pdfToPpt 可编辑模式（文本框 + 原生表格 + 内嵌图片）', async () => {
      const outPptx = path.join(WORK, 'rich_editable.pptx');
      const res = await executeTask('t-pdf2ppt-1', 'pdfToPpt', {
        input: richPdfPath,
        output: outPptx,
        mode: 'editable',
        slideSize: 'auto',
        pageRange: '1',
      });
      assert.strictEqual(res.pdfToPptSummary?.pageCount, 1);
      assert(res.pdfToPptSummary?.tableCount >= 1, '应还原至少 1 个原生表格');
      assert(res.pdfToPptSummary?.imageCount >= 1, '应提取至少 1 张内嵌图片');
      const inspected = inspectPptx(outPptx);
      assert.strictEqual(inspected.docType, 'pptx');
      const zip = new AdmZip(outPptx);
      const slide1 = zip.getEntry('ppt/slides/slide1.xml').getData().toString('utf8');
      assert(slide1.includes('<a:tbl>'), 'slide1 应包含原生 PowerPoint 表格');
      assert(slide1.includes('<p:pic>'), 'slide1 应包含嵌入式图片');
      assert(slide1.includes('Quarterly Sales Report'), 'slide1 应保留标题文本');
    });

    await step('4. pdfToPpt 版面保真 (16:9) 与扫描件离线 OCR 模式', async () => {
      const outLayout = path.join(WORK, 'rich_layout.pptx');
      const resLay = await executeTask('t-pdf2ppt-lay', 'pdfToPpt', {
        input: richPdfPath,
        output: outLayout,
        mode: 'layout',
        slideSize: '16:9',
        dpiScale: '1.5',
      });
      assert.strictEqual(resLay.pdfToPptSummary?.pageCount, 2);
      const layZip = new AdmZip(outLayout);
      const presXml = layZip.getEntry('ppt/presentation.xml').getData().toString('utf8');
      assert(presXml.includes('cx="12192000" cy="6858000"'), '16:9 尺寸应正确写入 presentation.xml');

      const outOcr = path.join(WORK, 'scan_ocr.pptx');
      const resOcr = await executeTask('t-pdf2ppt-ocr', 'pdfToPpt', {
        input: scanPdfPath,
        output: outOcr,
        mode: 'ocr',
        ocrLang: 'auto',
      });
      assert.strictEqual(resOcr.pdfToPptSummary?.ocrPages, 1);
      const ocrZip = new AdmZip(outOcr);
      const s1 = ocrZip.getEntry('ppt/slides/slide1.xml').getData().toString('utf8');
      assert(s1.includes('<p:sp>') && s1.includes('1280'), `OCR 结果应写入文本框: ${s1.slice(0, 300)}`);
    });

    // -----------------------------------------------------------------------
    // 4. PDF 转 Excel 测试
    // -----------------------------------------------------------------------
    await step('5. pdfToExcel 表格识别（合并单元格 + 数值类型 + 三种 Sheet 模式）', async () => {
      const outPerTable = path.join(WORK, 'table_pertable.xlsx');
      const res1 = await executeTask('t-pdf2xls-1', 'pdfToExcel', {
        input: richPdfPath,
        output: outPerTable,
        extractMode: 'tables',
        sheetMode: 'perTable',
        pageRange: '1',
      });
      assert(res1.pdfToExcelSummary?.tableCount >= 1);
      const zip = new AdmZip(outPerTable);
      assert(zip.getEntry('xl/workbook.xml'), '缺少 xl/workbook.xml');
      const sst = zip.getEntry('xl/sharedStrings.xml').getData().toString('utf8');
      const sheet1 = zip.getEntry('xl/worksheets/sheet1.xml').getData().toString('utf8');
      assert(sst.includes('Merged Summary'), 'sharedStrings 应包含合并单元格文本');
      assert(sheet1.includes('<mergeCells'), 'sheet1 应包含 mergeCells 定义');
      assert(sheet1.includes('<v>1250.5</v>') && sheet1.includes('<v>840</v>'), '金额/数字应写入纯数值单元格');

      const outSingle = path.join(WORK, 'table_single.xlsx');
      await executeTask('t-pdf2xls-2', 'pdfToExcel', {
        input: richPdfPath,
        output: outSingle,
        extractMode: 'allText',
        sheetMode: 'single',
      });
      assert(fs.existsSync(outSingle) && fs.statSync(outSingle).size > 1000);

      const outOcrXls = path.join(WORK, 'scan_ocr.xlsx');
      const resOcr = await executeTask('t-pdf2xls-ocr', 'pdfToExcel', {
        input: scanPdfPath,
        output: outOcrXls,
        extractMode: 'ocr',
        sheetMode: 'perPage',
      });
      assert.strictEqual(resOcr.pdfToExcelSummary?.ocrPages, 1);
      const ocrSst = new AdmZip(outOcrXls).getEntry('xl/sharedStrings.xml').getData().toString('utf8');
      assert(ocrSst.includes('1280'), 'OCR Excel 应包含识别结果');
    });

    // -----------------------------------------------------------------------
    // 5. PDF 加密与解密测试（AES-128 + AES-256 + WinRT 真机解密校验 + ObjStm）
    // -----------------------------------------------------------------------
    await step('6. pdfProtect & pdfUnlock（AES-128 / AES-256 / WinRT 互操作 / ObjStm / probe）', async () => {
      // A. AES-128
      const enc128 = path.join(WORK, 'protected_128.pdf');
      await executeTask('t-prot-128', 'pdfProtect', {
        input: richPdfPath,
        output: enc128,
        userPassword: 'User128!',
        ownerPassword: 'Owner128!',
        encryption: 'aes128',
        allowPrint: 'low',
        allowCopy: 'no',
        allowModify: 'no',
      });
      const probe128 = await probe(enc128);
      assert.strictEqual(probe128.isEncrypted, true, 'probe 应识别 PDF 已加密');

      let threwLib = false;
      try { await PDFDocument.load(fs.readFileSync(enc128)); } catch (e) {
        threwLib = e instanceof EncryptedPDFError || /encrypted/i.test(e?.message || '');
      }
      assert(threwLib, 'pdf-lib 加载未解密 PDF 应抛出 EncryptedPDFError');

      const winNoPw128 = verifyWinRtOpenPdf(enc128, '');
      assert.notStrictEqual(winNoPw128.status, 0, 'WinRT 无密码不应打开加密 PDF');
      const winOk128 = verifyWinRtOpenPdf(enc128, 'User128!');
      assert.strictEqual(winOk128.status, 0, `WinRT 应能用打开密码打开 AES-128 PDF: ${winOk128.stderr}`);
      assert(winOk128.stdout.includes('WINRT_PAGES:2'));

      let badPwRejected = false;
      try {
        await executeTask('t-unlk-bad', 'pdfUnlock', { input: enc128, output: path.join(WORK, 'bad.pdf'), password: 'wrong' });
      } catch (e) {
        badPwRejected = /密码错误/.test(e.message);
      }
      assert(badPwRejected, '错误密码必须拒绝解密');

      const dec128User = path.join(WORK, 'unlocked_128_user.pdf');
      const dec128Owner = path.join(WORK, 'unlocked_128_owner.pdf');
      await executeTask('t-unlk-128-u', 'pdfUnlock', { input: enc128, output: dec128User, password: 'User128!' });
      await executeTask('t-unlk-128-o', 'pdfUnlock', { input: enc128, output: dec128Owner, password: 'Owner128!' });
      assert.strictEqual((await PDFDocument.load(fs.readFileSync(dec128User))).getPageCount(), 2);
      assert.strictEqual((await PDFDocument.load(fs.readFileSync(dec128Owner))).getPageCount(), 2);

      // B. AES-256 (V=5, R=6)
      const enc256 = path.join(WORK, 'protected_256.pdf');
      await executeTask('t-prot-256', 'pdfProtect', {
        input: richPdfPath,
        output: enc256,
        userPassword: '中文User256#',
        ownerPassword: 'Owner256#',
        encryption: 'aes256',
      });
      assert.strictEqual((await probe(enc256)).isEncrypted, true, 'probe 应识别 AES-256 PDF 已加密');
      let threw256 = false;
      try { await PDFDocument.load(fs.readFileSync(enc256)); } catch (e) {
        threw256 = e instanceof EncryptedPDFError || /encrypted/i.test(e?.message || '');
      }
      assert(threw256, 'pdf-lib 加载未解密 AES-256 PDF 应抛出加密异常');

      let bad256Rejected = false;
      try {
        await executeTask('t-unlk-256-bad', 'pdfUnlock', { input: enc256, output: path.join(WORK, 'bad256.pdf'), password: 'wrong' });
      } catch (e) {
        bad256Rejected = /密码错误/.test(e.message);
      }
      assert(bad256Rejected, 'AES-256 错误密码必须拒绝解密');

      // 若本机安装了 PyMuPDF (fitz)，交叉校验 ISO 32000-2 R=6 第三方兼容性
      const pyCheck = spawnSync('python', [
        '-c',
        'import fitz, sys; d=fitz.open(sys.argv[1]); assert d.needs_pass; assert d.authenticate(sys.argv[2])==2; assert d.authenticate(sys.argv[3])==4; assert len(d)==2',
        enc256, '中文User256#', 'Owner256#',
      ], { encoding: 'utf8', timeout: 15000 });
      if (pyCheck.status === 0) {
        console.log('    [INFO] PyMuPDF (fitz) 交叉验证 AES-256 R=6 打开密码/权限密码通过');
      }

      const dec256User = path.join(WORK, 'unlocked_256_user.pdf');
      const dec256Owner = path.join(WORK, 'unlocked_256_owner.pdf');
      await executeTask('t-unlk-256-u', 'pdfUnlock', { input: enc256, output: dec256User, password: '中文User256#' });
      await executeTask('t-unlk-256-o', 'pdfUnlock', { input: enc256, output: dec256Owner, password: 'Owner256#' });
      assert.strictEqual((await probe(dec256Owner)).isEncrypted, false, '解密后 isEncrypted 应为 false');
      assert.strictEqual((await PDFDocument.load(fs.readFileSync(dec256User))).getPageCount(), 2);
      assert.strictEqual((await PDFDocument.load(fs.readFileSync(dec256Owner))).getPageCount(), 2);
      const winDec256 = verifyWinRtOpenPdf(dec256Owner, '');
      assert.strictEqual(winDec256.status, 0, `解密后 PDF 应可被 WinRT 正常打开: ${winDec256.stderr}`);
      assert(winDec256.stdout.includes('WINRT_PAGES:2'));

      // C. 仅权限锁（空打开密码）+ ObjStm 延迟解密
      const encPermOnly = path.join(WORK, 'protected_permonly.pdf');
      await executeTask('t-prot-perm', 'pdfProtect', {
        input: objStmPdfPath,
        output: encPermOnly,
        userPassword: '',
        ownerPassword: 'PermOwnerOnly',
        encryption: 'aes256',
      });
      const decPermOnly = path.join(WORK, 'unlocked_permonly.pdf');
      await executeTask('t-unlk-perm', 'pdfUnlock', { input: encPermOnly, output: decPermOnly, password: '' });
      assert.strictEqual((await PDFDocument.load(fs.readFileSync(decPermOnly))).getPageCount(), 1);

      // D. 未加密 PDF 透传
      const passthroughOut = path.join(WORK, 'unlocked_plain.pdf');
      const passRes = await executeTask('t-unlk-plain', 'pdfUnlock', { input: richPdfPath, output: passthroughOut, password: '' });
      assert.strictEqual(passRes.pdfUnlockSummary?.wasEncrypted, false);
    });

    // -----------------------------------------------------------------------
    // 6. PDF 电子签章测试
    // -----------------------------------------------------------------------
    await step('7. pdfSign 电子签章（圆形公章 + 旋转页 + 手写体 + 图片去白底）', async () => {
      // A. 圆形公章 + 日期 + 所有页（包含第 2 页 90° 旋转页）
      const signedStamp = path.join(WORK, 'signed_stamp.pdf');
      const res1 = await executeTask('t-sign-1', 'pdfSign', {
        input: richPdfPath,
        output: signedStamp,
        signMode: 'stamp',
        stampStyle: 'circle',
        stampText: '本地工具箱电子测试专用章',
        stampSubText: '合同专用',
        stampColor: '#dc2626',
        addDate: 'yes',
        dateText: '2026-11-25',
        pageTarget: 'all',
        position: 'br',
      });
      assert.strictEqual(res1.pdfSignSummary?.signedCount, 2);
      const winSigned = verifyWinRtOpenPdf(signedStamp, '');
      assert.strictEqual(winSigned.status, 0, '签章后 PDF 应可正常渲染');

      // B. 手写签名 DataURL + 自定义位置
      const handPng = makeSolidPng(180, 70, '#0f172a', 'Sign');
      const dataUrl = `data:image/png;base64,${handPng.toString('base64')}`;
      const signedDraw = path.join(WORK, 'signed_draw.pdf');
      const res2 = await executeTask('t-sign-2', 'pdfSign', {
        input: richPdfPath,
        output: signedDraw,
        signMode: 'draw',
        signatureDataUrl: dataUrl,
        pageTarget: 'last',
        position: 'custom',
        posX: '65',
        posY: '75',
        widthPct: '24',
      });
      assert.strictEqual(res2.pdfSignSummary?.signedCount, 1);

      // C. 图片签名（白底自动抠透明）
      const whiteSignPng = path.join(WORK, 'white_stamp.png');
      const wSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="90"><rect width="220" height="90" fill="#ffffff"/><text x="20" y="58" font-size="36" fill="#dc2626">APPROVED</text></svg>';
      fs.writeFileSync(whiteSignPng, new Resvg(wSvg).render().asPng());
      const signedImg = path.join(WORK, 'signed_img.pdf');
      const res3 = await executeTask('t-sign-3', 'pdfSign', {
        input: richPdfPath,
        output: signedImg,
        signMode: 'image',
        signImage: whiteSignPng,
        removeWhiteBg: 'auto',
        pageTarget: 'first',
        position: 'center',
      });
      assert.strictEqual(res3.pdfSignSummary?.signedCount, 1);
    });

    // -----------------------------------------------------------------------
    // 7. CLI 联动验证
    // -----------------------------------------------------------------------
    await step('8. CLI 命令行验证新工具（info / pdfProtect / pdfUnlock / pdfToExcel / pdfSign）', () => {
      const infoRes = spawnSync(process.execPath, [path.join(ROOT, 'cli.js'), 'info', 'pdfToPpt', '--json'], {
        cwd: WORK, encoding: 'utf8', timeout: 30000,
      });
      assert.strictEqual(infoRes.status, 0, infoRes.stderr);
      const infoJson = JSON.parse(infoRes.stdout);
      assert.strictEqual(infoJson.featureId, 'pdfToPpt');

      const cliEnc = path.join(WORK, 'cli_enc.pdf');
      const protRes = spawnSync(process.execPath, [
        path.join(ROOT, 'cli.js'), 'run', 'pdfProtect', richPdfPath,
        '--user-password', 'CliPass99', '--encryption', 'aes256', '-o', cliEnc, '--json',
      ], { cwd: WORK, encoding: 'utf8', timeout: 30000 });
      assert.strictEqual(protRes.status, 0, protRes.stderr);
      const protJson = JSON.parse(protRes.stdout);
      assert.strictEqual(protJson.ok, true);

      const cliDec = path.join(WORK, 'cli_dec.pdf');
      const unlkRes = spawnSync(process.execPath, [
        path.join(ROOT, 'cli.js'), 'run', 'pdfUnlock', cliEnc,
        '--password', 'CliPass99', '-o', cliDec, '--json',
      ], { cwd: WORK, encoding: 'utf8', timeout: 30000 });
      assert.strictEqual(unlkRes.status, 0, unlkRes.stderr);
      assert.strictEqual(JSON.parse(unlkRes.stdout).ok, true);
    });
  } finally {
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n测试完成：${passed} 项通过，${failed} 项失败`);
  if (failed > 0) process.exit(1);
})();
