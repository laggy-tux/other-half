import { SONG, BEATS, GRAYSCALE, PHOTO_SIZE, JPEG_QUALITY, COLORS } from './config.js';

const $ = (sel) => document.querySelector(sel);

const screens = {
  landing: $('#screen-landing'),
  permission: $('#screen-permission'),
  capture: $('#screen-capture'),
  name: $('#screen-name'),
  share: $('#screen-share'),
  finished: $('#screen-finished'),
  notFound: $('#screen-not-found'),
};

const state = {
  sessionId: null,
  side: 'a', // 'a' | 'b'
  facingMode: 'user',
  stream: null,
  audio: null,
  wakeLock: null,
  rafId: null,
  isCapturing: false,
  aborted: false,
  aFiles: [null, null, null, null],
  names: { a: '', b: '' },
  capturedBlobs: [null, null, null, null],
  capturedUrls: [null, null, null, null],
  retryPoses: [],
  allowCompletedBOverwrite: false,
  lastUploadError: '',
  failedUploadPoses: [],
  finishedBlob: null,
};

const HEART_SVG = `
  <svg class="row-heart" viewBox="0 0 40 36" fill="none" aria-hidden="true">
    <path
      d="M20 32.5C20 32.5 4 22.6 4 11.8C4 6.8 7.9 3 12.8 3C15.9 3 18.6 4.7 20 7.2C21.4 4.7 24.1 3 27.2 3C32.1 3 36 6.8 36 11.8C36 22.6 20 32.5 20 32.5Z"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-dasharray="3.5 3"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
`;

// Seeded PRNG for deterministic torn paper edges
function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function initTornClipPath() {
  const clip = $('#torn-strip-clip');
  if (!clip) return;
  const rng = mulberry32(4207);
  const pts = [];
  const stepsX = 36;
  const stepsY = 80;
  const ampX = 0.009;
  const ampY = 0.004;

  // Top edge (left -> right)
  for (let i = 0; i <= stepsX; i++) {
    const x = i / stepsX;
    const y = rng() * ampY;
    pts.push(`${x.toFixed(4)},${y.toFixed(4)}`);
  }
  // Right edge (top -> bottom)
  for (let i = 1; i <= stepsY; i++) {
    const x = 1 - rng() * ampX;
    const y = i / stepsY;
    pts.push(`${x.toFixed(4)},${y.toFixed(4)}`);
  }
  // Bottom edge (right -> left)
  for (let i = stepsX - 1; i >= 0; i--) {
    const x = i / stepsX;
    const y = 1 - rng() * ampY;
    pts.push(`${x.toFixed(4)},${y.toFixed(4)}`);
  }
  // Left edge (bottom -> top)
  for (let i = stepsY - 1; i >= 1; i--) {
    const x = rng() * ampX;
    const y = i / stepsY;
    pts.push(`${x.toFixed(4)},${y.toFixed(4)}`);
  }

  const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
  poly.setAttribute('points', pts.join(' '));
  clip.appendChild(poly);
}

// Generate a local grayscale studio-grain demo image (no external assets)
function createDemoPhotoDataUrl() {
  const size = 300;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  // Soft studio gradient background
  const grad = ctx.createRadialGradient(size * 0.35, size * 0.35, 10, size * 0.5, size * 0.5, size * 0.78);
  grad.addColorStop(0, '#c8c4bc');
  grad.addColorStop(0.55, '#68645e');
  grad.addColorStop(1, '#1e1c19');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  // Subtle silhouette suggestion
  ctx.fillStyle = 'rgba(20, 18, 16, 0.55)';
  ctx.beginPath();
  ctx.arc(size * 0.42, size * 0.42, size * 0.16, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(size * 0.42, size * 0.85, size * 0.3, size * 0.28, 0, Math.PI, Math.PI * 2);
  ctx.fill();

  // Film grain
  const imgData = ctx.getImageData(0, 0, size, size);
  const data = imgData.data;
  const rng = mulberry32(1337);
  for (let i = 0; i < data.length; i += 4) {
    const n = (rng() - 0.5) * 26;
    const v = Math.max(0, Math.min(255, data[i] + n));
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas.toDataURL('image/jpeg', 0.85);
}

function showScreen(name) {
  for (const [key, el] of Object.entries(screens)) {
    if (!el) continue;
    el.hidden = key !== name;
  }
}

function renderStripRows(container, { leftUrls = [], rightUrls = [], showPlaceholderOnRow0 = false, showPlaceholderAllRight = false }) {
  container.innerHTML = '';
  for (let i = 0; i < 4; i++) {
    const row = document.createElement('div');
    row.className = 'strip-row';

    const leftCell = document.createElement('div');
    leftCell.className = 'strip-cell';
    if (leftUrls[i]) {
      const img = document.createElement('img');
      img.src = leftUrls[i];
      img.alt = `person a photo, pose ${i + 1}`;
      leftCell.appendChild(img);
    }

    const rightCell = document.createElement('div');
    rightCell.className = 'strip-cell';
    if (rightUrls[i]) {
      const img = document.createElement('img');
      img.src = rightUrls[i];
      img.alt = `person b photo, pose ${i + 1}`;
      rightCell.appendChild(img);
    } else if (showPlaceholderAllRight || (showPlaceholderOnRow0 && i === 0)) {
      const ph = document.createElement('div');
      ph.className = 'cell-placeholder';
      ph.textContent = 'their half';
      rightCell.appendChild(ph);
    }

    row.appendChild(leftCell);
    row.appendChild(rightCell);

    if (i === 0) {
      row.insertAdjacentHTML('beforeend', HEART_SVG);
    }

    container.appendChild(row);
  }
}

function renderCaptureTray() {
  const tray = $('#capture-tray');
  tray.innerHTML = '';
  for (let i = 0; i < 4; i++) {
    const slot = document.createElement('div');
    slot.className = 'tray-slot';
    slot.dataset.pose = String(i);

    const leftHalf = document.createElement('div');
    leftHalf.className = 'tray-half';
    const leftUrl = state.side === 'a' ? state.capturedUrls[i] : state.aFiles[i];
    if (leftUrl) {
      const img = document.createElement('img');
      img.src = leftUrl;
      img.alt = `your photo, pose ${i + 1}`;
      leftHalf.appendChild(img);
    }

    const rightHalf = document.createElement('div');
    rightHalf.className = 'tray-half';
    const rightUrl = state.side === 'b' ? state.capturedUrls[i] : null;
    if (rightUrl) {
      const img = document.createElement('img');
      img.src = rightUrl;
      img.alt = `your photo, pose ${i + 1}`;
      rightHalf.appendChild(img);
    }

    slot.appendChild(leftHalf);
    slot.appendChild(rightHalf);
    tray.appendChild(slot);
  }
}

function updateTrayPose(poseIndex, url) {
  const slot = $(`.tray-slot[data-pose="${poseIndex}"]`);
  if (!slot) return;
  const halves = slot.querySelectorAll('.tray-half');
  const targetHalf = state.side === 'a' ? halves[0] : halves[1];
  targetHalf.innerHTML = '';
  const img = document.createElement('img');
  img.src = url;
  img.alt = `your photo, pose ${poseIndex + 1}`;
  targetHalf.appendChild(img);
  targetHalf.classList.remove('is-flash');
  void targetHalf.offsetWidth;
  targetHalf.classList.add('is-flash');
}

function setActiveTraySlot(poseIndex) {
  document.querySelectorAll('.tray-slot').forEach((el, idx) => {
    el.classList.toggle('is-active', idx === poseIndex);
  });
}

function isLikelyInAppBrowser() {
  const ua = navigator.userAgent || '';
  return /FBAN|FBAV|Instagram|Line\/|WhatsApp|Telegram|Snapchat|MicroMessenger/i.test(ua);
}

function showPermissionError(err) {
  const msgEl = $('#perm-message');
  const inAppHint = $('#perm-inapp-hint');
  const linkInput = $('#perm-link-input');

  const currentUrl = state.sessionId ? `${location.origin}/s/${state.sessionId}` : location.href;
  linkInput.value = currentUrl;

  if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
    msgEl.textContent = 'camera permission was denied. allow camera access in your browser settings to continue.';
  } else if (err && err.name === 'NotFoundError') {
    msgEl.textContent = 'no camera was found on this device.';
  } else {
    msgEl.textContent = 'could not access the camera. make sure you are on https and no other app is using it.';
  }

  inAppHint.hidden = !(isLikelyInAppBrowser() || state.side === 'b' || (err && err.name === 'NotAllowedError'));
  showScreen('permission');
}

async function startCamera() {
  stopCamera();
  const video = $('#camera-video');
  const constraints = {
    video: {
      facingMode: state.facingMode,
      width: { ideal: 1280 },
      height: { ideal: 720 },
    },
    audio: false,
  };

  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  state.stream = stream;
  video.srcObject = stream;
  video.classList.toggle('is-mirrored', state.facingMode === 'user');
  video.classList.toggle('is-grayscale', GRAYSCALE);
  await video.play();
}

function stopCamera() {
  if (state.stream) {
    state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
  }
  const video = $('#camera-video');
  if (video) video.srcObject = null;
}

function applyGrayscale(ctx, size) {
  const image = ctx.getImageData(0, 0, size, size);
  const { data } = image;
  for (let i = 0; i < data.length; i += 4) {
    const gray = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    const contrasted = Math.max(0, Math.min(255, (gray - 128) * 1.05 + 128));
    data[i] = contrasted;
    data[i + 1] = contrasted;
    data[i + 2] = contrasted;
  }
  ctx.putImageData(image, 0, 0);
}

async function acquireWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      state.wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch {
    // Ignore wake lock failures
  }
}

function releaseWakeLock() {
  if (state.wakeLock) {
    state.wakeLock.release().catch(() => {});
    state.wakeLock = null;
  }
}

function initAudio() {
  if (!state.audio) {
    state.audio = new Audio(SONG);
    state.audio.preload = 'auto';
    state.audio.load();
  }
  return state.audio;
}

function captureFrameBlob() {
  const video = $('#camera-video');
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return Promise.resolve(null);

  const side = Math.min(vw, vh);
  const sx = (vw - side) / 2;
  const sy = (vh - side) / 2;

  const canvas = document.createElement('canvas');
  canvas.width = PHOTO_SIZE;
  canvas.height = PHOTO_SIZE;
  const ctx = canvas.getContext('2d');

  ctx.save();
  if (state.facingMode === 'user') {
    ctx.translate(PHOTO_SIZE, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(video, sx, sy, side, side, 0, 0, PHOTO_SIZE, PHOTO_SIZE);
  ctx.restore();
  if (GRAYSCALE) applyGrayscale(ctx, PHOTO_SIZE);

  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), 'image/jpeg', JPEG_QUALITY);
  });
}

async function uploadPoseWithRetry(sessionId, side, pose, blob) {
  const redoParam = side === 'b' && state.allowCompletedBOverwrite ? '?redo=1' : '';
  const url = `/api/session/${sessionId}/${side}/${pose}${redoParam}`;
  const MAX_ATTEMPTS = 4;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'image/jpeg' },
        body: blob,
      });
      if (res.ok) return true;
      if (res.status === 409) return true;
      const detail = (await res.text().catch(() => '')).slice(0, 160);
      state.lastUploadError = `${res.status} ${detail}`.trim();
      console.error('Upload failed', pose + 1, state.lastUploadError);
      // Retry server errors, rate limits, and a 404 (a brand-new session may not be
      // visible to the next serverless instance for a moment). Other 4xx are final.
      const retryable = res.status >= 500 || res.status === 429 || res.status === 404;
      if (!retryable) return false;
    } catch (err) {
      state.lastUploadError = `network error: ${err?.message || err}`;
      console.error('Upload network error', pose + 1, err);
    }
    if (attempt < MAX_ATTEMPTS - 1) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
  }
  return false;
}

async function getMissingPoses() {
  try {
    const res = await fetch(`/api/session/${state.sessionId}`);
    if (!res.ok) return null;
    const { files } = await res.json();
    if (!Array.isArray(files)) return null;
    return [0, 1, 2, 3].filter((pose) => !files.includes(`${state.side}${pose}.jpg`));
  } catch {
    return null;
  }
}

async function ensureCapturedPosesUploaded() {
  for (let attempt = 0; attempt < 2; attempt++) {
    const missing = await getMissingPoses();
    if (!missing) return null;
    const failedRedoPoses = state.allowCompletedBOverwrite
      ? state.failedUploadPoses
      : [];
    const posesToUpload = [...new Set([...missing, ...failedRedoPoses])];
    if (posesToUpload.length === 0) return [];

    await Promise.all(
      posesToUpload.map(async (pose) => {
        const blob = state.capturedBlobs[pose];
        const uploaded = blob
          ? await uploadPoseWithRetry(state.sessionId, state.side, pose, blob)
          : false;
        if (uploaded) {
          state.failedUploadPoses = state.failedUploadPoses.filter((failedPose) => failedPose !== pose);
        } else if (!state.failedUploadPoses.includes(pose)) {
          state.failedUploadPoses.push(pose);
        }
      })
    );
  }

  const missing = await getMissingPoses();
  if (!missing) return null;
  return [
    ...new Set([
      ...missing,
      ...(state.allowCompletedBOverwrite ? state.failedUploadPoses : []),
    ]),
  ];
}

function triggerFlash() {
  const flash = $('#flash-overlay');
  flash.classList.remove('is-flashing');
  void flash.offsetWidth;
  flash.classList.add('is-flashing');
  if (navigator.vibrate) {
    try {
      navigator.vibrate(30);
    } catch {
      // Ignore
    }
  }
}

function runCountdown() {
  return new Promise((resolve) => {
    const overlay = $('#countdown-overlay');
    overlay.hidden = false;
    let count = 3;
    overlay.textContent = String(count);

    const timer = setInterval(() => {
      if (state.aborted) {
        clearInterval(timer);
        overlay.hidden = true;
        resolve(false);
        return;
      }
      count -= 1;
      if (count > 0) {
        overlay.textContent = String(count);
      } else {
        clearInterval(timer);
        overlay.hidden = true;
        resolve(true);
      }
    }, 900);
  });
}

function waitForAudioTap() {
  return new Promise((resolve) => {
    const overlay = $('#audio-unlock-overlay');
    overlay.hidden = false;
    const btn = $('#btn-tap-audio');
    const handler = async () => {
      btn.removeEventListener('click', handler);
      overlay.hidden = true;
      try {
        state.audio.currentTime = 0;
        await state.audio.play();
      } catch {
        // Proceed even if audio fails
      }
      resolve();
    };
    btn.addEventListener('click', handler);
  });
}

function abortCapture(showInterrupt = false) {
  state.isCapturing = false;
  state.aborted = true;
  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
  if (state.audio) {
    state.audio.pause();
    state.audio.currentTime = 0;
  }
  $('#viewfinder-wrap').classList.remove('is-pulsing');
  $('#pose-status').classList.remove('is-pulsing');
  releaseWakeLock();
  if (showInterrupt) {
    $('#interrupt-overlay').hidden = false;
  }
}

async function beginCaptureSequence(
  posesToCapture = [0, 1, 2, 3],
  isRetry = false,
  allowCompletedBOverwrite = state.allowCompletedBOverwrite
) {
  state.aborted = false;
  state.isCapturing = true;
  state.allowCompletedBOverwrite = allowCompletedBOverwrite;
  if (!isRetry) {
    state.capturedBlobs = [null, null, null, null];
    state.capturedUrls.forEach((u) => u && URL.revokeObjectURL(u));
    state.capturedUrls = [null, null, null, null];
  } else {
    for (const pose of posesToCapture) {
      if (state.capturedUrls[pose]) URL.revokeObjectURL(state.capturedUrls[pose]);
      state.capturedBlobs[pose] = null;
      state.capturedUrls[pose] = null;
    }
  }

  $('#interrupt-overlay').hidden = true;
  $('#interrupt-overlay').querySelector('p').textContent = 'take paused when app was backgrounded.';
  $('#audio-unlock-overlay').hidden = true;
  $('#upload-status').textContent = '';
  $('#pose-status').textContent = 'GET READY';
  $('#beat-timer-bar').style.width = '0%';
  $('#beat-timer-label').textContent = `${BEATS[0].toFixed(1)}s`;
  renderCaptureTray();
  showScreen('capture');

  try {
    await startCamera();
  } catch (err) {
    state.isCapturing = false;
    showPermissionError(err);
    return;
  }

  state.retryPoses = [];
  state.failedUploadPoses = [];
  await acquireWakeLock();

  // Unlock audio in user gesture context before countdown
  const audio = initAudio();
  try {
    audio.currentTime = 0;
    await audio.play();
    audio.pause();
    audio.currentTime = 0;
  } catch {
    // Will prompt tap-to-start if needed after countdown
  }

  const ok = await runCountdown();
  if (!ok || state.aborted) return;

  // Ensure session exists for A
  if (state.side === 'a' && !state.sessionId) {
    try {
      const res = await fetch('/api/session', { method: 'POST' });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 160);
        throw new Error(`${res.status} ${detail}`.trim());
      }
      const data = await res.json();
      if (!data?.id) throw new Error('no session id returned');
      state.sessionId = data.id;
      history.replaceState(null, '', `/s/${state.sessionId}`);
    } catch (err) {
      console.error('Session creation failed', err);
      $('#upload-status').textContent = `could not create session (${err?.message || 'network error'})`;
      abortCapture(true);
      return;
    }
  }

  // Start song
  try {
    audio.currentTime = 0;
    await audio.play();
  } catch {
    await waitForAudioTap();
  }

  if (state.aborted) return;

  const viewfinder = $('#viewfinder-wrap');
  const poseBadge = $('#pose-status');
  viewfinder.classList.add('is-pulsing');
  poseBadge.classList.add('is-pulsing');

  let nextBeat = 0;
  const uploadPromises = [];

  const updatePoseIndicator = (idx) => {
    const num = Math.min(idx + 1, BEATS.length);
    poseBadge.textContent = `POSE ${num} / ${BEATS.length}`;
    setActiveTraySlot(idx);
  };
  updatePoseIndicator(posesToCapture[0] ?? 0);

  const tick = () => {
    if (state.aborted || !state.isCapturing) return;

    const t = audio.currentTime;
    if (nextBeat < BEATS.length) {
      const prevBeat = nextBeat === 0 ? 0 : BEATS[nextBeat - 1];
      const targetBeat = BEATS[nextBeat];
      const span = Math.max(0.01, targetBeat - prevBeat);
      const pct = Math.max(0, Math.min(100, ((t - prevBeat) / span) * 100));
      const rem = Math.max(0, targetBeat - t);
      $('#beat-timer-bar').style.width = `${pct.toFixed(1)}%`;
      $('#beat-timer-label').textContent = `${rem.toFixed(1)}s`;
    }

    if (nextBeat < BEATS.length && t >= BEATS[nextBeat]) {
      const poseIdx = nextBeat;
      nextBeat += 1;

      if (posesToCapture.includes(poseIdx)) {
        triggerFlash();
        const promise = captureFrameBlob().then(async (blob) => {
          if (!blob || state.aborted) return;
          state.capturedBlobs[poseIdx] = blob;
          const objUrl = URL.createObjectURL(blob);
          state.capturedUrls[poseIdx] = objUrl;
          updateTrayPose(poseIdx, objUrl);

          $('#upload-status').textContent = `saving pose ${poseIdx + 1}...`;
          const uploaded = await uploadPoseWithRetry(state.sessionId, state.side, poseIdx, blob);
          if (!uploaded) {
            if (!state.failedUploadPoses.includes(poseIdx)) {
              state.failedUploadPoses.push(poseIdx);
            }
            $('#upload-status').textContent = `pose ${poseIdx + 1} upload failed`;
          } else {
            state.failedUploadPoses = state.failedUploadPoses.filter((pose) => pose !== poseIdx);
            $('#upload-status').textContent = '';
          }
        });
        uploadPromises.push(promise);
      }

      if (nextBeat < BEATS.length) {
        updatePoseIndicator(nextBeat);
      }
    }

    if (nextBeat < BEATS.length) {
      state.rafId = requestAnimationFrame(tick);
    } else {
      finishCaptureSequence(uploadPromises);
    }
  };

  state.rafId = requestAnimationFrame(tick);
}

async function finishCaptureSequence(uploadPromises) {
  state.isCapturing = false;
  $('#viewfinder-wrap').classList.remove('is-pulsing');
  $('#pose-status').classList.remove('is-pulsing');
  $('#pose-status').textContent = 'SAVING...';

  await Promise.all(uploadPromises);
  if (state.audio) {
    state.audio.pause();
  }
  stopCamera();
  releaseWakeLock();

  const missing = await ensureCapturedPosesUploaded();
  if (missing === null || missing.length > 0) {
    state.retryPoses = missing ?? [...new Set(state.failedUploadPoses)];
    const poseNumbers = state.retryPoses.map((pose) => pose + 1);
    const failedDescription = poseNumbers.length
      ? `could not save pose${poseNumbers.length > 1 ? 's' : ''} ${poseNumbers.join(', ')}.`
      : 'could not verify which photos were saved.';
    const why = state.lastUploadError ? ` (${state.lastUploadError})` : '';
    $('#upload-status').textContent = failedDescription + why;
    $('#interrupt-overlay').querySelector('p').textContent =
      `${failedDescription}${why} tap retry to redo only the missing photos.`;
    $('#interrupt-overlay').hidden = false;
    return;
  }

  history.replaceState(null, '', `/s/${state.sessionId}`);
  showNameScreen();
}

async function retryMissingPoses() {
  const missing = await getMissingPoses();
  const fallback = state.retryPoses.length
    ? state.retryPoses
    : [...new Set(state.failedUploadPoses)];
  const poses = state.allowCompletedBOverwrite && missing
    ? [...new Set([...missing, ...state.failedUploadPoses])]
    : missing ?? (fallback.length ? fallback : null);

  if (missing?.length === 0 && (!state.allowCompletedBOverwrite || state.failedUploadPoses.length === 0)) {
    history.replaceState(null, '', `/s/${state.sessionId}`);
    showNameScreen();
    return;
  }
  if (!poses) {
    $('#upload-status').textContent = 'could not check saved photos. please try again in a moment.';
    return;
  }
  beginCaptureSequence(poses, true);
}

function renderStripFooter(footerEl, names) {
  const left = (names?.a || '').trim();
  const right = (names?.b || '').trim();
  if (!left && !right) {
    footerEl.hidden = true;
    return;
  }
  footerEl.querySelector('.strip-name-left').textContent = left;
  footerEl.querySelector('.strip-name-right').textContent = right;
  footerEl.hidden = false;
}

function showNameScreen() {
  const input = $('#input-your-name');
  input.value = state.names[state.side] || '';
  $('#btn-save-name').querySelector('span').textContent =
    state.side === 'a' ? 'CONTINUE' : 'SEE STRIP';
  showScreen('name');
  input.focus();
}

function showShareScreen() {
  const shareUrl = `${location.origin}/s/${state.sessionId}`;
  $('#share-link-input').value = shareUrl;
  $('#share-feedback').textContent = '';
  $('#copy-link-label').textContent = 'COPY LINK';

  const nativeBtn = $('#btn-native-share');
  nativeBtn.hidden = !navigator.share;

  renderStripRows($('#share-strip-rows'), {
    leftUrls: state.capturedUrls,
    showPlaceholderAllRight: true,
  });
  renderStripFooter($('#share-strip-footer'), state.names);

  showScreen('share');
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function traceDeckledRect(ctx, x, y, w, h) {
  const rng = mulberry32(4207);
  const step = 18;
  const amp = 6;
  ctx.beginPath();
  ctx.moveTo(x, y);
  for (let px = x + step; px < x + w; px += step) {
    ctx.lineTo(px, y + (rng() - 0.5) * amp);
  }
  ctx.lineTo(x + w, y);
  for (let py = y + step; py < y + h; py += step) {
    ctx.lineTo(x + w + (rng() - 0.5) * amp, py);
  }
  ctx.lineTo(x + w, y + h);
  for (let px = x + w - step; px > x; px -= step) {
    ctx.lineTo(px, y + h + (rng() - 0.5) * amp);
  }
  ctx.lineTo(x, y + h);
  for (let py = y + h - step; py > y; py -= step) {
    ctx.lineTo(x + (rng() - 0.5) * amp, py);
  }
  ctx.closePath();
}

function drawDashedHeart(ctx, cx, cy) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(2.4, 2.4);
  ctx.translate(-20, -18);

  ctx.beginPath();
  ctx.moveTo(20, 32.5);
  ctx.bezierCurveTo(20, 32.5, 4, 22.6, 4, 11.8);
  ctx.bezierCurveTo(4, 6.8, 7.9, 3, 12.8, 3);
  ctx.bezierCurveTo(15.9, 3, 18.6, 4.7, 20, 7.2);
  ctx.bezierCurveTo(21.4, 4.7, 24.1, 3, 27.2, 3);
  ctx.bezierCurveTo(32.1, 3, 36, 6.8, 36, 11.8);
  ctx.bezierCurveTo(36, 22.6, 20, 32.5, 20, 32.5);
  ctx.closePath();

  ctx.strokeStyle = COLORS.dash;
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 3.5]);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.restore();
}

export async function composeStrip(id) {
  let names = { ...state.names };
  try {
    const res = await fetch(`/api/session/${id}`);
    if (res.ok) {
      const data = await res.json();
      if (data.names) names = data.names;
    }
  } catch {
    // Use cached state.names
  }

  const nameA = (names.a || '').trim();
  const nameB = (names.b || '').trim();
  const hasNames = Boolean(nameA || nameB);

  const pad = 48;
  const rowGap = 24;
  const footerH = hasNames ? 56 : 0;
  const cellW = 600;
  const cellH = 600;
  const contentW = cellW * 2;
  const contentH = cellH * 4 + rowGap * 3;
  const width = contentW + pad * 2;
  const height = contentH + pad * 2 + footerH;

  const canvas = $('#finished-canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, width, height);

  // Paper silhouette with deckled/torn edges
  ctx.save();
  traceDeckledRect(ctx, 4, 4, width - 8, height - 8);
  ctx.fillStyle = COLORS.paper;
  ctx.fill();
  ctx.strokeStyle = COLORS.paperEdge;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.clip();

  // Subtle paper grain
  const rng = mulberry32(99);
  ctx.fillStyle = 'rgba(236, 233, 227, 0.025)';
  for (let i = 0; i < 4500; i++) {
    ctx.fillRect(rng() * width, rng() * height, 2, 2);
  }

  // Load all 8 images
  const bust = `?t=${Date.now()}`;
  const imgs = await Promise.all(
    [0, 1, 2, 3].map(async (p) => {
      const [aImg, bImg] = await Promise.all([
        loadImage(`/photos/${id}/a${p}.jpg${bust}`).catch(() => null),
        loadImage(`/photos/${id}/b${p}.jpg${bust}`).catch(() => null),
      ]);
      return [aImg, bImg];
    })
  );

  for (let r = 0; r < 4; r++) {
    const ry = pad + r * (cellH + rowGap);
    ctx.fillStyle = COLORS.frame;
    ctx.fillRect(pad, ry, contentW, cellH);

    const [aImg, bImg] = imgs[r];
    if (aImg) ctx.drawImage(aImg, pad, ry, cellW, cellH);
    if (bImg) ctx.drawImage(bImg, pad + cellW, ry, cellW, cellH);

    // 2px center seam
    ctx.fillStyle = COLORS.seam;
    ctx.fillRect(pad + cellW - 1, ry, 2, cellH);

    // Dashed heart on first row seam
    if (r === 0) {
      drawDashedHeart(ctx, pad + cellW, ry + cellH / 2);
    }
  }

  // Bottom left and right names
  if (hasNames) {
    const textY = pad + contentH + footerH - 4;
    ctx.fillStyle = COLORS.inkMuted;
    ctx.font = "600 28px 'Archivo Variable', 'Archivo', 'Liberation Sans', sans-serif";
    ctx.textBaseline = 'alphabetic';
    if (nameA) {
      ctx.textAlign = 'left';
      ctx.fillText(nameA.toLowerCase(), pad, textY, contentW * 0.46);
    }
    if (nameB) {
      ctx.textAlign = 'right';
      ctx.fillText(nameB.toLowerCase(), width - pad, textY, contentW * 0.46);
    }
  }

  ctx.restore();

  state.finishedBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  return canvas;
}

async function showFinishedScreen(id) {
  showScreen('finished');
  $('#download-hint').textContent = '';
  await composeStrip(id);
  state.allowCompletedBOverwrite = false;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

async function route() {
  const path = location.pathname;
  if (path === '/' || path === '') {
    state.sessionId = null;
    state.side = 'a';
    const demoUrl = createDemoPhotoDataUrl();
    renderStripRows($('#preview-strip-rows'), {
      leftUrls: [demoUrl],
      showPlaceholderOnRow0: true,
    });
    showScreen('landing');
    return;
  }

  const match = /^\/s\/([\w-]{8})\/?$/.exec(path);
  if (!match) {
    showScreen('notFound');
    return;
  }

  const id = match[1];
  try {
    const res = await fetch(`/api/session/${id}`);
    if (!res.ok) {
      showScreen('notFound');
      return;
    }
    const { files, names } = await res.json();
    state.names = { a: names?.a || '', b: names?.b || '' };
    const hasA = [0, 1, 2, 3].every((p) => files.includes(`a${p}.jpg`));
    const hasB = [0, 1, 2, 3].every((p) => files.includes(`b${p}.jpg`));

    state.sessionId = id;

    if (hasA && hasB) {
      state.side = 'b';
      await showFinishedScreen(id);
      return;
    }

    if (hasA && !hasB) {
      state.side = 'b';
      state.retryPoses = [0, 1, 2, 3].filter((pose) => !files.includes(`b${pose}.jpg`));
      state.aFiles = [0, 1, 2, 3].map((p) => `/photos/${id}/a${p}.jpg`);
      $('#landing-headline').innerHTML = 'YOUR HALF<br>2 people<br>Infinite memories';
      const bodyEl = $('#landing-body');
      if (bodyEl) {
        bodyEl.textContent =
          'your friend took their half. press start to record yours on the same beats.';
      }
      $('#btn-make-own').classList.remove('is-hidden');
      renderStripRows($('#preview-strip-rows'), {
        leftUrls: state.aFiles,
        showPlaceholderAllRight: true,
      });
      renderStripFooter($('#preview-strip-footer'), state.names);
      showScreen('landing');
      return;
    }

    // Session exists but A is incomplete -> treat visitor as A
    state.side = 'a';
    state.retryPoses = [0, 1, 2, 3].filter((pose) => !files.includes(`a${pose}.jpg`));
    const demoUrl = createDemoPhotoDataUrl();
    renderStripRows($('#preview-strip-rows'), {
      leftUrls: [demoUrl],
      showPlaceholderOnRow0: true,
    });
    showScreen('landing');
  } catch {
    showScreen('notFound');
  }
}

// Event bindings
$('#btn-start').addEventListener('click', () => {
  if (state.retryPoses.length || state.failedUploadPoses.length) {
    retryMissingPoses();
  } else {
    beginCaptureSequence();
  }
});

$('#btn-make-own').addEventListener('click', () => {
  location.href = '/';
});

$('#btn-perm-retry').addEventListener('click', () => {
  const retryPoses = state.retryPoses.length ? state.retryPoses : [...new Set(state.failedUploadPoses)];
  const isRetry = retryPoses.length > 0;
  beginCaptureSequence(isRetry ? retryPoses : [0, 1, 2, 3], isRetry);
});

$('#btn-perm-back').addEventListener('click', () => {
  showScreen('landing');
});

$('#btn-perm-copy').addEventListener('click', async () => {
  const ok = await copyText($('#perm-link-input').value);
  $('#btn-perm-copy').textContent = ok ? 'copied!' : 'copy failed';
});

$('#btn-flip-cam').addEventListener('click', async () => {
  state.facingMode = state.facingMode === 'user' ? 'environment' : 'user';
  try {
    await startCamera();
  } catch {
    state.facingMode = state.facingMode === 'user' ? 'environment' : 'user';
  }
});

$('#btn-cancel-capture').addEventListener('click', () => {
  abortCapture(false);
  stopCamera();
  showScreen('landing');
});

$('#btn-retry-take').addEventListener('click', () => {
  retryMissingPoses();
});

async function submitNameAndContinue(nameValue) {
  const trimmed = (nameValue || '').trim().slice(0, 24);
  state.names[state.side] = trimmed;
  if (trimmed) {
    try {
      await fetch(`/api/session/${state.sessionId}/${state.side}/name`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      });
    } catch {
      // Proceed even if name save fails
    }
  }
  if (state.side === 'a') {
    showShareScreen();
  } else {
    await showFinishedScreen(state.sessionId);
  }
}

$('#name-form').addEventListener('submit', (e) => {
  e.preventDefault();
  submitNameAndContinue($('#input-your-name').value);
});

$('#btn-skip-name').addEventListener('click', () => {
  submitNameAndContinue('');
});

$('#btn-copy-link').addEventListener('click', async () => {
  const ok = await copyText($('#share-link-input').value);
  $('#copy-link-label').textContent = ok ? 'COPIED' : 'COPY LINK';
  $('#share-feedback').textContent = ok ? 'link copied to clipboard.' : 'select the link above to copy.';
});

$('#btn-native-share').addEventListener('click', async () => {
  try {
    await navigator.share({
      title: 'other half',
      text: 'finish the other half of our photo strip',
      url: $('#share-link-input').value,
    });
  } catch {
    // User cancelled share
  }
});

$('#btn-start-over').addEventListener('click', () => {
  location.href = '/';
});

$('#btn-new-strip').addEventListener('click', () => {
  location.href = '/';
});

$('#btn-redo-second-half').addEventListener('click', () => {
  state.side = 'b';
  beginCaptureSequence([0, 1, 2, 3], true, true);
});

$('#btn-download-png').addEventListener('click', async () => {
  if (!state.finishedBlob) return;
  const filename = `other-half-${state.sessionId}.png`;
  const file = new File([state.finishedBlob], filename, { type: 'image/png' });

  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'other half' });
      return;
    } catch {
      // Fall back to direct download
    }
  }

  const blobUrl = URL.createObjectURL(state.finishedBlob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  $('#download-hint').textContent = 'if download did not start, long-press the strip to save.';
  setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && state.isCapturing) {
    abortCapture(true);
  }
});

initTornClipPath();
route();
