// Change-gated upload policy for the Seed-Realtime frame loop. Sending only
// changed frames (plus a periodic heartbeat) keeps the 2 FPS budget useful
// when the screen is static and avoids flooding the model with identical JPEGs.

export function shouldUploadRealtimeFrame({
  previous = null,
  current = null,
  compare = null,
  frameNo = 0,
  lastSentAt = 0,
  now = Date.now(),
  heartbeatMs = 1500,
  warmupFrames = 2,
} = {}) {
  if (frameNo < warmupFrames) return { upload: true, reason: 'warmup', info: null }
  if (!previous || !current || typeof compare !== 'function') {
    return { upload: true, reason: 'no_evidence', info: null }
  }
  let info = null
  try {
    info = compare(previous, current, null, { allowListUpdate: true })
  } catch {
    return { upload: true, reason: 'compare_error', info: null }
  }
  // `changed` on a full desktop frame is frequently true from the floating
  // panel/status text, a cursor or JPEG noise. Only a *relevant* change
  // (target area / broad body / list) triggers an immediate upload; smaller
  // edits still arrive on the next heartbeat.
  if (info?.relevant) return { upload: true, reason: 'changed', info }
  if (now - lastSentAt >= heartbeatMs) return { upload: true, reason: 'heartbeat', info }
  return { upload: false, reason: 'unchanged', info }
}
