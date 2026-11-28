(() => {
'use strict';

const PAGE_BATCH = 20;
const THUMBNAIL_LIMIT = 120;
let previewSerial = 0;

function createPreviewRequest() {
  let activeId;
  return {
    async run(input, options) {
      const id = `pdf-preview-${Date.now()}-${++previewSerial}`;
      activeId = id;
      try {
        const result = await window.api.startTask('pdfPreview', { input, ...options, __batchItem: true, __clientTaskId: id });
        if (!result.ok) throw new Error(result.error || 'PDF 预览已取消');
        return result.pdfPreviewSummary;
      } finally {
        if (activeId === id) activeId = undefined;
      }
    },
    cancel() {
      if (activeId) window.api.cancelTask(activeId).catch(() => {});
      activeId = undefined;
    },
  };
}

function createOrganizer(container, exportButton, isRunning) {
  const request = createPreviewRequest();
  const thumbnails = new Map();
  const loadedFiles = new Set();
  let files = [];
  let pages = [];
  let removed = [];
  let selected;
  let dragging;
  let block = 0;
  let revision = 0;
  let loading = false;
  let error = '';
  let thumbnailWork;
  let grid;
  let thumbSize = ['sm', 'md', 'lg'].includes(localStorage.getItem('vgt_pdf_thumb_size'))
    ? localStorage.getItem('vgt_pdf_thumb_size')
    : 'md';

  function dispose() {
    revision++;
    request.cancel();
    thumbnails.clear();
    loadedFiles.clear();
    files = [];
    pages = [];
    removed = [];
    selected = undefined;
    dragging = undefined;
    block = 0;
    error = '';
    loading = false;
    thumbnailWork = undefined;
    grid = undefined;
  }

  function visiblePages() {
    return pages.slice(block * PAGE_BATCH, (block + 1) * PAGE_BATCH);
  }

  function updateThumbnails() {
    for (const tile of grid?.querySelectorAll('.pdf-page-card') || []) {
      const image = thumbnails.get(tile.dataset.pageId);
      const img = tile.querySelector('img');
      const placeholder = tile.querySelector('.pdf-thumb-placeholder');
      if (image) {
        img.src = image;
        img.hidden = false;
        placeholder.hidden = true;
      } else if (image === null) {
        placeholder.textContent = '预览不可用';
      }
    }
  }

  function loadThumbnails() {
    if (thumbnailWork || loading || error || isRunning()) return;
    const first = visiblePages().find((item) => !thumbnails.has(item.id));
    if (!first) return;
    const pending = visiblePages().filter((item) => item.fileIndex === first.fileIndex && !thumbnails.has(item.id)).slice(0, 6);
    const version = revision;
    const work = async () => {
      let images;
      try {
        const result = await request.run(files[first.fileIndex], { pages: pending.map(({ page }) => page) });
        images = result.images;
      } catch {}
      if (version !== revision) return;
      pending.forEach((item, index) => thumbnails.set(item.id, images?.[index] || null));
      const visibleIds = new Set(visiblePages().map(({ id }) => id));
      for (const id of thumbnails.keys()) {
        if (thumbnails.size <= THUMBNAIL_LIMIT) break;
        if (!visibleIds.has(id)) thumbnails.delete(id);
      }
      updateThumbnails();
    };
    thumbnailWork = work().finally(() => {
      if (version !== revision) return;
      thumbnailWork = undefined;
      loadThumbnails();
    });
  }

  function select(item, follow = false) {
    selected = item;
    if (follow) block = Math.floor(pages.indexOf(item) / PAGE_BATCH);
    render();
  }

  function move(item, to) {
    const from = pages.indexOf(item);
    if (isRunning() || from < 0 || to < 0 || to >= pages.length || from === to) return;
    pages.splice(from, 1);
    pages.splice(to, 0, item);
    select(item, true);
  }

  function rotate(delta) {
    selected.rotation = (selected.rotation + delta + 360) % 360;
    render();
  }

  function remove(index) {
    removed.push({ item: selected, index });
    pages.splice(index, 1);
    select(pages[Math.min(index, pages.length - 1)], true);
  }

  function restore() {
    const { item, index } = removed.pop();
    pages.splice(index, 0, item);
    select(item, true);
  }

  function render() {
    const focused = container.contains(document.activeElement) ? document.activeElement : null;
    const panel = document.createElement('section');
    panel.className = 'pdf-organizer';
    panel.innerHTML = `<div class="pdf-organizer-head">
      <div class="pdf-organizer-title"><strong>页面顺序</strong><span class="muted" role="status"></span></div>
      <div class="pdf-page-tools" role="group" aria-label="所选页面操作"></div>
    </div><div class="pdf-page-grid" role="list" aria-label="PDF 页面"></div><div class="pdf-page-nav"></div>`;
    container.replaceChildren(panel);
    grid = panel.querySelector('.pdf-page-grid');
    grid.dataset.size = thumbSize;
    const status = panel.querySelector('[role="status"]');
    const disabled = loading || !!error || isRunning();
    exportButton.disabled = disabled || !pages.length;
    status.textContent = loading ? '正在读取 PDF…' : (error || `${pages.length} 页待导出`);
    if (loading || error) return;

    function control(parent, key, label, inactive, action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-ghost btn-sm';
      button.dataset.control = key;
      button.textContent = label;
      button.disabled = disabled || inactive;
      button.onclick = action;
      parent.append(button);
    }

    const index = pages.indexOf(selected);
    const tools = panel.querySelector('.pdf-page-tools');
    control(tools, 'earlier', '前移', index <= 0, () => move(selected, index - 1));
    control(tools, 'later', '后移', index < 0 || index >= pages.length - 1, () => move(selected, index + 1));
    control(tools, 'rotate-left', '左转', index < 0, () => rotate(-90));
    control(tools, 'rotate-right', '右转', index < 0, () => rotate(90));
    control(tools, 'remove', '移除', index < 0 || pages.length <= 1, () => remove(index));
    control(tools, 'restore', '恢复移除', !removed.length, restore);

    const sizeGroup = document.createElement('span');
    sizeGroup.className = 'pdf-size-group';
    sizeGroup.setAttribute('role', 'group');
    sizeGroup.setAttribute('aria-label', '缩略图大小');
    for (const [sz, lbl] of [['sm', '小'], ['md', '中'], ['lg', '大']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `batch-btn pdf-size-btn${thumbSize === sz ? ' on' : ''}`;
      b.dataset.pdfSize = sz;
      b.textContent = lbl;
      b.title = `缩略图尺寸：${lbl}`;
      b.onclick = () => {
        thumbSize = sz;
        grid.dataset.size = sz;
        try { localStorage.setItem('vgt_pdf_thumb_size', sz); } catch {}
        sizeGroup.querySelectorAll('.pdf-size-btn').forEach((btn) => btn.classList.toggle('on', btn === b));
      };
      sizeGroup.append(b);
    }
    tools.append(sizeGroup);

    visiblePages().forEach((item, offset) => {
      const card = document.createElement('button');
      const name = files[item.fileIndex].split(/[\\/]/).pop();
      const position = block * PAGE_BATCH + offset + 1;
      card.type = 'button';
      card.className = 'pdf-page-card';
      card.dataset.pageId = item.id;
      card.draggable = !disabled;
      card.disabled = disabled;
      card.title = `原第 ${item.page} 页 · ${name}`;
      card.setAttribute('aria-pressed', String(selected === item));
      card.setAttribute('aria-label', `输出第 ${position} 页，${card.title}${item.rotation ? `，已旋转 ${item.rotation}°` : ''}`);
      card.innerHTML = `<span class="pdf-page-thumb"><img alt="" hidden draggable="false"><span class="pdf-thumb-placeholder">第 ${item.page} 页</span></span>
        <span class="pdf-page-caption"><span class="pdf-page-position">${position}</span><span class="pdf-page-origin"></span></span>`;
      card.querySelector('img').style.transform = `rotate(${item.rotation}deg)`;
      card.querySelector('.pdf-page-origin').textContent = card.title;
      card.onclick = () => select(item);
      card.ondragstart = (event) => {
        dragging = item;
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', item.id);
      };
      card.ondragend = () => { dragging = undefined; };
      card.ondragover = (event) => {
        if (!dragging) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        card.classList.toggle('drop-target', dragging !== item);
      };
      card.ondragleave = () => card.classList.remove('drop-target');
      card.ondrop = (event) => {
        if (!dragging) return;
        event.preventDefault();
        event.stopPropagation();
        card.classList.remove('drop-target');
        move(dragging, position - 1);
        dragging = undefined;
      };
      const wrapper = document.createElement('div');
      wrapper.setAttribute('role', 'listitem');
      wrapper.append(card);
      grid.append(wrapper);
    });

    if (pages.length > PAGE_BATCH) {
      const nav = panel.querySelector('.pdf-page-nav');
      control(nav, 'prev', '上一组', block === 0, () => { block--; render(); });
      const range = document.createElement('span');
      range.textContent = `${block * PAGE_BATCH + 1}–${Math.min((block + 1) * PAGE_BATCH, pages.length)} / ${pages.length}`;
      nav.append(range);
      control(nav, 'next', '下一组', (block + 1) * PAGE_BATCH >= pages.length, () => { block++; render(); });
    }
    if (focused) {
      const matching = focused.dataset.control && panel.querySelector(`[data-control="${focused.dataset.control}"]`);
      const selectedCard = selected && grid.querySelector(`[data-page-id="${selected.id}"]`);
      (matching && !matching.disabled ? matching : selectedCard)?.focus({ preventScroll: true });
    }
    updateThumbnails();
    loadThumbnails();
  }

  async function load(sources, append) {
    if (!append) dispose();
    const version = ++revision;
    request.cancel();
    thumbnailWork = undefined;
    files = [...sources];
    loading = true;
    error = '';
    render();
    try {
      for (const [fileIndex, input] of files.entries()) {
        if (loadedFiles.has(input)) continue;
        const { pageCount } = await request.run(input, { mode: 'count' });
        if (version !== revision) return;
        for (let page = 1; page <= pageCount; page++) {
          pages.push({ id: `${fileIndex}-${page}`, fileIndex, page, rotation: 0 });
        }
        loadedFiles.add(input);
      }
      selected ??= pages[0];
    } catch (err) {
      if (version === revision) error = err.message;
    } finally {
      if (version === revision) {
        loading = false;
        render();
      }
    }
  }

  return {
    load, dispose, render,
    getPlan() {
      if (loading || error) throw new Error(error || '请等待读取 PDF');
      return pages.map(({ fileIndex, page, rotation }) => ({ fileIndex, page, rotation }));
    },
  };
}

function mountCropPreview(container, file) {
  if (!file) return;
  container.innerHTML = `<div class="pdf-crop-controls">
    <label>预览页码 <input type="number" min="1" step="1" value="1" aria-label="裁剪预览页码"></label>
    <button type="button" class="btn btn-ghost btn-sm">预览裁剪</button><span class="muted" role="status"></span>
  </div><div class="pdf-crop-preview" hidden><img alt="裁剪前的 PDF 页面"><span class="pdf-crop-outline" hidden></span></div>`;
  const request = createPreviewRequest();
  const pageInput = container.querySelector('input');
  if (file.info?.pageCount) pageInput.max = file.info.pageCount;
  const button = container.querySelector('button');
  const status = container.querySelector('[role="status"]');
  const preview = container.querySelector('.pdf-crop-preview');
  const outline = preview.querySelector('.pdf-crop-outline');
  const params = document.getElementById('params');
  let revision = 0;
  const invalidate = () => {
    revision++;
    request.cancel();
    preview.hidden = true;
    button.disabled = false;
    status.textContent = '';
  };
  pageInput.oninput = invalidate;
  params.querySelector('[data-key="padding"]')?.addEventListener('input', invalidate);
  params.querySelector('[data-key="padding"]')?.closest('.field')?.querySelector('.chip-row')?.addEventListener('click', invalidate);
  button.onclick = async () => {
    const page = Number(pageInput.value);
    const rawPadding = params.querySelector('[data-key="padding"]')?.value ?? '12';
    const padding = Number(rawPadding);
    if (!Number.isSafeInteger(page) || page < 1 || (pageInput.max && page > Number(pageInput.max))) {
      status.textContent = '请输入有效页码';
      return;
    }
    if (!rawPadding || !Number.isFinite(padding) || padding < 0 || padding > 144) {
      status.textContent = '请输入 0–144 pt 的保留边距';
      return;
    }
    invalidate();
    const version = revision;
    button.disabled = true;
    status.textContent = '正在检测白边…';
    try {
      const { image, bounds } = await request.run(file.path, { mode: 'crop', page, padding });
      if (version !== revision || !container.isConnected) return;
      preview.querySelector('img').src = image;
      outline.hidden = !bounds;
      if (bounds) {
        const { left, top, right, bottom } = bounds;
        outline.style.inset = `${top * 100}% ${(1 - right) * 100}% ${(1 - bottom) * 100}% ${left * 100}%`;
      }
      status.textContent = bounds ? '框内为保留区域' : '该页无可裁白边';
      preview.hidden = false;
    } catch (err) {
      if (version === revision) status.textContent = err.message;
    } finally {
      if (version === revision) button.disabled = false;
    }
  };
}

function mountSignaturePad(container) {
  container.innerHTML = `<div class="pdf-sign-pad">
    <div class="pdf-sign-pad-tools">
      <div class="chip-row" data-pad-colors>
        <button type="button" class="chip on" data-ink="#0f172a">黑墨</button>
        <button type="button" class="chip" data-ink="#1d4ed8">蓝墨</button>
        <button type="button" class="chip" data-ink="#dc2626">红墨</button>
      </div>
      <div class="chip-row" data-pad-widths>
        <button type="button" class="chip" data-w="2.2">细</button>
        <button type="button" class="chip on" data-w="3.8">中</button>
        <button type="button" class="chip" data-w="6">粗</button>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" data-pad-undo>撤销</button>
      <button type="button" class="btn btn-ghost btn-sm" data-pad-clear>清空</button>
      <span class="muted" data-pad-status>请在下方空白区书写签名</span>
    </div>
    <div class="pdf-sign-canvas-wrap">
      <canvas class="pdf-sign-canvas"></canvas>
    </div>
  </div>`;

  const canvas = container.querySelector('canvas');
  const status = container.querySelector('[data-pad-status]');
  const ctx = canvas.getContext('2d');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const logicW = 460;
  const logicH = 160;
  canvas.width = logicW * dpr;
  canvas.height = logicH * dpr;
  ctx.scale(dpr, dpr);

  let ink = '#0f172a';
  let lineWidth = 3.8;
  let strokes = [];
  let drawing = false;
  let current = null;

  const exportTrimmedPng = () => {
    if (!strokes.length) {
      window.__pdfSignDataUrl = '';
      status.textContent = '请在下方空白区书写签名';
      return;
    }
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const { data, width, height } = imgData;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (data[(y * width + x) * 4 + 3] > 8) {
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < minX || maxY < minY) {
      window.__pdfSignDataUrl = '';
      return;
    }
    const pad = 12;
    const sx = Math.max(0, minX - pad);
    const sy = Math.max(0, minY - pad);
    const sw = Math.min(width - sx, maxX - minX + 1 + pad * 2);
    const sh = Math.min(height - sy, maxY - minY + 1 + pad * 2);
    const trimCanvas = document.createElement('canvas');
    trimCanvas.width = sw;
    trimCanvas.height = sh;
    trimCanvas.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    window.__pdfSignDataUrl = trimCanvas.toDataURL('image/png');
    status.textContent = `已记录 ${strokes.length} 笔签名`;
  };

  const redraw = () => {
    ctx.clearRect(0, 0, logicW, logicH);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const st of strokes) {
      if (!st.pts.length) continue;
      ctx.strokeStyle = st.ink;
      ctx.fillStyle = st.ink;
      ctx.lineWidth = st.w;
      if (st.pts.length === 1) {
        ctx.beginPath();
        ctx.arc(st.pts[0].x, st.pts[0].y, st.w / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(st.pts[0].x, st.pts[0].y);
        for (let i = 1; i < st.pts.length; i++) ctx.lineTo(st.pts[i].x, st.pts[i].y);
        ctx.stroke();
      }
    }
    exportTrimmedPng();
  };

  const pointFromEvent = (e) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * logicW,
      y: ((e.clientY - rect.top) / Math.max(1, rect.height)) * logicH,
    };
  };

  canvas.addEventListener('pointerdown', (e) => {
    drawing = true;
    canvas.setPointerCapture?.(e.pointerId);
    current = { ink, w: lineWidth, pts: [pointFromEvent(e)] };
    strokes.push(current);
    redraw();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing || !current) return;
    current.pts.push(pointFromEvent(e));
    redraw();
  });
  const endStroke = () => {
    if (!drawing) return;
    drawing = false;
    current = null;
    exportTrimmedPng();
  };
  canvas.addEventListener('pointerup', endStroke);
  canvas.addEventListener('pointercancel', endStroke);

  container.querySelectorAll('[data-pad-colors] .chip').forEach((b) => {
    b.onclick = () => {
      ink = b.dataset.ink;
      container.querySelectorAll('[data-pad-colors] .chip').forEach((c) => c.classList.toggle('on', c === b));
    };
  });
  container.querySelectorAll('[data-pad-widths] .chip').forEach((b) => {
    b.onclick = () => {
      lineWidth = Number(b.dataset.w) || 3.8;
      container.querySelectorAll('[data-pad-widths] .chip').forEach((c) => c.classList.toggle('on', c === b));
    };
  });
  container.querySelector('[data-pad-undo]').onclick = () => {
    if (!strokes.length) return;
    strokes.pop();
    redraw();
  };
  container.querySelector('[data-pad-clear]').onclick = () => {
    strokes = [];
    redraw();
  };
}

function mountSignPreview(container, file) {
  if (!file) return;
  const maxP = file.info?.pageCount || 1;
  container.innerHTML = `<div class="pdf-crop-controls">
    <label>定位预览页 <input type="number" min="1" max="${maxP}" step="1" value="${maxP}" aria-label="签章预览页码"></label>
    <button type="button" class="btn btn-ghost btn-sm">🎯 加载页面点击定位</button>
    <span class="muted" role="status"></span>
  </div>
  <div class="pdf-sign-preview" hidden>
    <img alt="签章定位预览页面" draggable="false" />
    <span class="pdf-sign-marker" hidden>签章区</span>
  </div>`;

  const request = createPreviewRequest();
  const pageInput = container.querySelector('input');
  const button = container.querySelector('button');
  const status = container.querySelector('[role="status"]');
  const preview = container.querySelector('.pdf-sign-preview');
  const imgEl = preview.querySelector('img');
  const marker = preview.querySelector('.pdf-sign-marker');
  const params = document.getElementById('params');
  let revision = 0;

  const updateMarker = () => {
    if (preview.hidden) return;
    const xPct = Math.min(100, Math.max(0, Number(params?.querySelector('[data-key="posX"]')?.value ?? 78)));
    const yPct = Math.min(100, Math.max(0, Number(params?.querySelector('[data-key="posY"]')?.value ?? 82)));
    const wPct = Math.min(60, Math.max(6, Number(params?.querySelector('[data-key="widthPct"]')?.value ?? 22)));
    marker.hidden = false;
    marker.style.left = `${xPct}%`;
    marker.style.top = `${yPct}%`;
    marker.style.width = `${wPct}%`;
  };

  const applyClickPoint = (e) => {
    const rect = imgEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const xPct = Math.round(Math.min(100, Math.max(0, ((e.clientX - rect.left) / rect.width) * 100)));
    const yPct = Math.round(Math.min(100, Math.max(0, ((e.clientY - rect.top) / rect.height) * 100)));
    const customChip = params?.querySelector('.chip-row[data-key="position"] .chip[data-val="custom"]');
    if (customChip && !customChip.classList.contains('on')) customChip.click();
    const xIn = params?.querySelector('[data-key="posX"]');
    const yIn = params?.querySelector('[data-key="posY"]');
    if (xIn) { xIn.value = String(xPct); xIn.dispatchEvent(new Event('input', { bubbles: true })); }
    if (yIn) { yIn.value = String(yPct); yIn.dispatchEvent(new Event('input', { bubbles: true })); }
    updateMarker();
    status.textContent = `已定位至 X ${xPct}% · Y ${yPct}%`;
  };

  let dragging = false;
  preview.addEventListener('pointerdown', (e) => {
    if (preview.hidden) return;
    dragging = true;
    applyClickPoint(e);
  });
  preview.addEventListener('pointermove', (e) => {
    if (dragging) applyClickPoint(e);
  });
  window.addEventListener('pointerup', () => { dragging = false; });

  params?.querySelector('[data-key="posX"]')?.addEventListener('input', updateMarker);
  params?.querySelector('[data-key="posY"]')?.addEventListener('input', updateMarker);
  params?.querySelector('[data-key="widthPct"]')?.addEventListener('input', updateMarker);

  button.onclick = async () => {
    const page = Number(pageInput.value);
    if (!Number.isSafeInteger(page) || page < 1 || (file.info?.pageCount && page > file.info.pageCount)) {
      status.textContent = '请输入有效页码';
      return;
    }
    const version = ++revision;
    button.disabled = true;
    status.textContent = '正在渲染预览页…';
    try {
      const { image } = await request.run(file.path, { mode: 'crop', page, padding: 0 });
      if (version !== revision || !container.isConnected) return;
      imgEl.src = image;
      preview.hidden = false;
      updateMarker();
      status.textContent = '点击或拖动画面即可精确定位签章坐标';
    } catch (err) {
      if (version === revision) status.textContent = err.message;
    } finally {
      if (version === revision) button.disabled = false;
    }
  };
}

window.VGT.pdfTools = { createOrganizer, mountCropPreview, mountSignaturePad, mountSignPreview };
})();
