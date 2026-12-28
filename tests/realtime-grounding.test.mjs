import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_GROUNDING_MODEL,
  buildGroundingRequest,
  createGroundingStats,
  formatGroundingStats,
  groundTarget,
  parseGroundingPoint,
  recordGrounding,
} from '../src/realtime-grounding.mjs'

const IMAGE = 'data:image/jpeg;base64,AAAA'

test('buildGroundingRequest builds a strict OpenAI-compatible vision request', () => {
  const req = buildGroundingRequest({ image: IMAGE, target: 'Save', role: 'Button' })
  assert.equal(req.model, DEFAULT_GROUNDING_MODEL)
  assert.equal(req.temperature, 0)
  assert.equal(req.max_tokens, 80)
  assert.equal(req.messages.length, 1)
  assert.equal(req.messages[0].role, 'user')
  const [text, image] = req.messages[0].content
  assert.equal(text.type, 'text')
  assert.match(text.text, /"Save"/)
  assert.match(text.text, /UI role: Button/)
  assert.match(text.text, /0-1000/)
  assert.deepEqual(image, { type: 'image_url', image_url: { url: IMAGE } })
  assert.throws(() => buildGroundingRequest({ image: '', target: 'Save' }), /缺少截图/)
  assert.throws(() => buildGroundingRequest({ image: IMAGE, target: ' ' }), /缺少目标/)
})

test('parseGroundingPoint accepts clean, fenced, prose, array, point and bbox replies', () => {
  assert.deepEqual(parseGroundingPoint('{"x": 775, "y": 738}'), { x: 775, y: 738 })
  assert.deepEqual(parseGroundingPoint('```json\n{"x": 10.6, "y": 20.2}\n```'), { x: 11, y: 20 })
  assert.deepEqual(parseGroundingPoint('The button is at {"x": 12, "y": 34} in the screenshot.'), { x: 12, y: 34 })
  assert.deepEqual(parseGroundingPoint('[320, 640]'), { x: 320, y: 640 })
  assert.deepEqual(parseGroundingPoint('{"point": {"x": 200, "y": 300}}'), { x: 200, y: 300 })
  assert.deepEqual(parseGroundingPoint('{"bbox": [100, 200, 300, 400]}'), { x: 200, y: 300 })
  assert.deepEqual(parseGroundingPoint('{"point": [50, 60]}'), { x: 50, y: 60 })
  // qwen3-vl-plus sometimes omits the "y" key on a cropped screenshot.
  assert.deepEqual(parseGroundingPoint('{"x": 694, 738}'), { x: 694, y: 738 })
})

test('parseGroundingPoint rejects missing, malformed and out-of-range points', () => {
  assert.throws(() => parseGroundingPoint(''), /为空/)
  assert.throws(() => parseGroundingPoint('I cannot find it.'), /没有合法/)
  assert.throws(() => parseGroundingPoint('{"x": 1200, "y": 10}'), /超出 0-1000/)
  assert.throws(() => parseGroundingPoint('{"x": -1, "y": 10}'), /超出 0-1000/)
  assert.throws(() => parseGroundingPoint('{"foo": "bar"}'), /没有合法/)
})

test('groundTarget calls /chat/completions with auth and parses the point', async () => {
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url, init, body: JSON.parse(init.body) }
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '{"x": 775, "y": 738}' } }] }),
    }
  }
  const res = await groundTarget({
    url: 'https://dashscope.example/compatible-mode/v1/',
    model: 'qwen3-vl-plus',
    apiKey: 'test-key',
    image: IMAGE,
    target: 'Save',
    fetchImpl,
  })
  assert.equal(seen.url, 'https://dashscope.example/compatible-mode/v1/chat/completions')
  assert.equal(seen.init.method, 'POST')
  assert.equal(seen.init.headers.Authorization, 'Bearer test-key')
  assert.equal(seen.body.model, 'qwen3-vl-plus')
  assert.equal(seen.body.messages[0].content[1].image_url.url, IMAGE)
  assert.equal(res.x, 775)
  assert.equal(res.y, 738)
  assert.equal(res.model, 'qwen3-vl-plus')
  assert.ok(res.latencyMs >= 0)

  // A full endpoint URL is not doubled.
  let url2 = ''
  await groundTarget({
    url: 'http://127.0.0.1:8000/v1/chat/completions',
    image: IMAGE,
    target: 'Save',
    fetchImpl: async (url) => {
      url2 = url
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"x":1,"y":2}' } }] }) }
    },
  })
  assert.equal(url2, 'http://127.0.0.1:8000/v1/chat/completions')
})

test('groundTarget omits auth for local endpoints and surfaces HTTP / parse errors', async () => {
  let headers = null
  await groundTarget({
    url: 'http://127.0.0.1:8000/v1',
    image: IMAGE,
    target: 'Save',
    fetchImpl: async (_url, init) => {
      headers = init.headers
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"x":3,"y":4}' } }] }) }
    },
  })
  assert.equal(headers.Authorization, undefined)

  await assert.rejects(
    groundTarget({
      url: 'http://x/v1',
      image: IMAGE,
      target: 'Save',
      fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'invalid key' }),
    }),
    /HTTP 401: invalid key/,
  )
  await assert.rejects(
    groundTarget({
      url: 'http://x/v1',
      image: IMAGE,
      target: 'Save',
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'not json' } }] }) }),
    }),
    /没有合法/,
  )
  await assert.rejects(groundTarget({ image: IMAGE, target: 'Save', fetchImpl: async () => ({}) }), /未配置 endpoint/)
})

test('groundTarget respects an external abort signal', async () => {
  const controller = new AbortController()
  const pending = groundTarget({
    url: 'http://x/v1',
    image: IMAGE,
    target: 'Save',
    signal: controller.signal,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason ?? Error('aborted')), { once: true })
      }),
  })
  controller.abort(Error('cancelled'))
  await assert.rejects(pending, /cancelled/)
})

test('grounding stats record success/failure/skips and format current-run latency + last result', () => {
  const stats = createGroundingStats()
  assert.match(formatGroundingStats(stats, false), /尚无 grounding 记录/)
  assert.match(formatGroundingStats(stats, true), /No grounding attempts yet/)

  recordGrounding(stats, { skipped: true, target: 'Save' })
  assert.equal(stats.attempts, 0)
  assert.equal(stats.skipped, 1)
  assert.match(formatGroundingStats(stats, false), /跳过 1 次/)

  recordGrounding(stats, { ok: true, target: 'Save', model: 'qwen3-vl-plus', x: 698, y: 737, latencyMs: 1242 })
  recordGrounding(stats, { ok: false, target: 'Login', error: 'grounding 超时（8000ms）', latencyMs: 8000 })
  assert.equal(stats.attempts, 2)
  assert.equal(stats.succeeded, 1)
  assert.equal(stats.failed, 1)
  assert.equal(stats.totalLatencyMs, 9242)
  assert.equal(stats.last.ok, false)
  assert.equal(stats.last.target, 'Login')
  assert.match(stats.last.error, /超时/)
  const zh = formatGroundingStats(stats, false)
  assert.match(zh, /成功 1\/2（50%）/)
  assert.match(zh, /平均 4621 ms/)
  assert.match(zh, /跳过 1/)
  assert.match(zh, /最近：失败 · 8000 ms · Login · grounding 超时/)
  const en = formatGroundingStats(stats, true)
  assert.match(en, /1\/2 successful \(50%\)/)
  assert.match(en, /Last: failed · 8000 ms · Login/)

  recordGrounding(stats, { ok: true, target: 'Save', x: 1, y: 2, latencyMs: 99 })
  const last = formatGroundingStats(stats, true)
  assert.match(last, /3\/3|2\/3 successful/)
  assert.match(last, /Last: success · 99 ms · Save → \(1, 2\)/)
  assert.equal(stats.last.error, null)
})
