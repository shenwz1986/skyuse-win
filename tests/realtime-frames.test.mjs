import test from 'node:test'
import assert from 'node:assert/strict'
import { shouldUploadRealtimeFrame } from '../src/realtime-frames.mjs'

const compare = (a, b) => ({ changed: Boolean(b?.changed), relevant: Boolean(b?.relevant), target: false, body: false })

test('first frames are uploaded as warm-up, then unchanged frames are skipped until heartbeat', () => {
  assert.deepEqual(shouldUploadRealtimeFrame({ frameNo: 0 }).reason, 'warmup')
  assert.equal(shouldUploadRealtimeFrame({ frameNo: 0 }).upload, true)
  assert.equal(shouldUploadRealtimeFrame({ frameNo: 1 }).upload, true)
  const unchanged = shouldUploadRealtimeFrame({
    previous: { n: 0 }, current: { changed: false, relevant: false }, compare, frameNo: 2, lastSentAt: 1000, now: 1500, heartbeatMs: 1500,
  })
  assert.equal(unchanged.upload, false)
  assert.equal(unchanged.reason, 'unchanged')
  assert.equal(unchanged.info.relevant, false)
})

test('only a relevant change uploads immediately; pixel-only noise waits for the heartbeat', () => {
  const pixel = shouldUploadRealtimeFrame({
    previous: { n: 0 }, current: { changed: true, relevant: false }, compare, frameNo: 2, lastSentAt: 1000, now: 1100, heartbeatMs: 1500,
  })
  assert.equal(pixel.upload, false)
  assert.equal(pixel.reason, 'unchanged')
  const relevant = shouldUploadRealtimeFrame({
    previous: { n: 0 }, current: { changed: false, relevant: true }, compare, frameNo: 2, lastSentAt: 1000, now: 1100, heartbeatMs: 1500,
  })
  assert.equal(relevant.upload, true)
  assert.equal(relevant.reason, 'changed')
})

test('heartbeat uploads a static screen after the interval', () => {
  const beat = shouldUploadRealtimeFrame({
    previous: { n: 0 }, current: { changed: false, relevant: false }, compare, frameNo: 4, lastSentAt: 0, now: 1500, heartbeatMs: 1500,
  })
  assert.equal(beat.upload, true)
  assert.equal(beat.reason, 'heartbeat')
})

test('missing evidence or a comparator fails open instead of hiding the screen', () => {
  assert.equal(shouldUploadRealtimeFrame({ frameNo: 2, previous: null, current: null, compare }).upload, true)
  assert.equal(shouldUploadRealtimeFrame({ frameNo: 2, previous: null, current: null, compare }).reason, 'no_evidence')
  assert.equal(shouldUploadRealtimeFrame({ frameNo: 2, previous: { n: 0 }, current: { n: 1 }, compare: null }).reason, 'no_evidence')
  const throwing = () => { throw Error('bad evidence') }
  const res = shouldUploadRealtimeFrame({ frameNo: 2, previous: { n: 0 }, current: { n: 1 }, compare: throwing, now: 1000, lastSentAt: 900 })
  assert.equal(res.upload, true)
  assert.equal(res.reason, 'compare_error')
})
