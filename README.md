# PortalTab — 2-Window Edition

A cross-window physics sandbox built with **pure vanilla HTML, CSS and JavaScript**. A ball bounces around one browser window; place a second window next to it and the ball flies straight through the shared edge, keeping its height, speed and angle.

No frameworks, no physics engines, no build step.

## Screenshots / recording

> Add yours here before submitting, e.g.
>
> `![Two windows side by side](docs/two-windows.png)`
> `![Portal glow](docs/portal-glow.png)`

## Run it

Serve the folder over `http://` (BroadcastChannel needs both windows on the same origin):

```bash
cd portaltab
python3 -m http.server 8000     # or: npx serve .
```

1. Open `http://localhost:8000` in a browser window.
2. Open the **same URL** in a second window of the **same browser** (not incognito vs. normal).
3. Tile them side by side (Windows: `Win + ←/→`, macOS: drag to edges or use split view/Rectangle, Linux: snap to halves). Windows of different heights or vertical offsets also work.
4. The HUD shows **Connected · 1 peer** and the shared edge glows amber.
5. Grab the ball and flick it toward the glowing edge.
6. Close one window — within ~1.5 s the glow disappears and the edge is a solid wall again.

If the windows get separated or a window closes with the ball in it, press **Reset / Spawn Ball** (or `Space`).

Keep both windows at the same browser zoom level (100% recommended) so shared screen coordinates line up.

## Deploy (GitHub Pages)

Upload `index.html`, `style.css`, `script.js` and `README.md` to a repo, then **Settings → Pages → Deploy from branch → `main` / root**. Open the published URL in two windows.

## Features

- Ball on `<canvas>` with delta-time motion (`requestAnimationFrame`), wall bounces, light air drag
- Click-and-flick launching (velocity measured from the last ~90 ms of pointer movement)
- Peer discovery with `hello`/`bounds` messages and a HUD with window ID, connection status, edge state and ball location
- Window-to-desktop coordinate mapping (accounts for browser chrome height and side frame)
- Horizontal portal handoff that preserves vertical position, velocity and angle
- Only the shared vertical span of the edge is open, and only that span glows
- "Ghost" half-ball in the neighbour while the ball straddles the edge, so the crossing looks continuous
- Heartbeat every 400 ms; a peer silent for 1.5 s is dropped and its edge reverts to a wall
- Handoff acknowledgement: if the neighbour vanishes mid-transfer the ball bounces back instead of being lost
- Works with 3+ windows (each side picks the neighbour with the largest vertical overlap)
- Clean teardown on `beforeunload` / `pagehide` (animation frame, timers and channel are released, `bye` message sent)

## README Questions

### Question 01 — What exactly is sent when the ball crosses over? How is `y` aligned if Window B is lower than Window A?

`tryHandoff(side)` in `script.js` sends this one message over the `portaltab-sync` channel:

```js
{
  type: 'handoff',
  handoffId,                 // crypto.randomUUID(): dedupe key
  from,                      // sender window id (added by send())
  to,                        // receiving window id (portal.peerId)
  side,                      // 'right' or 'left': which sender edge was crossed
  ballId, epoch,             // identity of the single ball
  screenY,                   // currentBounds.y + ball.y  (shared desktop Y of the centre)
  vx, vy, speed, angle,      // velocity (angle = Math.atan2(vy, vx))
  radius,
  sentAt
}
```

The sender never sends a window-local `y`. It converts to **shared desktop space** first: `screenY = currentBounds.y + ball.y`, where `currentBounds.y = window.screenY + (outerHeight - innerHeight)` from `getWindowBounds()`.

The adjustment happens in `receiveHandoff(m)`:

```js
const me = getWindowBounds(myId);
const localY = clamp(m.screenY - me.y, r, viewH - r);
```

If Window B sits 120 px lower than A, `me.y` is 120 larger, so `localY` comes out 120 px smaller than the ball's y in A. The ball lands at exactly the same physical spot on the desktop. The ball's `x` is set to `0` (entered through the sender's `right` edge) or `viewW` (entered through the sender's `left` edge), and `vx`/`vy` are rebuilt from `speed` and `angle`.

Because the windows may only partly overlap vertically, `computePortals()` opens the edge only across the shared span (`top`/`bottom` in local coordinates). Outside that span the edge stays a solid wall and the ball bounces.

### Question 02 — What happens on the exact frame the ball hits the portal edge, and how are duplicate handoffs prevented?

In `stepBall(dt)` the ball is integrated (`x += vx * dt`), then for the right edge:

```js
if (rightOpen) {
  if (b.vx > 0 && b.x >= viewW && tryHandoff('right')) return;
}
```

So the handoff fires on the first frame where the ball's **centre** reaches the edge, only if the portal is open at the ball's current `y` and the ball is moving toward it. Before that frame the ball overlaps the edge and `syncGhosts()` streams its screen position so the neighbour draws the other half.

Inside `tryHandoff()`, the order of operations is what prevents duplicates:

1. It bails out if `!ball`, there is no portal, a handoff is already `pending`, or the last handoff was under 150 ms ago (`HANDOFF_COOLDOWN_MS`).
2. It builds the message and stores the ball in `pending`.
3. It sets `ball = null` **before** calling `send(msg)`. With no ball, no later frame can emit another handoff. The `return` in `stepBall` also stops the rest of that frame's physics.

On the receiving side:

- `receiveHandoff()` keeps a `seenHandoffs` set of `handoffId`s and ignores repeats (it just re-acks). It also ignores a ball whose `ballId` it already owns.
- The ball arrives at `x = 0` moving right, and the left-edge check requires `vx < 0`, so it cannot bounce straight back through the portal.
- The receiver replies with `ack`; the sender clears `pending` in `receiveAck()`. If no ack arrives within 800 ms, or the peer is gone, `restorePending()` bounces the ball back so it is never lost or duplicated.
- `spawnBall()` broadcasts `reset` and `receiveReset()` makes other windows drop their ball (newest `epoch` wins), so Reset can never leave two balls alive.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Canvas, HUD, portal edge elements |
| `style.css` | Warm cream / espresso / terracotta palette, amber portal glow |
| `script.js` | Physics, BroadcastChannel sync, portals, heartbeat, teardown |

## Notes

- Heartbeats use `setInterval`, so a browser that heavily throttles fully hidden windows may delay disconnect detection. Side-by-side visible windows behave normally.
- Gaps and shadows around window frames are tolerated up to 48 px (`EDGE_TOLERANCE`) when deciding whether two windows are adjacent.

## Screenshot

![FullScreen](screenshots/FullScreen.png)

## Screen Recording

https://github.com/user-attachments/assets/4e421b0b-f2ee-4ce5-adda-4f094994ae17

## Live Demo
Live site: https://antara36.github.io/Portal-Tab-2-Window-Edition-/

## Source Code
Source Code: https://github.com/antara36/Portal-Tab-2-Window-Edition-.git

## Deploying Your Own Copy
1. Fork or clone this repository.
2. Go to **Settings → Pages** in your GitHub repository.
3. Under **Branch**, select `main` and `/ (root)`, then click **Save**.
