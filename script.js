'use strict';

/* =====================================================================
   PortalTab — 2-window cross-window physics handoff (vanilla JS)
   ---------------------------------------------------------------------
   Every window owns at most ONE ball at a time. Windows broadcast their
   bounding boxes over a BroadcastChannel; adjacent windows (left/right)
   open a "portal" on their shared edge. When the ball's centre crosses
   an open portal, ownership is transferred with a single handoff message.
   ===================================================================== */

(() => {
  // ---------- config ----------
  const CHANNEL_NAME = 'portaltab-sync';
  const HEARTBEAT_MS = 400;        // how often we announce our bounds
  const PEER_TIMEOUT_MS = 1500;    // silence longer than this => peer is gone
  const SWEEP_MS = 250;            // how often we look for dead peers
  const EDGE_TOLERANCE = 48;       // px gap/overlap allowed between window frames
  const MIN_OVERLAP = 40;          // min shared vertical span for a portal
  const BALL_RADIUS = 26;
  const RESTITUTION = 0.94;        // energy kept on a wall bounce
  const DRAG = 0.07;               // air drag per second (exponential)
  const MAX_SPEED = 3200;          // px/s cap
  const MAX_DT = 0.05;             // clamp delta time (tab was paused, etc.)
  const GHOST_TTL_MS = 160;        // a ghost not refreshed in this time is dropped
  const ACK_TIMEOUT_MS = 800;      // handoff not acknowledged => take ball back
  const HANDOFF_COOLDOWN_MS = 150; // extra guard against double handoffs
  const DISCOVERY_MS = 800;        // wait for peers before auto-spawning
  const FLICK_WINDOW_MS = 90;      // pointer history used for flick velocity
  const TRAIL_MAX = 18;

  // ---------- helpers ----------
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const finite = (...nums) => nums.every((n) => typeof n === 'number' && Number.isFinite(n));

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    // Fallback for non-secure contexts (e.g. some file:// setups)
    const b = new Uint8Array(16);
    window.crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, '0'));
    return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10).join('')}`;
  }

  // ---------- identity & channel ----------
  const myId = uuid();
  const channel = new BroadcastChannel(CHANNEL_NAME);

  // ---------- DOM ----------
  const canvas = document.getElementById('stage');
  const ctx = canvas.getContext('2d');
  const edgeEls = {
    left: document.getElementById('edge-left'),
    right: document.getElementById('edge-right'),
  };
  const hud = {
    id: document.getElementById('hud-id'),
    dot: document.getElementById('hud-dot'),
    status: document.getElementById('hud-status'),
    portals: document.getElementById('hud-portals'),
    ball: document.getElementById('hud-ball'),
  };
  const spawnBtn = document.getElementById('btn-spawn');
  hud.id.textContent = myId.slice(0, 8);

  // ---------- state ----------
  let viewW = 0;
  let viewH = 0;
  let dpr = 1;

  let ball = null;                 // { id, epoch, x, y, vx, vy, r } in LOCAL viewport coords
  let pending = null;              // handoff awaiting ack: { msg, ball, sentAt, to }
  const peers = new Map();         // id -> { id, bounds, hasBall, lastSeen }
  const ghosts = new Map();        // senderId -> { sx, sy, r, at }  (screen coords)
  const seenHandoffs = new Set();  // handoffIds already processed (dedupe)
  let portals = { left: null, right: null };
  let ghostTargets = new Set();    // peers we are currently sending ghosts to

  let currentBounds = null;
  let lastBoundsKey = '';
  let lastHandoffAt = 0;
  let drag = null;                 // { pointerId, offX, offY, samples }
  let trail = [];
  let missingSince = 0;
  let lastHudAt = 0;

  let rafId = 0;
  let lastFrame = performance.now();
  let heartbeatTimer = 0;
  let sweepTimer = 0;
  let discoveryTimer = 0;
  let tornDown = false;

  // ---------- window geometry ----------
  // Local viewport -> shared desktop coordinates.
  // y adds the browser chrome height (tabs + toolbar); x adds half the side
  // frame (0 on most systems) so the viewport's true left edge is used.
  function getWindowBounds(id) {
    const chromeOffsetY = window.outerHeight - window.innerHeight;
    const borderX = Math.max(0, (window.outerWidth - window.innerWidth) / 2);
    return {
      id,
      x: window.screenX + borderX,
      y: window.screenY + chromeOffsetY,
      width: window.innerWidth,
      height: window.innerHeight,
      timestamp: Date.now(),
    };
  }

  function validBounds(b) {
    return !!b && finite(b.x, b.y, b.width, b.height) && b.width > 0 && b.height > 0;
  }

  // ---------- messaging ----------
  function send(msg) {
    if (tornDown) return;
    try {
      channel.postMessage({ ...msg, from: myId });
    } catch (err) {
      /* channel closed during teardown — safe to ignore */
    }
  }

  function broadcastBounds(type = 'bounds') {
    const bounds = getWindowBounds(myId);
    lastBoundsKey = boundsKey(bounds);
    send({ type, bounds, hasBall: !!ball || !!pending });
  }

  function boundsKey(b) {
    return `${b.x}|${b.y}|${b.width}|${b.height}`;
  }

  channel.onmessage = (e) => {
    const m = e.data;
    if (!m || typeof m.type !== 'string' || m.from === myId) return;

    switch (m.type) {
      case 'hello':
        upsertPeer(m);
        broadcastBounds('bounds'); // answer so the newcomer discovers us immediately
        break;
      case 'bounds':
        upsertPeer(m);
        break;
      case 'bye':
        removePeer(m.from);
        if (m.heir === myId && m.ball) adoptOrphanBall(m.ball);
        break;
      case 'handoff':
        if (m.to === myId) receiveHandoff(m);
        break;
      case 'ack':
        if (m.to === myId) receiveAck(m);
        break;
      case 'ghost':
        if (m.to !== myId) break;
        if (m.clear) {
          ghosts.delete(m.from);
        } else if (finite(m.sx, m.sy, m.r)) {
          ghosts.set(m.from, { sx: m.sx, sy: m.sy, r: m.r, at: performance.now() });
        }
        break;
      case 'reset':
        receiveReset(m);
        break;
      default:
        break;
    }
  };

  // ---------- peers & heartbeat ----------
  function upsertPeer(m) {
    if (!validBounds(m.bounds)) return;
    peers.set(m.from, {
      id: m.from,
      bounds: m.bounds,
      hasBall: !!m.hasBall,
      lastSeen: performance.now(),
    });
  }

  function removePeer(id) {
    peers.delete(id);
    ghosts.delete(id);
  }

  // Runs on a timer (not rAF) so it keeps working even if rendering pauses.
  function sweep() {
    const now = performance.now();
    for (const [id, p] of peers) {
      if (now - p.lastSeen > PEER_TIMEOUT_MS) removePeer(id); // heartbeat timeout
    }
    if (pending && (now - pending.sentAt > ACK_TIMEOUT_MS || !peers.has(pending.to))) {
      restorePending();
    }
  }

  // ---------- portals ----------
  // A portal exists on a side when a peer window sits flush against that edge
  // AND the two windows share a vertical span. Only that span is "open".
  function computePortals(me) {
    const result = { left: null, right: null };
    let bestRight = 0;
    let bestLeft = 0;

    for (const p of peers.values()) {
      const b = p.bounds;
      const top = Math.max(me.y, b.y);
      const bottom = Math.min(me.y + me.height, b.y + b.height);
      const overlap = bottom - top;
      if (overlap < MIN_OVERLAP) continue;

      const gapRight = b.x - (me.x + me.width); // peer is to my right
      const gapLeft = me.x - (b.x + b.width);   // peer is to my left

      if (Math.abs(gapRight) <= EDGE_TOLERANCE && overlap > bestRight) {
        bestRight = overlap;
        result.right = { peerId: p.id, top: top - me.y, bottom: bottom - me.y };
      } else if (Math.abs(gapLeft) <= EDGE_TOLERANCE && overlap > bestLeft) {
        bestLeft = overlap;
        result.left = { peerId: p.id, top: top - me.y, bottom: bottom - me.y };
      }
    }
    return result;
  }

  const inSpan = (y, portal) => !!portal && y >= portal.top && y <= portal.bottom;

  // ---------- ball lifecycle ----------
  function spawnBall() {
    const dir = Math.random() < 0.5 ? 0 : Math.PI;
    const angle = dir + (Math.random() * 1.1 - 0.55);
    const speed = 480;
    ball = {
      id: uuid(),
      epoch: Date.now(),
      x: viewW / 2,
      y: viewH / 2,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      r: BALL_RADIUS,
    };
    pending = null;
    drag = null;
    trail = [];
    ghosts.clear();
    canvas.classList.remove('grabbing');
    // Tell every other window to drop its ball so only one ball exists.
    send({ type: 'reset', ballId: ball.id, epoch: ball.epoch });
    broadcastBounds();
  }

  // Newest spawn wins (ties broken by id) so two simultaneous spawns converge on one ball.
  function receiveReset(m) {
    const mine = ball || (pending && pending.ball);
    if (mine && (mine.epoch > m.epoch || (mine.epoch === m.epoch && mine.id > m.ballId))) return;
    ball = null;
    pending = null;
    drag = null;
    trail = [];
    ghosts.clear();
    canvas.classList.remove('grabbing');
  }

  // A closing window hands its ball to a neighbour so it isn't lost.
  function adoptOrphanBall(b) {
    if (ball || !finite(b.vx, b.vy, b.r)) return;
    ball = { id: b.id, epoch: b.epoch, x: viewW / 2, y: viewH / 2, vx: b.vx, vy: b.vy, r: b.r };
    trail = [];
  }

  // ---------- handoff ----------
  function tryHandoff(side) {
    const portal = portals[side];
    const now = performance.now();
    if (!ball || !portal || pending || now - lastHandoffAt < HANDOFF_COOLDOWN_MS) return false;

    const speed = Math.hypot(ball.vx, ball.vy);
    const msg = {
      type: 'handoff',
      handoffId: uuid(),               // dedupe key for the receiver
      to: portal.peerId,
      side,                            // which of MY edges the ball left through
      ballId: ball.id,
      epoch: ball.epoch,
      screenY: currentBounds.y + ball.y, // shared-desktop Y of the ball centre
      vx: ball.vx,
      vy: ball.vy,
      speed,
      angle: Math.atan2(ball.vy, ball.vx),
      radius: ball.r,
      sentAt: Date.now(),
    };

    // Single-owner rule: the ball is removed from THIS window before the
    // message goes out, so no later frame can emit a second handoff.
    pending = { msg, ball, sentAt: now, to: portal.peerId };
    ball = null;
    trail = [];
    lastHandoffAt = now;
    send(msg);
    return true;
  }

  function receiveHandoff(m) {
    if (!finite(m.screenY, m.speed, m.angle, m.radius)) return;

    // Already processed this exact handoff (or already own this ball): just re-ack.
    if (seenHandoffs.has(m.handoffId) || (ball && ball.id === m.ballId)) {
      send({ type: 'ack', to: m.from, handoffId: m.handoffId });
      return;
    }
    seenHandoffs.add(m.handoffId);
    if (seenHandoffs.size > 64) seenHandoffs.delete(seenHandoffs.values().next().value);

    const me = getWindowBounds(myId);
    const r = m.radius;

    // *** vertical alignment: shared screen Y -> MY local Y ***
    // If this window sits lower/higher than the sender, me.y differs from the
    // sender's y, so the ball lands at the same physical spot on the desktop.
    const localY = clamp(m.screenY - me.y, r, viewH - r);

    // Ball entered through the sender's right edge => it appears at MY left edge (x = 0).
    const enterX = m.side === 'right' ? 0 : viewW;

    ball = {
      id: m.ballId,
      epoch: m.epoch,
      x: enterX,
      y: localY,
      vx: Math.cos(m.angle) * m.speed, // velocity & angle preserved
      vy: Math.sin(m.angle) * m.speed,
      r,
    };
    trail = [];
    ghosts.delete(m.from);
    lastHandoffAt = performance.now();
    send({ type: 'ack', to: m.from, handoffId: m.handoffId });
    broadcastBounds();
  }

  function receiveAck(m) {
    if (pending && pending.msg.handoffId === m.handoffId) pending = null;
  }

  // Peer vanished (or never answered) mid-handoff: bounce the ball back into play.
  function restorePending() {
    const p = pending;
    pending = null;
    if (!p || ball) return;
    const b = p.ball;
    b.x = p.msg.side === 'right' ? viewW - b.r : b.r;
    b.vx = -b.vx;
    ball = b;
    lastHandoffAt = performance.now();
  }

  // ---------- physics ----------
  function stepBall(dt) {
    const b = ball;
    const r = b.r;

    // frame-rate independent drag + integration
    const damp = Math.exp(-DRAG * dt);
    b.vx *= damp;
    b.vy *= damp;
    b.x += b.vx * dt;
    b.y += b.vy * dt;

    // top / bottom: always solid
    if (b.y - r < 0) {
      b.y = r;
      b.vy = Math.abs(b.vy) * RESTITUTION;
    } else if (b.y + r > viewH) {
      b.y = viewH - r;
      b.vy = -Math.abs(b.vy) * RESTITUTION;
    }

    const rightOpen = inSpan(b.y, portals.right);
    const leftOpen = inSpan(b.y, portals.left);

    // right edge
    if (rightOpen) {
      if (b.vx > 0 && b.x >= viewW && tryHandoff('right')) return;
    } else if (b.x + r > viewW) {
      b.x = viewW - r;
      b.vx = -Math.abs(b.vx) * RESTITUTION;
    }

    // left edge
    if (leftOpen) {
      if (b.vx < 0 && b.x <= 0 && tryHandoff('left')) return;
    } else if (b.x - r < 0) {
      b.x = r;
      b.vx = Math.abs(b.vx) * RESTITUTION;
    }

    const speed = Math.hypot(b.vx, b.vy);
    if (speed > MAX_SPEED) {
      b.vx = (b.vx / speed) * MAX_SPEED;
      b.vy = (b.vy / speed) * MAX_SPEED;
    }
  }

  // While the ball overlaps an open portal edge, tell the neighbour where it is
  // (in shared screen coords) so it can draw the other half of the ball.
  function syncGhosts() {
    const now = new Set();

    if (ball && !drag && currentBounds) {
      const sides = [
        ['right', ball.x + ball.r > viewW],
        ['left', ball.x - ball.r < 0],
      ];
      for (const [side, straddling] of sides) {
        const portal = portals[side];
        if (straddling && inSpan(ball.y, portal)) {
          now.add(portal.peerId);
          send({
            type: 'ghost',
            to: portal.peerId,
            sx: currentBounds.x + ball.x,
            sy: currentBounds.y + ball.y,
            r: ball.r,
          });
        }
      }
    }

    for (const id of ghostTargets) {
      if (!now.has(id)) send({ type: 'ghost', to: id, clear: true });
    }
    ghostTargets = now;
  }

  // ---------- input: click & flick ----------
  function pointerPos(e) {
    return { x: e.clientX, y: e.clientY };
  }

  function overBall(p) {
    return !!ball && Math.hypot(p.x - ball.x, p.y - ball.y) <= ball.r + 14;
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !ball) return;
    const p = pointerPos(e);
    if (!overBall(p)) return;
    canvas.setPointerCapture(e.pointerId);
    drag = {
      pointerId: e.pointerId,
      offX: ball.x - p.x,
      offY: ball.y - p.y,
      samples: [{ x: ball.x, y: ball.y, t: performance.now() }],
    };
    ball.vx = 0;
    ball.vy = 0;
    trail = [];
    canvas.classList.add('grabbing');
  });

  canvas.addEventListener('pointermove', (e) => {
    const p = pointerPos(e);
    if (drag && e.pointerId === drag.pointerId && ball) {
      ball.x = clamp(p.x + drag.offX, ball.r, viewW - ball.r);
      ball.y = clamp(p.y + drag.offY, ball.r, viewH - ball.r);
      const t = performance.now();
      drag.samples.push({ x: ball.x, y: ball.y, t });
      while (drag.samples.length > 2 && t - drag.samples[0].t > FLICK_WINDOW_MS * 2) {
        drag.samples.shift();
      }
    } else if (!drag) {
      canvas.classList.toggle('over-ball', overBall(p));
    }
  });

  function endDrag(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (ball) {
      const v = flickVelocity(drag.samples);
      ball.vx = v.vx;
      ball.vy = v.vy;
    }
    drag = null;
    canvas.classList.remove('grabbing');
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
  }
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  function flickVelocity(samples) {
    const now = performance.now();
    const recent = samples.filter((s) => now - s.t <= FLICK_WINDOW_MS);
    if (recent.length < 2) return { vx: 0, vy: 0 };
    const a = recent[0];
    const b = recent[recent.length - 1];
    const secs = (b.t - a.t) / 1000;
    if (secs < 0.008) return { vx: 0, vy: 0 };
    let vx = (b.x - a.x) / secs;
    let vy = (b.y - a.y) / secs;
    const speed = Math.hypot(vx, vy);
    if (speed > MAX_SPEED) {
      vx = (vx / speed) * MAX_SPEED;
      vy = (vy / speed) * MAX_SPEED;
    }
    return { vx, vy };
  }

  spawnBtn.addEventListener('click', () => {
    spawnBall();
    spawnBtn.blur();
  });

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && e.target === document.body) {
      e.preventDefault();
      spawnBall();
    }
  });

  // ---------- rendering ----------
  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    viewW = window.innerWidth;
    viewH = window.innerHeight;
    canvas.width = Math.round(viewW * dpr);
    canvas.height = Math.round(viewH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (ball) {
      ball.x = clamp(ball.x, ball.r, viewW - ball.r);
      ball.y = clamp(ball.y, ball.r, viewH - ball.r);
    }
    broadcastBounds();
  }

  function drawBall(x, y, r) {
    ctx.save();
    ctx.shadowColor = 'rgba(58, 42, 34, 0.28)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 8;
    const g = ctx.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.1, x, y, r);
    g.addColorStop(0, '#eaa07d');
    g.addColorStop(0.55, '#c4563a');
    g.addColorStop(1, '#9c3f2a');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(255, 240, 220, 0.35)';
    ctx.stroke();
    ctx.restore();
  }

  function draw() {
    ctx.clearRect(0, 0, viewW, viewH);

    if (ball) {
      if (!drag) {
        trail.push({ x: ball.x, y: ball.y });
        if (trail.length > TRAIL_MAX) trail.shift();
      }
      for (let i = 0; i < trail.length; i++) {
        const k = (i + 1) / trail.length;
        ctx.fillStyle = `rgba(196, 86, 58, ${(k * 0.2).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(trail[i].x, trail[i].y, ball.r * (0.3 + 0.7 * k), 0, Math.PI * 2);
        ctx.fill();
      }
      drawBall(ball.x, ball.y, ball.r);
    }

    // Ghost halves of a ball that is crossing in from a neighbour
    const now = performance.now();
    for (const [id, g] of ghosts) {
      if (now - g.at > GHOST_TTL_MS) {
        ghosts.delete(id);
        continue;
      }
      drawBall(g.sx - currentBounds.x, g.sy - currentBounds.y, g.r);
    }
  }

  let edgeCache = { left: '', right: '' };
  function updateEdges() {
    for (const side of ['left', 'right']) {
      const p = portals[side];
      const el = edgeEls[side];
      const key = p ? `${Math.round(p.top)}|${Math.round(p.bottom)}` : '';
      if (key === edgeCache[side]) continue;
      edgeCache[side] = key;
      if (p) {
        el.style.top = `${Math.max(0, p.top)}px`;
        el.style.height = `${Math.max(0, Math.min(viewH, p.bottom) - Math.max(0, p.top))}px`;
        el.classList.add('is-open');
      } else {
        el.classList.remove('is-open');
      }
    }
  }

  function updateHud(t) {
    if (t - lastHudAt < 200) return;
    lastHudAt = t;

    const n = peers.size;
    hud.dot.classList.toggle('on', n > 0);
    hud.status.textContent = n > 0 ? `Connected · ${n} peer${n > 1 ? 's' : ''}` : 'Searching for peer…';
    hud.portals.textContent = `${portals.left ? 'Open' : 'Solid'} · ${portals.right ? 'Open' : 'Solid'}`;

    let ballText;
    if (ball) {
      ballText = 'In this window';
      missingSince = 0;
    } else if (pending) {
      ballText = 'In transit…';
      missingSince = 0;
    } else if ([...peers.values()].some((p) => p.hasBall)) {
      ballText = 'In another window';
      missingSince = 0;
    } else {
      if (!missingSince) missingSince = t;
      ballText = t - missingSince > 1200 ? 'Missing — press Spawn' : 'In transit…';
    }
    hud.ball.textContent = ballText;
  }

  // ---------- main loop ----------
  function frame(t) {
    if (tornDown) return;
    rafId = requestAnimationFrame(frame);

    const dt = Math.min((t - lastFrame) / 1000, MAX_DT);
    lastFrame = t;

    currentBounds = getWindowBounds(myId);
    if (boundsKey(currentBounds) !== lastBoundsKey) broadcastBounds(); // window moved/resized

    portals = computePortals(currentBounds);

    if (ball && !drag) stepBall(dt);
    syncGhosts();

    updateEdges();
    draw();
    updateHud(t);
  }

  // ---------- teardown ----------
  function teardown() {
    if (tornDown) return;
    const orphan = ball || (pending && pending.ball);
    const heir = peers.keys().next().value;
    send({
      type: 'bye',
      heir: orphan && heir ? heir : undefined,
      ball: orphan && heir
        ? { id: orphan.id, epoch: orphan.epoch, vx: orphan.vx, vy: orphan.vy, r: orphan.r }
        : undefined,
    });
    tornDown = true;
    cancelAnimationFrame(rafId);
    clearInterval(heartbeatTimer);
    clearInterval(sweepTimer);
    clearTimeout(discoveryTimer);
    channel.onmessage = null;
    channel.close();
  }

  window.addEventListener('beforeunload', teardown);
  window.addEventListener('pagehide', teardown);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) window.location.reload(); // restored from bfcache: start fresh
  });
  window.addEventListener('resize', resize);

  // ---------- boot ----------
  resize();
  currentBounds = getWindowBounds(myId);
  send({ type: 'hello', bounds: currentBounds, hasBall: false });
  heartbeatTimer = setInterval(() => broadcastBounds(), HEARTBEAT_MS);
  sweepTimer = setInterval(sweep, SWEEP_MS);

  // After a short discovery window, the first window spawns the ball
  // (unless a peer already has one).
  discoveryTimer = setTimeout(() => {
    if (tornDown || ball || pending) return;
    if (![...peers.values()].some((p) => p.hasBall)) spawnBall();
  }, DISCOVERY_MS);

  rafId = requestAnimationFrame(frame);
})();
