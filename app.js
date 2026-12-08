(() => {
  'use strict';

  /**
   * Synchronized 238-Frame Canvas Engine + Continuous Apple-Style Scroll Typography.
   * Uses a bounded, adaptive sliding-window frame cache and throttled fetch/decode queues
   * to prevent mobile OOM crashes and tab reloads while preserving smooth 238-frame scrubbing.
   */
  const FRAME_COUNT = 238;
  const frameUrls = Array.from({ length: FRAME_COUNT }, (_, i) =>
    `frames/seq1/ezgif-frame-${String(i + 1).padStart(3, '0')}.jpg`
  );

  const canvas = document.getElementById('stage');
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });

  const blobs = new Array(FRAME_COUNT).fill(null);
  const fetching = new Set();
  const retryCounts = new Uint8Array(FRAME_COUNT);
  const retryAfter = new Float64Array(FRAME_COUNT);
  const bitmaps = new Map();
  const decoding = new Set();

  const MAX_RETRIES = 2;

  function getMemoryProfile() {
    const narrow = window.innerWidth <= 768;
    const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    const lowRam = typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 4;
    const isMobile = narrow || coarse || lowRam;

    return isMobile
      ? {
          isMobile: true,
          maxBitmaps: 14,
          predecodeAhead: 7,
          predecodeBehind: 4,
          blobAhead: 16,
          blobBehind: 10,
          fetchConcurrency: 3,
          decodeConcurrency: 2,
          maxDpr: 1.5
        }
      : {
          isMobile: false,
          maxBitmaps: 28,
          predecodeAhead: 14,
          predecodeBehind: 8,
          blobAhead: 32,
          blobBehind: 16,
          fetchConcurrency: 5,
          decodeConcurrency: 3,
          maxDpr: 2
        };
  }

  let profile = getMemoryProfile();
  let vw = 0;
  let vh = 0;
  let dpr = 1;
  let targetPos = 0;
  let currentPos = 0;
  let lastRenderedKey = '';
  let lastDomProgress = -1;
  let lastTime = performance.now();
  let scrollDirection = 1;

  // 8 overlapping scroll chapters (including 4 individual Selected Works beats) across [0.00 -> 1.00]
  const CHAPTERS = [
    { start: 0.0, end: 0.14, mode: 'intro', label: '01 / Intro' },
    { start: 0.1, end: 0.24, mode: 'mid', label: '02 / About' },
    { start: 0.2, end: 0.35, mode: 'mid', label: '03 / Software' },
    { start: 0.31, end: 0.45, mode: 'mid', label: '04 / Skills' },
    { start: 0.42, end: 0.52, mode: 'mid', label: '05 / Cinematic Edits' },
    { start: 0.49, end: 0.59, mode: 'mid', label: '05 / VFX Experiments' },
    { start: 0.56, end: 0.66, mode: 'mid', label: '05 / Gaming Edits' },
    { start: 0.63, end: 0.73, mode: 'mid', label: '05 / Motion Graphics' },
    { start: 0.7, end: 0.81, mode: 'mid', label: '06 / Social' },
    { start: 0.78, end: 0.9, mode: 'mid', label: '07 / Request' },
    { start: 0.86, end: 1.0, mode: 'finale', label: '08 / Final Frame' }
  ];

  const chapterEls = Array.from(document.querySelectorAll('.chapter'));
  const hudDots = Array.from(document.querySelectorAll('.hud-dot'));
  const hudLabel = document.getElementById('hud-label');
  const hudFrame = document.getElementById('hud-frame');
  const layerBg = document.getElementById('layer-bg');
  const layerTypography = document.getElementById('layer-typography');
  const iconSlots = Array.from(document.querySelectorAll('.icon-slot'));

  let pointerX = 0;
  let pointerY = 0;
  let smoothX = 0;
  let smoothY = 0;

  function getScrollProgress() {
    const scroller = document.scrollingElement || document.documentElement;
    const maxScroll = Math.max(1, scroller.scrollHeight - window.innerHeight);
    const scrollTop = window.scrollY || scroller.scrollTop || 0;
    return Math.min(1, Math.max(0, scrollTop / maxScroll));
  }

  function resize() {
    const prevProgress = FRAME_COUNT > 1 ? (targetPos / (FRAME_COUNT - 1)) : 0;
    const prevVw = vw;

    profile = getMemoryProfile();
    dpr = Math.min(window.devicePixelRatio || 1, profile.maxDpr);
    vw = Math.max(1, window.innerWidth);
    vh = Math.max(1, window.innerHeight);
    canvas.width = Math.round(vw * dpr);
    canvas.height = Math.round(vh * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    // Preserve exact animation progress across orientation / width changes
    if (prevVw > 0 && Math.abs(vw - prevVw) > 40) {
      const scroller = document.scrollingElement || document.documentElement;
      const newMaxScroll = Math.max(1, scroller.scrollHeight - window.innerHeight);
      window.scrollTo({ top: Math.round(prevProgress * newMaxScroll), behavior: 'auto' });
      targetPos = prevProgress * (FRAME_COUNT - 1);
      currentPos = targetPos;
    } else {
      targetPos = getScrollProgress() * (FRAME_COUNT - 1);
    }

    pruneObsoleteFrames(currentPos);
    lastRenderedKey = '';
    lastDomProgress = -1;
  }

  window.addEventListener('resize', resize, { passive: true });
  window.addEventListener('orientationchange', resize, { passive: true });
  resize();

  window.addEventListener('scroll', () => {
    const nextTarget = getScrollProgress() * (FRAME_COUNT - 1);
    if (Math.abs(nextTarget - targetPos) > 0.001) {
      scrollDirection = nextTarget >= targetPos ? 1 : -1;
    }
    targetPos = nextTarget;
  }, { passive: true });

  function closeBitmapSafely(bmp) {
    if (bmp && typeof bmp.close === 'function') {
      try {
        bmp.close();
      } catch (_) {
        // Ignore already-closed bitmap
      }
    }
  }

  function touchBitmap(idx, bmp) {
    if (bitmaps.has(idx)) bitmaps.delete(idx);
    bitmaps.set(idx, bmp);
    evictExcessBitmaps();
  }

  function evictExcessBitmaps() {
    const keep0 = Math.max(0, Math.min(FRAME_COUNT - 1, Math.floor(currentPos)));
    const keep1 = Math.max(0, Math.min(FRAME_COUNT - 1, Math.ceil(currentPos)));

    while (bitmaps.size > profile.maxBitmaps) {
      let victimKey = null;
      for (const k of bitmaps.keys()) {
        if (k !== keep0 && k !== keep1) {
          victimKey = k;
          break;
        }
      }
      if (victimKey === null) break;
      const oldBmp = bitmaps.get(victimKey);
      bitmaps.delete(victimKey);
      closeBitmapSafely(oldBmp);
    }
  }

  function pruneObsoleteFrames(pos) {
    const center = Math.round(pos);
    const minKeepBlob = Math.max(0, center - (scrollDirection > 0 ? profile.blobBehind : profile.blobAhead));
    const maxKeepBlob = Math.min(FRAME_COUNT - 1, center + (scrollDirection > 0 ? profile.blobAhead : profile.blobBehind));

    for (let i = 0; i < FRAME_COUNT; i++) {
      if (i === 0 || i === FRAME_COUNT - 1) continue;
      if (i < minKeepBlob || i > maxKeepBlob) {
        if (blobs[i]) blobs[i] = null;
      }
    }

    const keep0 = Math.max(0, Math.min(FRAME_COUNT - 1, Math.floor(pos)));
    const keep1 = Math.max(0, Math.min(FRAME_COUNT - 1, Math.ceil(pos)));
    const minKeepBmp = Math.max(0, center - (scrollDirection > 0 ? profile.predecodeBehind : profile.predecodeAhead) - 2);
    const maxKeepBmp = Math.min(FRAME_COUNT - 1, center + (scrollDirection > 0 ? profile.predecodeAhead : profile.predecodeBehind) + 2);

    for (const [idx, bmp] of bitmaps.entries()) {
      if (idx === keep0 || idx === keep1) continue;
      if (idx < minKeepBmp || idx > maxKeepBmp) {
        bitmaps.delete(idx);
        closeBitmapSafely(bmp);
      }
    }
  }

  function isWithinDecodeWindow(idx, pos) {
    const center = Math.round(pos);
    const dist = idx - center;
    const minOffset = scrollDirection > 0 ? -profile.predecodeBehind : -profile.predecodeAhead;
    const maxOffset = scrollDirection > 0 ? profile.predecodeAhead : profile.predecodeBehind;
    return dist >= minOffset && dist <= maxOffset;
  }

  function getPrioritizedIndices(anchor, ahead, behind) {
    const list = [anchor];
    const maxStep = Math.max(ahead, behind);
    for (let step = 1; step <= maxStep; step++) {
      if (step <= ahead) {
        const fwd = anchor + step * scrollDirection;
        if (fwd >= 0 && fwd < FRAME_COUNT) list.push(fwd);
      }
      if (step <= behind) {
        const bwd = anchor - step * scrollDirection;
        if (bwd >= 0 && bwd < FRAME_COUNT) list.push(bwd);
      }
    }
    return list;
  }

  async function decodeFrame(idx) {
    if (idx < 0 || idx >= FRAME_COUNT) return;
    if (bitmaps.has(idx) || decoding.has(idx)) return;
    if (decoding.size >= profile.decodeConcurrency) return;
    const blob = blobs[idx];
    if (!blob) return;

    decoding.add(idx);
    try {
      const bmp = await createImageBitmap(blob);
      if (isWithinDecodeWindow(idx, currentPos) || idx === Math.floor(currentPos) || idx === Math.ceil(currentPos)) {
        touchBitmap(idx, bmp);
        lastRenderedKey = '';
      } else {
        closeBitmapSafely(bmp);
      }
    } catch (_) {
      // Ignore transient decode failure without crashing or resetting state
    } finally {
      decoding.delete(idx);
      pumpDecodeQueue();
    }
  }

  function fetchFrame(idx) {
    if (idx < 0 || idx >= FRAME_COUNT) return;
    if (blobs[idx] || fetching.has(idx)) return;
    if (fetching.size >= profile.fetchConcurrency) return;
    if (retryCounts[idx] > MAX_RETRIES) return;
    if (performance.now() < retryAfter[idx]) return;

    fetching.add(idx);

    fetch(frameUrls[idx], { cache: 'force-cache' })
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (blob) {
          const anchor = Math.round(targetPos);
          const minKeep = Math.max(0, anchor - (scrollDirection > 0 ? profile.blobBehind : profile.blobAhead));
          const maxKeep = Math.min(FRAME_COUNT - 1, anchor + (scrollDirection > 0 ? profile.blobAhead : profile.blobBehind));
          if (idx === 0 || idx === FRAME_COUNT - 1 || (idx >= minKeep && idx <= maxKeep)) {
            blobs[idx] = blob;
            retryCounts[idx] = 0;
            retryAfter[idx] = 0;
            if (isWithinDecodeWindow(idx, currentPos) || idx === 0) {
              pumpDecodeQueue();
            }
          }
        } else {
          retryCounts[idx]++;
          retryAfter[idx] = performance.now() + 1500 * retryCounts[idx];
        }
      })
      .catch(() => {
        retryCounts[idx]++;
        retryAfter[idx] = performance.now() + 1500 * retryCounts[idx];
      })
      .finally(() => {
        fetching.delete(idx);
        pumpFetchQueue();
      });
  }

  function pumpFetchQueue() {
    if (fetching.size >= profile.fetchConcurrency) return;

    const anchor = Math.round(targetPos);
    const prioritized = getPrioritizedIndices(anchor, profile.blobAhead, profile.blobBehind);
    for (const idx of prioritized) {
      if (fetching.size >= profile.fetchConcurrency) return;
      if (!blobs[idx] && !fetching.has(idx)) {
        fetchFrame(idx);
      }
    }
  }

  function pumpDecodeQueue() {
    if (decoding.size >= profile.decodeConcurrency) return;

    const anchor = Math.round(currentPos);
    const prioritized = getPrioritizedIndices(anchor, profile.predecodeAhead, profile.predecodeBehind);
    for (const idx of prioritized) {
      if (decoding.size >= profile.decodeConcurrency) return;
      if (blobs[idx] && !bitmaps.has(idx) && !decoding.has(idx)) {
        decodeFrame(idx);
      }
    }
  }

  function findNearestBitmap(targetIdx) {
    if (bitmaps.has(targetIdx)) return bitmaps.get(targetIdx);
    for (let d = 1; d < FRAME_COUNT; d++) {
      if (targetIdx - d >= 0 && bitmaps.has(targetIdx - d)) return bitmaps.get(targetIdx - d);
      if (targetIdx + d < FRAME_COUNT && bitmaps.has(targetIdx + d)) return bitmaps.get(targetIdx + d);
    }
    return null;
  }

  function drawCover(img, alpha) {
    if (!img || alpha <= 0.001) return;
    const iw = img.width;
    const ih = img.height;
    const isMobile = vw <= 768;
    const scale = isMobile
      ? Math.max(vw / iw, (vh * 0.64) / ih)
      : Math.max(vw / iw, vh / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    const dx = (vw - dw) * 0.5;
    const dy = isMobile ? (vh * 0.36 - dh * 0.5) : (vh - dh) * 0.5;

    ctx.globalAlpha = alpha;
    ctx.drawImage(img, dx, dy, dw, dh);
  }

  function renderCanvas(pos) {
    const key = pos.toFixed(3);
    if (key === lastRenderedKey) return;
    lastRenderedKey = key;

    const i0 = Math.max(0, Math.min(FRAME_COUNT - 1, Math.floor(pos)));
    const i1 = Math.max(0, Math.min(FRAME_COUNT - 1, Math.ceil(pos)));
    const frac = pos - Math.floor(pos);

    const exact0 = bitmaps.get(i0);
    const bmp0 = exact0 || findNearestBitmap(i0);
    const bmp1 = bitmaps.get(i1);

    ctx.fillStyle = '#060507';
    ctx.globalAlpha = 1;
    ctx.fillRect(0, 0, vw, vh);

    if (bmp0) {
      if (exact0) touchBitmap(i0, exact0);
      drawCover(bmp0, 1);
    }
    if (bmp1 && i1 !== i0 && frac > 0.005) {
      touchBitmap(i1, bmp1);
      drawCover(bmp1, frac);
    }
    ctx.globalAlpha = 1;
  }

  function smoothstep(edge0, edge1, x) {
    if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  }

  function renderTimeline(p, frameIdx) {
    let activeChapter = 0;
    let bestOpacity = -1;
    const mobileOffsetVh = vw <= 768 ? 10 : 4;

    CHAPTERS.forEach((cfg, idx) => {
      const el = chapterEls[idx];
      if (!el) return;

      const t = Math.max(0, Math.min(1, (p - cfg.start) / (cfg.end - cfg.start)));
      let alpha = 0;
      let yVh = 0;
      let scale = 1;

      if (cfg.mode === 'intro') {
        if (p <= cfg.end) {
          alpha = 1 - smoothstep(0.45, 1.0, t);
          yVh = mobileOffsetVh + 8 - 38 * t;
          scale = 1 + 0.05 * t;
        }
      } else if (cfg.mode === 'finale') {
        if (p >= cfg.start) {
          alpha = smoothstep(0.0, 0.65, t);
          yVh = mobileOffsetVh + 28 - 22 * t;
          scale = 0.95 + 0.05 * t;
        }
      } else {
        if (p >= cfg.start && p <= cfg.end) {
          const fadeIn = smoothstep(0.0, 0.28, t);
          const fadeOut = 1 - smoothstep(0.68, 1.0, t);
          alpha = fadeIn * fadeOut;
          yVh = mobileOffsetVh + 30 - 60 * t;
          scale = 0.95 + 0.08 * t;
        }
      }

      if (alpha > bestOpacity) {
        bestOpacity = alpha;
        activeChapter = idx;
      }

      const visible = alpha > 0.015;
      el.style.opacity = alpha.toFixed(3);
      el.style.visibility = visible ? 'visible' : 'hidden';
      el.classList.toggle('is-interactive', alpha > 0.4);
      el.style.transform = `translate3d(-50%, calc(-50% + ${yVh.toFixed(2)}vh), 0) scale(${scale.toFixed(4)})`;
    });

    for (let i = 0; i < hudDots.length; i++) {
      hudDots[i].classList.toggle('is-active', i === activeChapter);
    }
    if (hudLabel && CHAPTERS[activeChapter]) {
      hudLabel.textContent = CHAPTERS[activeChapter].label;
    }
    if (hudFrame) {
      const displayFrame = Math.min(FRAME_COUNT, Math.max(1, Math.round(frameIdx) + 1));
      hudFrame.textContent = `${String(displayFrame).padStart(3, '0')} / ${FRAME_COUNT}`;
    }

    if (layerBg) {
      layerBg.style.transform = `scale(${(1 + p * 0.04).toFixed(4)})`;
    }
    if (layerTypography) {
      layerTypography.style.transform = `translate3d(0, ${(p * -32).toFixed(1)}px, 0)`;
    }
  }

  function updateIcons(p) {
    smoothX += (pointerX - smoothX) * 0.08;
    smoothY += (pointerY - smoothY) * 0.08;

    for (const slot of iconSlots) {
      const depth = parseFloat(slot.dataset.depth || '0.03');
      const ox = parseFloat(slot.dataset.orbitX || '0');
      const oy = parseFloat(slot.dataset.orbitY || '0');
      const tx = Math.sin(p * Math.PI) * ox + smoothX * depth * 240;
      const ty = p * oy + smoothY * depth * 180;
      slot.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0)`;
    }
  }

  // Subtle Ambient Dust Particles
  const pCanvas = document.getElementById('fx-particles');
  const pCtx = pCanvas ? pCanvas.getContext('2d') : null;
  const particles = [];
  const PARTICLE_COUNT = 22;
  let pw = 0;
  let ph = 0;

  function initParticles() {
    particles.length = 0;
    for (let i = 0; i < PARTICLE_COUNT; i++) {
      const isEmber = i % 3 === 0;
      particles.push({
        x: Math.random() * pw,
        y: Math.random() * ph,
        r: isEmber ? 1 + Math.random() * 1.4 : 0.7 + Math.random() * 1,
        vy: -(0.12 + Math.random() * 0.26),
        vx: (Math.random() - 0.5) * 0.14,
        phase: Math.random() * Math.PI * 2,
        alpha: isEmber ? 0.18 + Math.random() * 0.24 : 0.08 + Math.random() * 0.16,
        ember: isEmber
      });
    }
  }

  function resizeParticles() {
    if (!pCanvas || !pCtx) return;
    const pdpr = Math.min(window.devicePixelRatio || 1, profile.maxDpr);
    pw = Math.max(1, window.innerWidth);
    ph = Math.max(1, window.innerHeight);
    pCanvas.width = Math.round(pw * pdpr);
    pCanvas.height = Math.round(ph * pdpr);
    pCtx.setTransform(pdpr, 0, 0, pdpr, 0, 0);
    if (particles.length === 0) initParticles();
  }

  window.addEventListener('resize', resizeParticles, { passive: true });
  window.addEventListener('orientationchange', resizeParticles, { passive: true });
  resizeParticles();

  window.addEventListener('pointermove', (e) => {
    if (vw <= 0 || vh <= 0) return;
    pointerX = (e.clientX / vw - 0.5) * 2;
    pointerY = (e.clientY / vh - 0.5) * 2;
  }, { passive: true });

  // Release excess off-window bitmaps if tab is backgrounded
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      pruneObsoleteFrames(currentPos);
    } else {
      lastRenderedKey = '';
      pumpFetchQueue();
      pumpDecodeQueue();
    }
  });

  // Timeline HUD chapter jump dots (aligned to peak of each chapter)
  for (const dot of hudDots) {
    dot.addEventListener('click', () => {
      const ratio = parseFloat(dot.dataset.target || '0');
      const scroller = document.scrollingElement || document.documentElement;
      const maxScroll = Math.max(1, scroller.scrollHeight - window.innerHeight);
      window.scrollTo({ top: Math.round(ratio * maxScroll), behavior: 'smooth' });
    });
  }

  // Tutorial Request Form (FormSubmit delivery to guptaarav2013@gmail.com)
  const form = document.getElementById('tutorial-form');
  const reqTutorial = document.getElementById('req-tutorial');
  const reqName = document.getElementById('req-name');
  const reqLink = document.getElementById('req-link');
  const reqNotes = document.getElementById('req-notes');
  const reqSubmit = document.getElementById('req-submit');
  const reqStatus = document.getElementById('req-status');

  let isSubmitting = false;
  let lastSubmittedSignature = '';

  function setFormStatus(message, type) {
    if (!reqStatus) return;
    reqStatus.textContent = message;
    reqStatus.className = `form-status${type ? ' is-' + type : ''}`;
  }

  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (isSubmitting) return;

      const tutorialName = (reqTutorial.value || '').trim();
      const requesterName = (reqName.value || '').trim();
      const referenceLink = (reqLink.value || '').trim();
      const description = (reqNotes.value || '').trim();

      if (!tutorialName || !requesterName || !referenceLink) {
        setFormStatus('Please fill in Tutorial / Effect Name, Your Name, and Reference Video Link.', 'error');
        return;
      }

      try {
        const parsed = new URL(referenceLink);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('Invalid protocol');
        }
      } catch (_) {
        setFormStatus('Please enter a valid http:// or https:// reference video link.', 'error');
        return;
      }

      const signature = `${tutorialName}|${requesterName}|${referenceLink}|${description}`;
      if (signature === lastSubmittedSignature) {
        setFormStatus('This exact tutorial request was already submitted.', 'info');
        return;
      }

      isSubmitting = true;
      reqSubmit.disabled = true;
      reqSubmit.textContent = 'Sending Request...';
      setFormStatus('Submitting your request...', 'info');

      try {
        const response = await fetch('https://formsubmit.co/ajax/guptaarav2013@gmail.com', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          },
          body: JSON.stringify({
            _subject: `BREZA EDITZ Tutorial Request: ${tutorialName}`,
            tutorial_name: tutorialName,
            requester_name: requesterName,
            reference_video_link: referenceLink,
            effect_description: description || '(No extra description provided)'
          })
        });

        const result = await response.json().catch(() => null);
        const confirmed = response.ok && result && (result.success === true || result.success === 'true');

        if (!confirmed) {
          const msg = (result && result.message)
            ? result.message
            : 'Email service could not confirm delivery. Please use the direct email link below.';
          setFormStatus(msg, 'error');
          return;
        }

        lastSubmittedSignature = signature;
        form.reset();
        setFormStatus('Confirmed: your tutorial request was delivered to guptaarav2013@gmail.com.', 'success');
      } catch (_) {
        setFormStatus('Network error while contacting email service. Please try again or use the direct email link below.', 'error');
      } finally {
        isSubmitting = false;
        reqSubmit.disabled = false;
        reqSubmit.textContent = 'Submit Request';
      }
    });
  }

  let lastPrunedCenter = -999;

  function renderParticles(dtNorm) {
    if (!pCtx) return;
    pCtx.clearRect(0, 0, pw, ph);
    for (const pt of particles) {
      pt.phase += 0.014 * dtNorm;
      pt.x += (pt.vx + Math.sin(pt.phase) * 0.1) * dtNorm;
      pt.y += pt.vy * dtNorm;

      if (pt.y < -10) {
        pt.y = ph + 10;
        pt.x = Math.random() * pw;
      }
      if (pt.x < -10) pt.x = pw + 10;
      if (pt.x > pw + 10) pt.x = -10;

      const pulse = 0.7 + 0.3 * Math.sin(pt.phase * 1.4);
      pCtx.beginPath();
      pCtx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
      pCtx.fillStyle = pt.ember
        ? `rgba(255, 148, 82, ${(pt.alpha * pulse).toFixed(3)})`
        : `rgba(248, 226, 210, ${(pt.alpha * pulse).toFixed(3)})`;
      pCtx.fill();
    }
  }

  // Snappy scroll-synchronized render loop
  function tick(now) {
    const dt = Math.min((now - lastTime) / 1000, 0.05);
    lastTime = now;

    const diff = targetPos - currentPos;
    if (Math.abs(diff) < 0.01) {
      currentPos = targetPos;
    } else {
      const factor = Math.min(1, 1 - Math.exp(-28 * dt));
      currentPos += diff * factor;
    }

    const center = Math.round(currentPos);
    if (Math.abs(center - lastPrunedCenter) >= 4) {
      lastPrunedCenter = center;
      pruneObsoleteFrames(currentPos);
    }

    pumpFetchQueue();
    pumpDecodeQueue();
    renderCanvas(currentPos);

    const progress = currentPos / (FRAME_COUNT - 1);
    if (Math.abs(progress - lastDomProgress) > 0.0001 || (currentPos === targetPos && lastDomProgress !== progress)) {
      lastDomProgress = progress;
      renderTimeline(progress, currentPos);
    }

    updateIcons(progress);
    renderParticles(Math.min(dt / 0.01667, 2.5));

    requestAnimationFrame(tick);
  }

  targetPos = getScrollProgress() * (FRAME_COUNT - 1);
  currentPos = targetPos;
  renderTimeline(currentPos / (FRAME_COUNT - 1), currentPos);
  pumpFetchQueue();
  requestAnimationFrame(tick);
})();
