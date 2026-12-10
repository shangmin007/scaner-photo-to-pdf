/* 图片转 PDF —— 主逻辑 (Capacitor + Web 双环境) */
(function () {
  'use strict';

  const APP_VERSION = '1.6'; // 版本号：每次修改递增，并与 build.gradle 的 versionName 保持一致

  const Cap = window.Capacitor || {};
  const isNative = !!(Cap.isNativePlatform && Cap.isNativePlatform());
  const Plugins = Cap.Plugins || {};
  const Camera = Plugins.Camera;
  const Filesystem = Plugins.Filesystem;
  const Share = Plugins.Share;
  const PdfSaver = Plugins.PdfSaver;

  // ---- DOM ----
  const $ = (id) => document.getElementById(id);
  const emptyState = $('emptyState');
  const listSection = $('listSection');
  const bottomBar = $('bottomBar');
  const imageList = $('imageList');
  const imageCount = $('imageCount');
  const summaryText = $('summaryText');
  const fileInput = $('fileInput');
  const cameraInput = $('cameraInput');
  const toastEl = $('toast');

  // ---- 状态 ----
  let images = []; // { id, name, dataUrl, width, height, size }
  let lastPdfBlob = null;
  let lastPdfName = '我的PDF.pdf';
  let previewIndex = 0;
  let settings = {
    pageSize: 'a4',
    orientation: 'portrait',
    quality: 0.92,
    margin: 10,
    onePerPage: true,
    autoEnhance: true,
    fileName: '我的PDF'
  };

  // ---- 工具函数 ----
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function fmtSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(2) + ' MB';
  }
  let toastTimer;
  function toast(msg, ms = 2200) {
    toastEl.textContent = msg;
    toastEl.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), ms);
  }
  function dataUrlToBlob(dataUrl) {
    const parts = dataUrl.split(',');
    const mime = parts[0].match(/:(.*?);/)[1];
    const bstr = atob(parts[1]);
    let n = bstr.length;
    const u8 = new Uint8Array(n);
    while (n--) u8[n] = bstr.charCodeAt(n);
    return new Blob([u8], { type: mime });
  }
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result.split(',')[1]);
      r.onerror = reject;
      r.readAsDataURL(blob);
    });
  }

  // 压缩图片：限制最大边，转 JPEG（提高上限与质量，减少清晰度损失）
  function processImage(dataUrl, maxEdge = 3200, quality = 0.95) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        let w = img.width, h = img.height;
        const scale = Math.min(1, maxEdge / Math.max(w, h));
        w = Math.round(w * scale); h = Math.round(h * scale);
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const out = c.toDataURL('image/jpeg', quality);
        resolve({ dataUrl: out, width: w, height: h, size: Math.round(out.length * 0.75) });
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  // ---- 渲染 ----
  function render() {
    const n = images.length;
    imageCount.textContent = n;
    summaryText.textContent = n ? `共 ${n} 张图片 · 约 ${fmtSize(images.reduce((s, i) => s + i.size, 0))}` : '共 0 张图片';
    emptyState.classList.toggle('hidden', n > 0);
    listSection.classList.toggle('hidden', n === 0);
    bottomBar.classList.toggle('hidden', n === 0);
    imageList.innerHTML = '';
    images.forEach((img, idx) => {
      const li = document.createElement('li');
      li.className = 'image-item';
      li.draggable = true;
      li.dataset.id = img.id;
      li.innerHTML = `
        <img class="thumb" src="${img.dataUrl}" alt="${img.name}" />
        <div class="item-main">
          <div class="item-name">${img.name}</div>
          <div class="item-sub">第 ${idx + 1} 页 · ${img.width}×${img.height} · ${fmtSize(img.size)}</div>
        </div>
        <div class="item-ctrl">
          <button class="edit" title="调整图片">✂</button>
          <button class="up" title="上移" ${idx === 0 ? 'disabled' : ''}>▲</button>
          <button class="down" title="下移" ${idx === n - 1 ? 'disabled' : ''}>▼</button>
          <button class="del" title="删除">✕</button>
        </div>`;
      imageList.appendChild(li);
    });
  }

  function addImagesResults(results, autoCrop) {
    let added = 0;
    const addedIds = [];
    Promise.all(results.map(r => processImage(r.dataUrl))).then(processed => {
      processed.forEach((p, i) => {
        if (!p) return;
        const id = uid();
        images.push({
          id: id,
          name: results[i].name || `图片_${images.length + 1}.jpg`,
          dataUrl: p.dataUrl, width: p.width, height: p.height, size: p.size
        });
        addedIds.push(id);
        added++;
      });
      render();
      if (added) toast(autoCrop ? `已拍摄 ${added} 张，正在自动识别…` : `已添加 ${added} 张图片`);
      // 拍照后自动识别裁剪：加入串行队列后台处理，不阻塞拍照
      if (autoCrop) addedIds.forEach(id => queueAutoCrop(id));
    });
  }

  // ---- 拍照 ----
  // ---- 内嵌连续相机：不退出重进，支持对焦/变焦，点“结束”才完成本次扫描 ----
  let cameraStream = null;
  let cameraFacing = 'environment';
  let sessionShots = 0;
  let cameraZoom = 1;          // 数字变焦倍数 1~5
  let zoomPinchStart = null;   // 双指捏合起点

  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('当前环境不支持内嵌相机，将调用系统相机');
      fallbackSystemCamera();
      return;
    }
    const video = $('cameraVideo');
    try {
      stopCamera();
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: cameraFacing }, width: { ideal: 4096 }, height: { ideal: 3072 } },
        audio: false
      });
      // 尽量使用相机支持的最高分辨率 + 连续自动对焦，提升清晰度
      await boostCameraQuality();
      video.srcObject = cameraStream;
      await video.play();
      sessionShots = 0;
      applyZoom(1);
      $('cameraCount').textContent = '本次已拍 0 张';
      $('cameraView').classList.remove('hidden');
    } catch (e) {
      console.warn('getUserMedia failed', e);
      toast('无法打开内嵌相机，将调用系统相机');
      fallbackSystemCamera();
    }
  }

  // 提升清晰度：把摄像头分辨率拉到设备支持的最高，并开启连续自动对焦/自动曝光
  async function boostCameraQuality() {
    const track = cameraStream && cameraStream.getVideoTracks()[0];
    if (!track || typeof track.getCapabilities !== 'function') return;
    let caps;
    try { caps = track.getCapabilities(); } catch (e) { return; }
    const c = {};
    if (caps.width && caps.width.max) c.width = { ideal: caps.width.max };
    const adv = [];
    if (caps.focusMode && caps.focusMode.indexOf('continuous') >= 0) adv.push({ focusMode: 'continuous' });
    if (caps.exposureMode && caps.exposureMode.indexOf('continuous') >= 0) adv.push({ exposureMode: 'continuous' });
    if (adv.length) c.advanced = adv;
    try { await track.applyConstraints(c); } catch (e) { console.warn('applyConstraints', e); }
  }

  // 数字变焦：预览用 CSS 放大，拍照时按倍数裁剪中心区域再放大绘制，所见即所得
  function applyZoom(z) {
    cameraZoom = Math.max(1, Math.min(5, Math.round(z * 10) / 10));
    const video = $('cameraVideo');
    video.style.transform = `scale(${cameraZoom})`;
    video.style.transformOrigin = 'center center';
    $('zoomRange').value = cameraZoom;
    $('zoomLabel').textContent = cameraZoom.toFixed(1) + '×';
  }

  // 点击画面触发对焦（尽力而为，部分 WebView 支持有限），并显示对焦提示框
  function focusAt(clientX, clientY) {
    const ring = $('focusRing');
    if (ring) {
      ring.style.left = clientX + 'px';
      ring.style.top = clientY + 'px';
      ring.classList.remove('show');
      void ring.offsetWidth;
      ring.classList.add('show');
      setTimeout(() => ring.classList.remove('show'), 700);
    }
    const track = cameraStream && cameraStream.getVideoTracks()[0];
    if (!track || typeof track.applyConstraints !== 'function') return;
    try {
      const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
      const adv = [];
      const rect = $('cameraView').getBoundingClientRect();
      if (caps.pointsOfInterest) {
        adv.push({ pointsOfInterest: [{ x: (clientX - rect.left) / rect.width, y: (clientY - rect.top) / rect.height }] });
      }
      if (caps.focusMode && caps.focusMode.indexOf('single-shot') >= 0) adv.push({ focusMode: 'single-shot' });
      if (adv.length) track.applyConstraints({ advanced: adv }).catch(() => {});
    } catch (e) {}
  }

  function setupZoomGestures() {
    const view = $('cameraView');
    view.addEventListener('touchstart', e => {
      if (e.touches.length === 2) {
        zoomPinchStart = {
          dist: Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY) || 1,
          zoom: cameraZoom
        };
      }
    }, { passive: true });
    view.addEventListener('touchmove', e => {
      if (e.touches.length === 2 && zoomPinchStart) {
        const dist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        applyZoom(zoomPinchStart.zoom * dist / zoomPinchStart.dist);
        e.preventDefault();
      }
    }, { passive: false });
    view.addEventListener('touchend', e => { if (e.touches.length < 2) zoomPinchStart = null; }, { passive: true });
    $('zoomRange').addEventListener('input', e => applyZoom(parseFloat(e.target.value)));
    $('zoomInBtn').onclick = () => applyZoom(cameraZoom + 0.2);
    $('zoomOutBtn').onclick = () => applyZoom(cameraZoom - 0.2);
    $('cameraVideo').addEventListener('click', e => focusAt(e.clientX, e.clientY));
  }

  // 系统相机（仅作降级）：source:'camera' + 不传 promptLabel，直接调起拍照，不弹"相册/拍照"选择框
  async function shootWithSystemCamera() {
    let count = 0;
    while (true) {
      let photo;
      try {
        photo = await Camera.getPhoto({
          quality: 100, resultType: 'dataUrl', source: 'camera',
          correctOrientation: true, allowEditing: false
        });
      } catch (e) { break; } // 用户取消/返回 → 结束本次扫描
      if (!photo || !photo.dataUrl) break;
      count++;
      addImagesResults([{ dataUrl: photo.dataUrl, name: `拍照_${count}_${new Date().toLocaleTimeString('zh-CN')}.jpg` }], true);
      toast(`已拍 ${count} 张 · 继续拍照中（取消相机即结束）`, 2600);
    }
    if (count > 0) toast(`本次扫描结束，共拍摄 ${count} 张`);
  }

  function fallbackSystemCamera() {
    if (isNative && Camera) {
      shootWithSystemCamera();
    } else {
      cameraInput.value = ''; cameraInput.click();
    }
  }

  function stopCamera() {
    if (cameraStream) {
      cameraStream.getTracks().forEach(t => t.stop());
      cameraStream = null;
    }
    $('cameraVideo').srcObject = null;
  }

  function closeCamera() {
    stopCamera();
    $('cameraView').classList.add('hidden');
    if (sessionShots > 0) toast(`本次扫描结束，共拍摄 ${sessionShots} 张`);
    sessionShots = 0;
  }

  function captureFrame() {
    const video = $('cameraVideo');
    if (!video.videoWidth) { toast('相机尚未就绪'); return; }
    const canvas = $('cameraCanvas');
    // 抓帧尺寸直接用摄像头原生分辨率（不缩小），保证清晰度
    const vw = video.videoWidth, vh = video.videoHeight;
    // 数字变焦：按倍数裁剪中心区域，再放大到原生尺寸画布
    const z = cameraZoom;
    const sw = Math.round(vw / z), sh = Math.round(vh / z);
    const sx = Math.round((vw - sw) / 2), sy = Math.round((vh - sh) / 2);
    canvas.width = vw; canvas.height = vh;
    const ctx = canvas.getContext('2d');
    ctx.save();
    // 处理前置摄像头镜像
    if (cameraFacing === 'user') { ctx.translate(vw, 0); ctx.scale(-1, 1); }
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, vw, vh);
    ctx.restore();
    const dataUrl = canvas.toDataURL('image/jpeg', 0.96);
    sessionShots++;
    $('cameraCount').textContent = `本次已拍 ${sessionShots} 张`;
    addImagesResults([{ dataUrl, name: `拍照_${sessionShots}_${new Date().toLocaleTimeString('zh-CN')}.jpg` }], true);
    // 不退出相机，可直接拍下一张；后台自动识别裁剪，不影响继续拍摄
  }

  async function switchCamera() {
    cameraFacing = cameraFacing === 'environment' ? 'user' : 'environment';
    await startCamera();
  }

  // 默认走应用内相机：点一次进入、连续拍摄、点"完成/结束"才退出；不弹"相册/拍照"选择框、无需反复点击
  // 仅当设备不支持 getUserMedia 时才降级到系统相机
  function takePhoto() { startCamera(); }
  function askMorePhotos() { /* 内嵌相机连续拍摄，无需再次确认 */ }

  // ---- 导入相册 ----
  function importImages() { fileInput.value = ''; fileInput.click(); }

  function readFiles(files) {
    const arr = Array.from(files).filter(f => f.type.startsWith('image/'));
    if (!arr.length) { toast('没有选择图片'); return; }
    Promise.all(arr.map(f => new Promise(resolve => {
      const r = new FileReader();
      r.onload = () => resolve({ dataUrl: r.result, name: f.name });
      r.onerror = () => resolve(null);
      r.readAsDataURL(f);
    }))).then(list => addImagesResults(list.filter(Boolean)));
  }

  // ---- 事件绑定（列表） ----
  imageList.addEventListener('click', (e) => {
    const li = e.target.closest('.image-item');
    if (!li) return;
    const id = li.dataset.id;
    const idx = images.findIndex(i => i.id === id);
    if (e.target.classList.contains('thumb')) { openPreview(idx); return; }
    if (e.target.classList.contains('edit')) { openEditor(idx); return; }
    if (e.target.classList.contains('up') && idx > 0) {
      [images[idx - 1], images[idx]] = [images[idx], images[idx - 1]]; render();
    } else if (e.target.classList.contains('down') && idx < images.length - 1) {
      [images[idx + 1], images[idx]] = [images[idx], images[idx + 1]]; render();
    } else if (e.target.classList.contains('del')) {
      images.splice(idx, 1); render(); toast('已删除');
    }
  });

  // 拖拽排序
  let dragId = null;
  imageList.addEventListener('dragstart', e => {
    const li = e.target.closest('.image-item'); if (!li) return;
    dragId = li.dataset.id; li.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
  });
  imageList.addEventListener('dragover', e => {
    e.preventDefault();
    const li = e.target.closest('.image-item');
    document.querySelectorAll('.image-item').forEach(x => x.classList.remove('drag-over'));
    if (li && li.dataset.id !== dragId) li.classList.add('drag-over');
  });
  imageList.addEventListener('drop', e => {
    e.preventDefault();
    const li = e.target.closest('.image-item'); if (!li || !dragId) return;
    const from = images.findIndex(i => i.id === dragId);
    const to = images.findIndex(i => i.id === li.dataset.id);
    if (from > -1 && to > -1 && from !== to) {
      const [m] = images.splice(from, 1); images.splice(to, 0, m); render();
    }
    dragId = null;
  });
  imageList.addEventListener('dragend', () => {
    dragId = null;
    document.querySelectorAll('.image-item').forEach(x => x.classList.remove('dragging', 'drag-over'));
  });

  // ---- 预览 ----
  function openPreview(idx) {
    previewIndex = idx; updatePreview(); $('previewOverlay').classList.remove('hidden');
  }
  function updatePreview() {
    const img = images[previewIndex];
    if (!img) return;
    $('previewImg').src = img.dataUrl;
    $('previewTitle').textContent = img.name;
    $('previewIndex').textContent = `${previewIndex + 1} / ${images.length}`;
  }
  $('previewClose').onclick = () => $('previewOverlay').classList.add('hidden');
  $('previewPrev').onclick = () => { previewIndex = (previewIndex - 1 + images.length) % images.length; updatePreview(); };
  $('previewNext').onclick = () => { previewIndex = (previewIndex + 1) % images.length; updatePreview(); };

  // ---- 图片调整：文档裁剪 / 去背景 / 拉直 ----
  let editIdx = -1;
  let editW = 0, editH = 0;
  let corners = []; // [{x,y},...] 顺序：左上→右上→右下→左下，图片像素坐标
  let straighten = true;
  let cvPromise = null;

  const ESVG = () => $('editorSvg');

  function openEditor(idx) {
    editIdx = idx;
    const img = images[idx];
    editW = img.width; editH = img.height;
    $('editorImg').src = img.dataUrl;
    const svg = ESVG();
    svg.setAttribute('viewBox', `0 0 ${editW} ${editH}`);
    $('straightenBtn').classList.toggle('active', straighten);
    $('editorTip').textContent = '拖动四角框选文档区域，或点「自动识别」';
    // 默认四角：内缩 6%
    const mx = editW * 0.06, my = editH * 0.06;
    corners = [
      { x: mx, y: my }, { x: editW - mx, y: my },
      { x: editW - mx, y: editH - my }, { x: mx, y: editH - my }
    ];
    drawCorners();
    $('editorOverlay').classList.remove('hidden');
    // 后台预加载 OpenCV 以便自动识别更快
    loadOpenCV().then(() => {}).catch(() => {});
  }

  function closeEditor() { $('editorOverlay').classList.add('hidden'); editIdx = -1; }

  function drawCorners() {
    const svg = ESVG();
    const poly = $('cropPoly');
    poly.setAttribute('points', corners.map(p => `${p.x},${p.y}`).join(' '));
    corners.forEach((p, i) => {
      const h = svg.querySelector(`.crop-handle[data-corner="${i}"]`);
      h.setAttribute('cx', p.x); h.setAttribute('cy', p.y);
    });
    for (let i = 0; i < 4; i++) {
      const a = corners[i], b = corners[(i + 1) % 4];
      const ln = svg.querySelector(`.crop-edge[data-edge="${i}"]`);
      ln.setAttribute('x1', a.x); ln.setAttribute('y1', a.y);
      ln.setAttribute('x2', b.x); ln.setAttribute('y2', b.y);
    }
  }

  // 指针拖动角点
  let dragCorner = -1;
  function pointerToImg(e) {
    const svg = ESVG();
    const r = svg.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(editW, (e.clientX - r.left) / r.width * editW)),
      y: Math.max(0, Math.min(editH, (e.clientY - r.top) / r.height * editH))
    };
  }
  ESVG().addEventListener('pointerdown', (e) => {
    const h = e.target.closest('.crop-handle');
    if (!h) return;
    dragCorner = parseInt(h.dataset.corner, 10);
    ESVG().setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  ESVG().addEventListener('pointermove', (e) => {
    if (dragCorner < 0) return;
    corners[dragCorner] = pointerToImg(e);
    drawCorners();
    e.preventDefault();
  });
  ESVG().addEventListener('pointerup', () => { dragCorner = -1; });
  ESVG().addEventListener('pointercancel', () => { dragCorner = -1; });

  $('editorReset').onclick = () => {
    const mx = editW * 0.06, my = editH * 0.06;
    corners = [
      { x: mx, y: my }, { x: editW - mx, y: my },
      { x: editW - mx, y: editH - my }, { x: mx, y: editH - my }
    ];
    drawCorners();
    toast('已还原为默认框');
  };
  $('editorCancel').onclick = closeEditor;
  $('straightenBtn').onclick = () => {
    straighten = !straighten;
    $('straightenBtn').classList.toggle('active', straighten);
    toast(straighten ? '已开启拉直校正' : '已关闭拉直（仅裁剪）');
  };

  // OpenCV 按需加载
  function loadOpenCV() {
    if (window.cv && window.cv.Mat) return Promise.resolve();
    if (cvPromise) return cvPromise;
    cvPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'lib/opencv.js';
      s.onload = () => {
        let tries = 0;
        const t = setInterval(() => {
          if (window.cv && window.cv.Mat) { clearInterval(t); resolve(); }
          else if (++tries > 200) { clearInterval(t); reject(new Error('cv timeout')); }
        }, 50);
      };
      s.onerror = () => reject(new Error('load opencv failed'));
      document.head.appendChild(s);
    });
    return cvPromise;
  }

  // ---- 自动检测文档边缘：多策略融合 ----
  // 思路：对比度增强 + 多组 Canny 阈值 × 多级形态学 × 多组近似精度，
  // 收集所有候选四边形，用「面积/矩形度/边缘贴合度/中心位置/宽高比」综合评分选出最佳；
  // 没有任何四边形时，退而用最大轮廓的最小外接矩形兜底。尽量免手动修正。
  function polyArea(p) {
    let s = 0;
    for (let i = 0; i < p.length / 2; i++) {
      const j = (i + 1) % (p.length / 2);
      s += p[i * 2] * p[j * 2 + 1] - p[j * 2] * p[i * 2 + 1];
    }
    return Math.abs(s) / 2;
  }
  function angleDeg(prev, cur, next) {
    const ax = prev.x - cur.x, ay = prev.y - cur.y;
    const bx = next.x - cur.x, by = next.y - cur.y;
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (la < 1e-6 || lb < 1e-6) return 0;
    const cos = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
    return Math.acos(cos) * 180 / Math.PI;
  }
  function scoreQuad(raw, w, h, edgeData) {
    let pts = [];
    for (let i = 0; i < 4; i++) pts.push({ x: raw[i * 2], y: raw[i * 2 + 1] });
    const q = orderQuad(pts);
    const flat = [].concat.apply([], q.map(p => [p.x, p.y]));
    const area = polyArea(flat);
    const ratio = area / (w * h);
    if (ratio < 0.12 || ratio > 0.99) return -1;
    let angleScore = 0;
    for (let i = 0; i < 4; i++) {
      const a = angleDeg(q[(i + 3) % 4], q[i], q[(i + 1) % 4]);
      angleScore += Math.max(0, 1 - Math.abs(a - 90) / 90);
    }
    angleScore /= 4;
    const l01 = dist(q[0], q[1]), l12 = dist(q[1], q[2]);
    const l23 = dist(q[2], q[3]), l30 = dist(q[3], q[0]);
    const horiz = (l01 + l23) / 2, vert = (l12 + l30) / 2;
    const aspect = Math.max(horiz, vert) / Math.max(1, Math.min(horiz, vert));
    const aspectScore = Math.max(0, 1 - (aspect - 1) / 2.5);
    const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4;
    const cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    const centerScore = Math.max(0, 1 - Math.hypot(cx - w / 2, cy - h / 2) / Math.hypot(w / 2, h / 2));
    let edgeScore = 0;
    if (edgeData && edgeData.length >= w * h) {
      let hit = 0, total = 0;
      for (let i = 0; i < 4; i++) {
        const a = q[i], b = q[(i + 1) % 4];
        for (let s = 1; s < 12; s++) {
          const t = s / 12;
          const x = Math.round(a.x + (b.x - a.x) * t), y = Math.round(a.y + (b.y - a.y) * t);
          let found = false;
          for (let dy = -3; dy <= 3 && !found; dy++) for (let dx = -3; dx <= 3; dx++) {
            const xx = x + dx, yy = y + dy;
            if (xx >= 0 && yy >= 0 && xx < w && yy < h && edgeData[yy * w + xx] > 0) { found = true; break; }
          }
          total++; if (found) hit++;
        }
      }
      edgeScore = total ? hit / total : 0;
    }
    return ratio * 0.34 + angleScore * 0.26 + aspectScore * 0.08 + centerScore * 0.10 + edgeScore * 0.22;
  }

  // 核心检测：从图片 dataUrl 自动识别文档四角（返回原图坐标的四点数组，或 null）
  // 供「手动点自动识别」和「拍照后自动裁剪」共用
  async function detectDocCorners(dataUrl) {
    await loadOpenCV();
    const src = await cvImageFromDataUrl(dataUrl);
    const gray = new cv.Mat();
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    const scale = Math.min(1, 1100 / src.cols);
    const small = new cv.Mat();
    cv.resize(gray, small, new cv.Size(0, 0), scale, scale);
    const enhanced = new cv.Mat();
    try {
      const clahe = new cv.CLAHE(2.0, new cv.Size(8, 8));
      clahe.apply(small, enhanced); clahe.delete();
    } catch (e) { small.copyTo(enhanced); }
    const blur = new cv.Mat();
    cv.GaussianBlur(enhanced, blur, new cv.Size(5, 5), 0);

    const cannyPairs = [[30, 90], [50, 150], [75, 200], [100, 230], [40, 120]];
    const kernelSizes = [7, 15, 25];
    const epsilons = [0.015, 0.025, 0.04];
    let bestRaw = null, bestScore = -1;
    let largest = null, largestArea = 0;

    for (const pair of cannyPairs) {
      const edges = new cv.Mat();
      cv.Canny(blur, edges, pair[0], pair[1], 3, false);
      const dk = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(7, 7));
      const edgeScoreMat = new cv.Mat();
      cv.dilate(edges, edgeScoreMat, dk);
      dk.delete();
      for (const ks of kernelSizes) {
        const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(ks, ks));
        const closed = new cv.Mat();
        cv.morphologyEx(edges, closed, cv.MORPH_CLOSE, kernel);
        const contours = new cv.MatVector(), hier = new cv.Mat();
        cv.findContours(closed, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
        for (let i = 0; i < contours.size(); i++) {
          const c = contours.get(i);
          const area = cv.contourArea(c);
          if (area > largestArea) { largestArea = area; if (largest) largest.delete(); largest = c.clone(); }
          if (area < small.cols * small.rows * 0.1) { c.delete(); continue; }
          const peri = cv.arcLength(c, true);
          for (const eps of epsilons) {
            const approx = new cv.Mat();
            cv.approxPolyDP(c, approx, eps * peri, true);
            if (approx.rows === 4) {
              let convex = false;
              try { convex = cv.isContourConvex(approx); } catch (e) { convex = true; }
              if (convex) {
                const raw = Array.from(approx.data32S);
                const sc = scoreQuad(raw, small.cols, small.rows, edgeScoreMat.data);
                if (sc > bestScore) { bestScore = sc; bestRaw = raw.slice(); }
              }
            }
            approx.delete();
          }
          c.delete();
        }
        contours.delete(); hier.delete(); kernel.delete(); closed.delete();
      }
      edgeScoreMat.delete(); edges.delete();
    }

    if (!bestRaw && largest) {
      try {
        const rr = cv.minAreaRect(largest);
        const arr = rr.points.data32F;
        bestRaw = [arr[0], arr[1], arr[2], arr[3], arr[4], arr[5], arr[6], arr[7]];
      } catch (e) { console.warn('minAreaRect fallback failed', e); }
    }

    let result = null;
    if (bestRaw) {
      const pts = [];
      for (let i = 0; i < 4; i++) pts.push({ x: bestRaw[i * 2] / scale, y: bestRaw[i * 2 + 1] / scale });
      result = orderQuad(pts);
    }
    src.delete(); gray.delete(); small.delete(); enhanced.delete(); blur.delete();
    if (largest) largest.delete();
    return result;
  }

  async function autoDetect() {
    $('editorTip').textContent = '正在识别文档边缘…';
    try {
      const q = await detectDocCorners(images[editIdx].dataUrl);
      if (q) {
        corners = q; drawCorners();
        $('editorTip').textContent = '已自动识别文档边缘（可微调四角）';
        toast('已识别文档边缘');
      } else {
        $('editorTip').textContent = '未识别到清晰文档边缘，请手动拖动四角';
        toast('未识别到文档边缘，请手动框选', 3000);
      }
    } catch (e) {
      console.warn('autoDetect error', e);
      $('editorTip').textContent = '识别失败，请手动拖动四角';
      toast('识别失败，请手动框选', 3000);
    }
  }
  $('autoDetectBtn').onclick = autoDetect;

  function cvImageFromDataUrl(dataUrl) {
    return new Promise((resolve) => {
      const im = new Image();
      im.onload = () => resolve(cv.imread(im));
      im.src = dataUrl;
    });
  }

  // 四点排序：左上、右上、右下、左下
  function orderQuad(pts) {
    const s = pts.map(p => ({ p, sum: p.x + p.y, diff: p.x - p.y }));
    const tl = s.reduce((a, b) => a.sum < b.sum ? a : b).p;
    const br = s.reduce((a, b) => a.sum > b.sum ? a : b).p;
    const tr = s.reduce((a, b) => a.diff > b.diff ? a : b).p;
    const bl = s.reduce((a, b) => a.diff < b.diff ? a : b).p;
    return [tl, tr, br, bl];
  }

  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

  // ---- 纯 JS 透视变换（把四边形拉直成矩形），不依赖 OpenCV ----
  function solveLinear(A, B) {
    const n = B.length;
    const M = A.map((row, i) => row.concat([B[i]]));
    for (let col = 0; col < n; col++) {
      let piv = col;
      for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
      if (Math.abs(M[piv][col]) < 1e-12) return null;
      [M[col], M[piv]] = [M[piv], M[col]];
      const d = M[col][col];
      for (let c = col; c <= n; c++) M[col][c] /= d;
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const f = M[r][col];
        if (!f) continue;
        for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
      }
    }
    return M.map(row => row[n]);
  }

  function homography(src, dst) {
    // 求 H 使 dst ~ H*src；src/dst: [{x,y}]x4
    const A = [], B = [];
    for (let i = 0; i < 4; i++) {
      const { x, y } = src[i], { x: u, y: v } = dst[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); B.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); B.push(v);
    }
    const h = solveLinear(A, B);
    if (!h) return null;
    return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }

  function warpPerspective(srcCanvas, quad, outW, outH) {
    // 求 目标矩形 -> 源四边形 的映射，逐像素双线性采样
    const rect = [{ x: 0, y: 0 }, { x: outW - 1, y: 0 }, { x: outW - 1, y: outH - 1 }, { x: 0, y: outH - 1 }];
    const H = homography(rect, quad);
    if (!H) return null;
    const out = document.createElement('canvas');
    out.width = outW; out.height = outH;
    const octx = out.getContext('2d');
    octx.fillStyle = '#fff'; octx.fillRect(0, 0, outW, outH);
    const sctx = srcCanvas.getContext('2d');
    const img = sctx.getImageData(0, 0, srcCanvas.width, srcCanvas.height);
    const sd = img.data, sw = srcCanvas.width, sh = srcCanvas.height;
    const od = octx.createImageData(outW, outH);
    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        const den = H[6] * x + H[7] * y + 1;
        const sx = (H[0] * x + H[1] * y + H[2]) / den;
        const sy = (H[3] * x + H[4] * y + H[5]) / den;
        if (sx < 0 || sy < 0 || sx >= sw - 1 || sy >= sh - 1) continue;
        const x0 = sx | 0, y0 = sy | 0;
        const fx = sx - x0, fy = sy - y0;
        const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
        const o = (y * outW + x) * 4;
        for (let c = 0; c < 3; c++) {
          const top = sd[i00 + c] * (1 - fx) + sd[i10 + c] * fx;
          const bot = sd[i01 + c] * (1 - fx) + sd[i11 + c] * fx;
          od.data[o + c] = top * (1 - fy) + bot * fy;
        }
        od.data[o + 3] = 255;
      }
    }
    octx.putImageData(od, 0, 0);
    return out;
  }

  // ---- 自动去阴影/光照校正 ----
  // 逐通道(R/G/B)用缩略图估计"光照背景场"，原图每通道除以自身背景 → 消除阴影与偏黄；
  // 再轻度去饱和，消除冷色阴影残留，使纸面均匀洁白。全程 Canvas，手机上高效。
  function autoEnhance(srcCanvas) {
    try {
      const W = srcCanvas.width, H = srcCanvas.height;
      const sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
      const src = sctx.getImageData(0, 0, W, H).data;

      // 1) 逐通道缩略图（宽约 80，足够估计低频光照场）
      const tw = 80, th = Math.max(1, Math.round(H / W * tw));
      const gx = W / tw, gy = H / th;
      const sr = new Float32Array(tw * th), sg = new Float32Array(tw * th), sb = new Float32Array(tw * th);
      for (let y = 0; y < th; y++) {
        const sy = Math.min(H - 1, Math.floor((y + 0.5) * gy));
        for (let x = 0; x < tw; x++) {
          const sx = Math.min(W - 1, Math.floor((x + 0.5) * gx));
          const i = (sy * W + sx) * 4, o = y * tw + x;
          sr[o] = src[i]; sg[o] = src[i + 1]; sb[o] = src[i + 2];
        }
      }

      // 2) 缩略图上积分图盒式模糊 x3（近似高斯），得到平滑光照场
      function smooth(a) { return boxBlurI(a, tw, th, 5); }
      let br = smooth(sr), bg = smooth(sg), bb = smooth(sb);
      br = smooth(br); bg = smooth(bg); bb = smooth(bb);
      br = smooth(br); bg = smooth(bg); bb = smooth(bb);

      // 3) 双线性放大三个通道背景到原尺寸
      const bgr = new Float32Array(W * H), bgg = new Float32Array(W * H), bgb = new Float32Array(W * H);
      for (let y = 0; y < H; y++) {
        const fy = (y + 0.5) / gy - 0.5;
        const y0 = Math.max(0, Math.min(th - 1, Math.floor(fy)));
        const y1 = Math.max(0, Math.min(th - 1, y0 + 1));
        const wy = Math.max(0, Math.min(1, fy - Math.floor(fy)));
        for (let x = 0; x < W; x++) {
          const fx = (x + 0.5) / gx - 0.5;
          const x0 = Math.max(0, Math.min(tw - 1, Math.floor(fx)));
          const x1 = Math.max(0, Math.min(tw - 1, x0 + 1));
          const wx = Math.max(0, Math.min(1, fx - Math.floor(fx)));
          const p = y * W + x;
          const sample = (arr) => {
            const a = arr[y0 * tw + x0] * (1 - wx) + arr[y0 * tw + x1] * wx;
            const b = arr[y1 * tw + x0] * (1 - wx) + arr[y1 * tw + x1] * wx;
            return Math.max(1, a * (1 - wy) + b * wy);
          };
          bgr[p] = sample(br); bgg[p] = sample(bg); bgb[p] = sample(bb);
        }
      }

      // 4) 逐通道除法归一化 + 轻度去饱和（SAT=0.25，消除冷色/偏黄阴影）
      const NORM = 228, SAT = 0.25;
      const out = sctx.createImageData(W, H);
      const od = out.data;
      for (let i = 0, p = 0; i < src.length; i += 4, p++) {
        let r = Math.min(255, src[i]     * NORM / bgr[p]);
        let g = Math.min(255, src[i + 1] * NORM / bgg[p]);
        let b = Math.min(255, src[i + 2] * NORM / bgb[p]);
        const gray = r * 0.299 + g * 0.587 + b * 0.114;
        od[i]     = gray + (r - gray) * SAT;
        od[i + 1] = gray + (g - gray) * SAT;
        od[i + 2] = gray + (b - gray) * SAT;
        od[i + 3] = 255;
      }
      const outCanvas = document.createElement('canvas');
      outCanvas.width = W; outCanvas.height = H;
      outCanvas.getContext('2d').putImageData(out, 0, 0);
      return outCanvas;
    } catch (e) {
      console.warn('autoEnhance failed', e);
      return srcCanvas; // 失败则原样返回
    }
  }

  // 单通道盒式模糊（积分图法，O(w*h)，边界正确无负值）
  function boxBlurI(src, w, h, r) {
    const sw = w + 1;
    const ii = new Float32Array((h + 1) * sw);
    for (let y = 0; y < h; y++) {
      let rowSum = 0;
      for (let x = 0; x < w; x++) {
        rowSum += src[y * w + x];
        ii[(y + 1) * sw + (x + 1)] = ii[y * sw + (x + 1)] + rowSum;
      }
    }
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
        const A = ii[y0 * sw + x0], B = ii[y0 * sw + x1 + 1];
        const C = ii[(y1 + 1) * sw + x0], D = ii[(y1 + 1) * sw + x1 + 1];
        out[y * w + x] = (D - B - C + A) / ((y1 - y0 + 1) * (x1 - x0 + 1));
      }
    }
    return out;
  }

  // ---- 拍照后自动识别裁剪：串行队列，逐张检测并拉直，替换原图 ----
  let cropQueueTasks = [];
  let cropQueueRunning = false;
  function queueAutoCrop(id) {
    cropQueueTasks.push(id);
    if (!cropQueueRunning) runCropQueue();
  }
  async function runCropQueue() {
    cropQueueRunning = true;
    while (cropQueueTasks.length) {
      const id = cropQueueTasks.shift();
      await autoCropOne(id).catch(e => console.warn('autoCropOne', e));
    }
    cropQueueRunning = false;
  }
  async function autoCropOne(id) {
    const idx = images.findIndex(i => i.id === id);
    if (idx < 0) return;
    const img = images[idx];
    // 加载原图到 canvas
    const im = await new Promise(res => {
      const x = new Image();
      x.onload = () => res(x);
      x.onerror = () => res(null);
      x.src = img.dataUrl;
    });
    if (!im) return;
    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = img.width; srcCanvas.height = img.height;
    srcCanvas.getContext('2d').drawImage(im, 0, 0, img.width, img.height);

    let workCanvas = srcCanvas, cropped = false;
    // 尝试识别文档四边并拉直
    try {
      const quad = await detectDocCorners(img.dataUrl);
      if (quad) {
        const wTop = dist(quad[0], quad[1]), wBot = dist(quad[3], quad[2]);
        const hLeft = dist(quad[0], quad[3]), hRight = dist(quad[1], quad[2]);
        let W = Math.round((wTop + wBot) / 2), H = Math.round((hLeft + hRight) / 2);
        const maxEdge = 3200;
        if (Math.max(W, H) > maxEdge) { const s = maxEdge / Math.max(W, H); W = Math.round(W * s); H = Math.round(H * s); }
        const straight = warpPerspective(srcCanvas, quad, W, H);
        if (straight) { workCanvas = straight; cropped = true; }
      }
    } catch (e) { console.warn('autocrop detect failed', e); }

    // 自动去阴影/光照校正（设置项控制，默认开）——无论是否裁剪到都执行
    let enhanced = false;
    if (settings.autoEnhance) {
      const before = workCanvas.toDataURL('image/jpeg', 0.5);
      const after = autoEnhance(workCanvas);
      // 若增强后图像变化明显才采用（避免对已均匀图像引入副作用）
      if (after !== workCanvas && after.toDataURL('image/jpeg', 0.5) !== before) {
        workCanvas = after; enhanced = true;
      }
    }

    const p = await processImage(workCanvas.toDataURL('image/jpeg', 0.96));
    const cur = images.findIndex(i => i.id === id);
    if (cur >= 0 && p) {
      images[cur] = Object.assign({}, images[cur], p);
      render();
      const msg = cropped && enhanced ? '已自动裁剪拉直并去阴影增强' : (enhanced ? '已自动去阴影增强' : (cropped ? '已自动裁剪并拉直文档' : '已处理'));
      toast(msg);
    }
  }

  $('editorApply').onclick = async () => {
    if (editIdx < 0) return;
    $('editorTip').textContent = '正在处理图片…';
    try {
      const img = images[editIdx];
      const srcCanvas = document.createElement('canvas');
      srcCanvas.width = img.width; srcCanvas.height = img.height;
      srcCanvas.getContext('2d').drawImage($('editorImg'), 0, 0, img.width, img.height);
      let outCanvas;
      if (straighten) {
        const wTop = dist(corners[0], corners[1]), wBot = dist(corners[3], corners[2]);
        const hLeft = dist(corners[0], corners[3]), hRight = dist(corners[1], corners[2]);
        let W = Math.round((wTop + wBot) / 2), H = Math.round((hLeft + hRight) / 2);
        const maxEdge = 3200;
        if (Math.max(W, H) > maxEdge) { const s = maxEdge / Math.max(W, H); W = Math.round(W * s); H = Math.round(H * s); }
        outCanvas = warpPerspective(srcCanvas, corners, W, H);
      } else {
        const xs = corners.map(p => p.x), ys = corners.map(p => p.y);
        const x0 = Math.max(0, Math.floor(Math.min(...xs))), y0 = Math.max(0, Math.floor(Math.min(...ys)));
        const x1 = Math.min(img.width, Math.ceil(Math.max(...xs))), y1 = Math.min(img.height, Math.ceil(Math.max(...ys)));
        outCanvas = document.createElement('canvas');
        outCanvas.width = Math.max(1, x1 - x0); outCanvas.height = Math.max(1, y1 - y0);
        outCanvas.getContext('2d').drawImage(srcCanvas, x0, y0, outCanvas.width, outCanvas.height, 0, 0, outCanvas.width, outCanvas.height);
      }
      if (!outCanvas) throw new Error('变换失败');
      const outUrl = outCanvas.toDataURL('image/jpeg', 0.96);
      const p = await processImage(outUrl);
      if (p) {
        images[editIdx] = Object.assign({}, images[editIdx], p, { name: images[editIdx].name });
        render();
        closeEditor();
        toast(straighten ? '已裁剪并拉直文档' : '已裁剪图片');
      } else throw new Error('处理失败');
    } catch (e) {
      console.error(e);
      $('editorTip').textContent = '处理失败：' + (e.message || e);
      toast('处理失败，请重试', 3000);
    }
  };

  // ---- 设置面板 ----
  $('settingsBtn').onclick = () => {
    $('pageSize').value = settings.pageSize;
    $('quality').value = settings.quality; $('qualityVal').textContent = settings.quality;
    $('margin').value = settings.margin; $('marginVal').textContent = settings.margin + ' 毫米';
    $('onePerPage').checked = settings.onePerPage;
    $('autoEnhance').checked = settings.autoEnhance;
    $('fileName').value = settings.fileName;
    document.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b.dataset.orientation === settings.orientation));
    $('settingsSheet').classList.remove('hidden');
  };
  document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => $(b.dataset.close).classList.add('hidden'));
  document.querySelectorAll('.sheet-overlay').forEach(o => o.addEventListener('click', e => { if (e.target === o) o.classList.add('hidden'); }));
  document.querySelectorAll('.seg-btn').forEach(b => b.onclick = () => {
    document.querySelectorAll('.seg-btn').forEach(x => x.classList.remove('active'));
    b.classList.add('active'); settings.orientation = b.dataset.orientation;
  });
  $('pageSize').onchange = e => settings.pageSize = e.target.value;
  $('quality').oninput = e => { settings.quality = parseFloat(e.target.value); $('qualityVal').textContent = settings.quality.toFixed(2); };
  $('margin').oninput = e => { settings.margin = parseInt(e.target.value); $('marginVal').textContent = settings.margin + ' 毫米'; };
  $('onePerPage').onchange = e => settings.onePerPage = e.target.checked;
  $('autoEnhance').onchange = e => settings.autoEnhance = e.target.checked;
  $('fileName').onchange = e => settings.fileName = e.target.value.trim() || '我的PDF';

  // ---- 生成 PDF ----
  const PAGE_SIZES = {
    a4: [210, 297], letter: [216, 279], a5: [148, 210]
  };
  async function generatePdf() {
    if (!images.length) { toast('请先添加图片'); return; }
    $('progressOverlay').classList.remove('hidden');
    setProgress(0, '准备中…');
    try {
      const { jsPDF } = window.jspdf;
      const [pw, ph] = PAGE_SIZES[settings.pageSize] || PAGE_SIZES.a4;
      const W = settings.orientation === 'landscape' ? ph : pw;
      const H = settings.orientation === 'landscape' ? pw : ph;
      const pdf = new jsPDF({ orientation: settings.orientation, unit: 'mm', format: settings.pageSize });
      const m = settings.margin;
      const availW = W - m * 2, availH = H - m * 2;

      for (let i = 0; i < images.length; i++) {
        setProgress(Math.round(i / images.length * 90), `正在处理第 ${i + 1}/${images.length} 张…`);
        await new Promise(r => setTimeout(r, 0)); // 让 UI 刷新
        const img = images[i];
        if (i > 0 && settings.onePerPage) pdf.addPage([W, H], settings.orientation);
        if (settings.onePerPage) {
          const ratio = img.width / img.height;
          let w = availW, h = w / ratio;
          if (h > availH) { h = availH; w = h * ratio; }
          pdf.addImage(img.dataUrl, 'JPEG', m + (availW - w) / 2, m + (availH - h) / 2, w, h);
        } else {
          // 单页平铺模式：简单纵向堆叠到多页
          const usablePerPage = availH;
          let scale = availW / img.width;
          let h = img.height * scale;
          let y = m;
          if (y + h > H - m) { pdf.addPage([W, H], settings.orientation); y = m; }
          pdf.addImage(img.dataUrl, 'JPEG', m, y, availW, h);
        }
      }
      setProgress(95, '即将完成…');
      lastPdfName = (settings.fileName || '我的PDF').replace(/[\\/:*?"<>|]/g, '_') + '.pdf';
      lastPdfBlob = pdf.output('blob');
      setProgress(100, '完成！');
      setTimeout(() => {
        $('progressOverlay').classList.add('hidden');
        $('pdfName').textContent = lastPdfName;
        $('pdfSize').textContent = `${fmtSize(lastPdfBlob.size)} · ${images.length} 页`.replace(' KB',' 千字节').replace(' MB',' 兆字节').replace(' B',' 字节');
        $('saveSheet').classList.remove('hidden');
      }, 300);
    } catch (e) {
      $('progressOverlay').classList.add('hidden');
      toast('生成失败：' + (e.message || e), 4000);
      console.error(e);
    }
  }
  function setProgress(pct, text) {
    $('progressFill').style.width = pct + '%';
    $('progressText').textContent = text;
  }

  // ---- 保存 PDF ----
  async function saveToDevice() {
    if (!lastPdfBlob) return;
    const base64 = await blobToBase64(lastPdfBlob);
    // 环境0: 自定义原生插件 —— 打开系统文件夹选择器，用户自选保存位置（核心功能）
    if (isNative && PdfSaver) {
      try {
        await PdfSaver.savePdf({ fileName: lastPdfName, data: base64 });
        toast('PDF 已保存到你选择的位置', 3000);
        $('saveSheet').classList.add('hidden');
        return;
      } catch (e) {
        if (e && /cancel/i.test(String(e.message || e))) return;
        console.warn('PdfSaver failed, fallback', e);
      }
    }
    // 环境1: Capacitor Filesystem —— 保存到文档目录（Android 上可通过系统文件管理器访问）
    if (isNative && Filesystem) {
      try {
        const dir = (Filesystem.Directory && Filesystem.Directory.Documents) || 'DOCUMENTS';
        const res = await Filesystem.writeFile({ path: lastPdfName, data: base64, directory: dir, recursive: true });
        toast('已保存：' + (res.uri || lastPdfName), 3500);
        $('saveSheet').classList.add('hidden');
        return;
      } catch (e) { console.warn('Filesystem save failed', e); }
    }
    // 环境2: 浏览器 File System Access API —— 可选择保存位置
    if (!isNative && window.showSaveFilePicker) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: lastPdfName,
          types: [{ description: 'PDF 文件', accept: { 'application/pdf': ['.pdf'] } }]
        });
        const writable = await handle.createWritable();
        await writable.write(lastPdfBlob);
        await writable.close();
        toast('已保存到你选择的位置');
        $('saveSheet').classList.add('hidden');
        return;
      } catch (e) { if (e.name === 'AbortError') return; console.warn(e); }
    }
    // 环境3: 下载
    downloadBlob(lastPdfBlob, lastPdfName);
    toast('已开始下载 PDF');
    $('saveSheet').classList.add('hidden');
  }

  // 查看 PDF：内置 pdf.js 渲染预览（无需依赖手机是否安装阅读器）
  let pdfDoc = null;
  let pdfWorkerReady = false;
  function initPdfWorker() {
    if (pdfWorkerReady || !window.pdfjsLib) return;
    try {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdfjs/pdf.worker.min.js';
      pdfWorkerReady = true;
    } catch (e) { console.warn('pdf worker init', e); }
  }
  async function viewPdf() {
    if (!lastPdfBlob) return;
    $('saveSheet').classList.add('hidden');
    $('pdfViewer').classList.remove('hidden');
    const pages = $('pdfPages');
    pages.innerHTML = '<div style="color:#aaa;padding:40px;text-align:center;width:100%">正在加载 PDF…</div>';
    $('pdfPageInfo').textContent = '加载中…';
    try {
      initPdfWorker();
      const buf = await lastPdfBlob.arrayBuffer();
      pdfDoc = await window.pdfjsLib.getDocument({ data: new Uint8Array(buf) }).promise;
      pages.innerHTML = '';
      const total = pdfDoc.numPages;
      // 逐页渲染
      for (let n = 1; n <= total; n++) {
        const page = await pdfDoc.getPage(n);
        const wrap = document.createElement('div');
        wrap.className = 'pdf-page-wrap';
        const canvas = document.createElement('canvas');
        const viewport = page.getViewport({ scale: 1 });
        const containerW = pages.clientWidth ? pages.clientWidth - 24 : 360;
        const scale = containerW / viewport.width;
        const vp = page.getViewport({ scale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(vp.width * dpr);
        canvas.height = Math.floor(vp.height * dpr);
        canvas.style.width = Math.floor(vp.width) + 'px';
        canvas.style.height = Math.floor(vp.height) + 'px';
        const ctx = canvas.getContext('2d');
        ctx.scale(dpr, dpr);
        wrap.appendChild(canvas);
        pages.appendChild(wrap);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        if (n === 1) $('pdfPageInfo').textContent = `第 1 / ${total} 页`;
      }
      $('pdfPageInfo').textContent = `共 ${total} 页`;
      // 滚动时更新页码提示
      pages.onscroll = () => {
        if (!total) return;
        const wraps = pages.querySelectorAll('.pdf-page-wrap');
        let cur = 1;
        const mid = pages.scrollTop + pages.clientHeight / 3;
        wraps.forEach((w, i) => { if (w.offsetTop <= mid) cur = i + 1; });
        $('pdfPageInfo').textContent = `第 ${cur} / ${total} 页`;
      };
    } catch (e) {
      console.warn('内置预览失败', e);
      pages.innerHTML = '<div style="color:#ccc;padding:40px;text-align:center;width:100%">预览失败，可用右上角「其他应用」打开</div>';
      $('pdfPageInfo').textContent = '预览失败';
    }
  }
  $('pdfViewerClose').onclick = () => $('pdfViewer').classList.add('hidden');
  $('pdfViewerOpenApp').onclick = async () => {
    if (!lastPdfBlob) return;
    try {
      const base64 = await blobToBase64(lastPdfBlob);
      await PdfSaver.openPdf({ fileName: lastPdfName, data: base64 });
    } catch (e) { toast('没有可用的阅读器：' + (e.message || e), 3000); }
  };

  async function sharePdf() {
    if (!lastPdfBlob) return;
    const base64 = await blobToBase64(lastPdfBlob);
    // 优先用原生系统分享（可靠调起微信/QQ）
    if (isNative && PdfSaver) {
      try {
        await PdfSaver.sharePdfFile({ fileName: lastPdfName, data: base64 });
        return;
      } catch (e) { console.warn('native share failed, fallback', e); }
    }
    if (isNative && Share && Filesystem) {
      try {
        const dir = (Filesystem.Directory && Filesystem.Directory.Cache) || 'CACHE';
        const res = await Filesystem.writeFile({ path: lastPdfName, data: base64, directory: dir });
        await Share.share({ title: lastPdfName, files: [res.uri], dialogTitle: '保存或分享 PDF' });
        return;
      } catch (e) {
        if (e && String(e).indexOf('cancel') >= 0) return;
        console.warn(e);
      }
    }
    // Web: Web Share API
    if (navigator.canShare) {
      try {
        const file = new File([lastPdfBlob], lastPdfName, { type: 'application/pdf' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: lastPdfName });
          return;
        }
      } catch (e) { if (e.name === 'AbortError') return; }
    }
    downloadBlob(lastPdfBlob, lastPdfName);
    toast('已开始下载 PDF');
  }

  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);
  }

  // ---- 绑定 ----
  $('takePhotoBtn').onclick = takePhoto;
  $('importBtn').onclick = importImages;
  $('addMoreBtn').onclick = importImages;
  $('clearAllBtn').onclick = () => {
    if (!images.length) return;
    if (confirm('确定清空所有图片吗？')) { images = []; render(); toast('已清空'); }
  };
  $('shutterBtn').onclick = captureFrame;
  $('cameraClose').onclick = closeCamera;
  $('cameraDone').onclick = closeCamera;
  $('switchCamBtn').onclick = switchCamera;
  setupZoomGestures();

  $('generateBtn').onclick = generatePdf;
  $('viewPdf').onclick = viewPdf;
  $('saveToDevice').onclick = saveToDevice;
  $('sharePdf').onclick = sharePdf;
  cameraInput.addEventListener('change', e => {
    if (e.target.files.length) { readFiles(e.target.files); askMorePhotos(); }
  });
  fileInput.addEventListener('change', e => { if (e.target.files.length) readFiles(e.target.files); });

  render();
  $('appVersion').textContent = APP_VERSION;

  // 注册 Service Worker（PWA 离线支持）
  if ('serviceWorker' in navigator && !isNative) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
})();
