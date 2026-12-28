// Experimental Doubao-Seed-Realtime-1.0 screen-stream planner.
// Protocol: wss://openspeech.bytedance.com/api/v3/realtime (JSON events).
// The server accepts JPEG/PNG video frames at <= 2 FPS. Every planning round
// sends a short spoken prompt so the audio-driven model produces a new turn and
// replies with one JSON action, which is returned to the normal Session loop.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { action, realtimeClick2First } from '../src/actions.mjs'
import { REALTIME_TOOLS } from '../src/realtime-tools.mjs'
import { shouldUploadRealtimeFrame } from '../src/realtime-frames.mjs'

export const REALTIME_URL = 'wss://openspeech.bytedance.com/api/v3/realtime'
export const REALTIME_MODEL = '1.3.0.0'
const DEFAULT_PROMPT = readFileSync(fileURLToPath(new URL('./realtime-continue.pcm', import.meta.url)))
const aliases = {
  double_click: 'doubleClick',
  right_click: 'rightClick',
  type_text: 'type',
  press_key: 'key',
}

export function realtimeActionObject(text) {
  if (typeof text !== 'string') throw Error('实时模型没有返回文本动作')
  const start = text.indexOf('{')
  if (start < 0) throw Error('实时模型没有返回 JSON 动作：' + text.slice(0, 120))
  let depth = 0
  let quoted = false
  let escaped = false
  let end = -1
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') quoted = false
      continue
    }
    if (c === '"') {
      quoted = true
      continue
    }
    if (c === '{') depth++
    else if (c === '}' && --depth === 0) {
      end = i + 1
      break
    }
  }
  if (end < 0) throw Error('实时动作 JSON 不完整')
  return JSON.parse(text.slice(start, end))
}

export function parseRealtimeAction(text) {
  const obj = realtimeActionObject(text)
  const rawName = obj.action ?? obj.name
  if (!rawName) throw Error('实时动作缺少 action 字段')
  const name = aliases[rawName] ?? rawName
  const input = { ...obj, name }
  delete input.action
  for (const key of ['x', 'y', 'x2', 'y2', 'dy', 'ms']) {
    if (typeof input[key] === 'string' && input[key].trim() !== '' && Number.isFinite(Number(input[key])))
      input[key] = Number(input[key])
  }
  if (name === 'key' && typeof input.key === 'string') input.key = input.key.trim().toLowerCase()
  return action(input)
}

// A batch trigger for "select a piece, then click its destination" style
// interactions (chess, drag targets, menus). The model can describe both
// points in one turn and we emit two clicks followed by a short settle wait.
export function parseRealtimeActions(text) {
  const obj = realtimeActionObject(text)
  const rawName = obj.action ?? obj.name
  if (['click2', 'click_twice', 'two_clicks', 'move_piece'].includes(rawName)) {
    const numeric = (v) =>
      typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v
    const from = Array.isArray(obj.from)
      ? { x: obj.from[0], y: obj.from[1] }
      : obj.from ?? { x: obj.x, y: obj.y }
    const to = Array.isArray(obj.to)
      ? { x: obj.to[0], y: obj.to[1] }
      : obj.to ?? { x: obj.x2, y: obj.y2 }
    if (from?.x != null && from?.y != null && to?.x != null && to?.y != null) {
      const waitMs = numeric(obj.wait ?? obj.ms ?? 1200)
      const first = action({ name: 'click', x: numeric(from.x), y: numeric(from.y) })
      Object.defineProperty(first, realtimeClick2First, {
        value: { waitMs, from: { x: first.x, y: first.y }, to: { x: numeric(to.x), y: numeric(to.y) } },
        enumerable: false,
      })
      return [first, action({ name: 'click', x: numeric(to.x), y: numeric(to.y) }), action({ name: 'wait', ms: waitMs })]
    }
  }
  return [parseRealtimeAction(text)]
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel)
      resolve()
    }, ms)
    const cancel = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal?.addEventListener('abort', cancel, { once: true })
  })

export class RealtimeScreenPlanner {
  constructor({
    apiKey,
    model = REALTIME_MODEL,
    voice = 'zh_female_vv_jupiter_bigtts',
    captureFrame,
    frameEvidence = null,
    frameCompare = null,
    frameGate = true,
    frameHeartbeatMs = 1500,
    tools = REALTIME_TOOLS,
    promptPcm = DEFAULT_PROMPT,
    onText = () => {},
    onError = () => {},
    onEvent = () => {},
    onLog = () => {},
  }) {
    if (!apiKey) throw Error('缺少豆包语音 API Key（SKYDIVE_REALTIME_API_KEY）')
    if (typeof captureFrame !== 'function') throw Error('缺少截屏函数')
    this.apiKey = apiKey
    this.model = model
    this.voice = voice
    this.captureFrame = captureFrame
    this.frameEvidence = frameEvidence
    this.frameCompare = frameCompare
    this.frameGate = frameGate !== false
    this.frameHeartbeatMs = frameHeartbeatMs
    this.tools = Array.isArray(tools) ? tools : []
    this.promptPcm = promptPcm
    this.onText = onText
    this.onError = onError
    this.onEvent = onEvent
    this.onLog = onLog
    this.ws = null
    this.ready = null
    this.sessionId = null
    this.instructions = null
    this.pending = null
    this.closed = false
    this.frameNo = 0
    this.frameTask = null
    this.captureAbort = null
    this.lastFrameHash = null
    this.lastFrameEvidence = null
    this.lastFrameId = null
    this.lastFrameSentAt = 0
    this.frameSkipped = 0
    this.readyTimer = null
    this.failConnection = null
    this.sendingPrompt = false
    this.outstandingTools = new Set()
    this.continuation = null
    this.toolEventSeq = 0
  }

  async connect(instructions) {
    if (this.ready) return this.ready
    this.instructions = instructions
    this.captureAbort = new AbortController()
    const ws = (this.ws = new WebSocket(REALTIME_URL, {
      headers: { 'X-Api-Key': this.apiKey },
      handshakeTimeout: 15000,
    }))
    this.ready = new Promise((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
    })
    const fail = (error) => {
      if (this.readyTimer) {
        clearTimeout(this.readyTimer)
        this.readyTimer = null
      }
      this.onLog?.('connect.fail', error?.message ?? String(error))
      this.#rejectPending(error)
      if (this.readyReject) {
        this.readyReject(error)
        this.readyReject = this.readyResolve = null
      }
      this.ready = null
    }
    this.failConnection = fail
    this.readyTimer = setTimeout(() => fail(Error('实时会话创建超时（15 秒）')), 15000)
    ws.on('open', () => {
      this.onLog?.('ws.open')
      ws.send(
        JSON.stringify({
          type: 'session.create',
          session: {
            model: this.model,
            instructions,
            audio: {
              input: { format: { type: 'pcm', rate: 16000 } },
              output: {
                format: { type: 'pcm_s16le', rate: 24000 },
                voice: this.voice,
                speed: 0,
                loudness: 0,
              },
            },
            ...(this.tools.length ? { tools: this.tools } : {}),
          },
          // Video configuration is an event-level field (sibling of session).
          // frame_rate must be a JSON number: the server rejects strings.
          extension: { video: { frame_format: 'JPEG', frame_rate: 2 } },
        }),
      )
    })
    ws.on('unexpected-response', (req, res) => {
      let body = ''
      res.on('data', (d) => (body += d))
      res.on('end', () => fail(Error(`实时模型连接被拒绝 HTTP ${res.statusCode}: ${body.slice(0, 300)}`)))
    })
    ws.on('message', (data) => this.#onMessage(data))
    ws.on('error', (error) => fail(error))
    ws.on('close', (code) => {
      this.closed = true
      this.onLog?.('ws.close', String(code))
      fail(Error('实时连接已关闭 (' + code + ')'))
    })
    return this.ready
  }

  #send(event) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(event))
  }

  #onMessage(data) {
    let event
    try {
      event = JSON.parse(data.toString('utf8'))
    } catch {
      return
    }
    const type = event.type
    this.onEvent(event)
    if (type === 'error') {
      const message = event.error?.message || JSON.stringify(event.error ?? event)
      const error = Error('实时模型错误: ' + message)
      this.onLog?.('server.error', message)
      if (this.readyReject) this.failConnection?.(error)
      else this.#rejectPending(error)
      return
    }
    if (type === 'session.created') {
      if (this.readyTimer) {
        clearTimeout(this.readyTimer)
        this.readyTimer = null
      }
      this.sessionId = event.session?.id ?? null
      this.onLog?.('session.created', this.sessionId ?? '')
      this.readyResolve?.()
      this.readyResolve = this.readyReject = null
      this.#send({ type: 'input_audio_mute.commit' })
      if (!this.frameTask) this.frameTask = this.#frameLoop()
      return
    }
    if (type === 'session.closed') {
      this.closed = true
      this.onLog?.('session.closed')
      this.#rejectPending(Error('实时会话已被服务端关闭'))
      return
    }
    if (type === 'response.function_call_arguments.done') {
      const raw = Array.isArray(event.items) ? event.items : []
      const calls = raw
        .map((item) => ({
          callId: String(item?.call_id ?? ''),
          name: String(item?.name ?? ''),
          arguments:
            typeof item?.arguments === 'string' ? item.arguments : JSON.stringify(item?.arguments ?? {}),
        }))
        .filter((item) => item.callId && item.name)
      if (!calls.length) {
        this.onLog?.('function.empty')
        return
      }
      // Remember the freshest frame/evidence the decision can be based on.
      // The host rejects the action if a relevant visual change happened
      // before it gets to execute (frame-generation stale check).
      const frameEpoch = this.lastFrameId ?? null
      const decisionEvidence = this.lastFrameEvidence ?? null
      const decisionFrameNo = this.frameNo
      for (const call of calls) {
        call.screenEpoch = frameEpoch
        call.decisionEvidence = decisionEvidence
        call.decisionFrameNo = decisionFrameNo
      }
      const pending = this.pending
      if (!pending) {
        this.onLog?.(
          'function.orphan',
          JSON.stringify(calls.map((c) => ({ call_id: c.callId, name: c.name }))),
        )
        return
      }
      const responseId = event.response_id ?? event.question_id ?? null
      if (pending.questionId != null && responseId != null && responseId !== pending.questionId) return
      this.pending = null
      pending.finish()
      this.onLog?.(
        'response.function_call',
        JSON.stringify({
          screen_epoch: frameEpoch,
          calls: calls.map((c) => ({ call_id: c.callId, name: c.name, arguments: c.arguments.slice(0, 240) })),
        }),
      )
      pending.resolve({ kind: 'toolCalls', calls })
      return
    }
    if (type === 'response.output_text.delta') {
      if (!this.pending?.created) return
      if (this.pending.questionId != null && event.question_id != null && event.question_id !== this.pending.questionId)
        return
      this.pending.text += event.delta ?? ''
      this.onText?.(event)
      return
    }
    if (type === 'response.created' && this.pending) {
      this.pending.created = true
      this.pending.questionId = event.question_id ?? event.response?.id ?? null
      this.pending.started?.()
      this.onLog?.('response.created', this.pending.questionId ?? '')
      return
    }
    if (
      type === 'response.output_text.done' &&
      this.pending?.created &&
      typeof event.text === 'string' &&
      (this.pending.questionId == null || event.question_id == null || event.question_id === this.pending.questionId)
    )
      this.pending.text = event.text
    if (
      (type === 'response.output_text.done' || type === 'response.done') &&
      this.pending?.created &&
      (this.pending.questionId == null ||
        event.question_id == null ||
        event.question_id === this.pending.questionId)
    ) {
      const pending = this.pending
      const text = type === 'response.output_text.done' ? event.text ?? pending.text : pending.text
      let actions = null
      try {
        actions = parseRealtimeActions(text)
      } catch {}
      if (actions) {
        this.pending = null
        pending.finish()
        // The JSON action is complete; do not wait for the spoken audio tail.
        if (type === 'response.output_text.done') this.#send({ type: 'response.cancel' })
        this.onLog?.('response.text', text.slice(0, 160))
        pending.resolve({ kind: 'actions', actions })
        return
      }
      if (type === 'response.output_text.done') return
      this.pending = null
      pending.finish()
      this.onLog?.('response.done', pending.text.slice(0, 160))
      try {
        pending.resolve({ kind: 'actions', actions: parseRealtimeActions(pending.text) })
      } catch (error) {
        pending.reject(error)
      }
    }
  }

  #rejectPending(error) {
    const pending = this.pending
    if (!pending) return
    this.pending = null
    pending.finish()
    pending.reject(error)
  }

  async #sendFrameLoopOnce() {
    // Upload priority: never let large screen frames sit in front of the
    // audio prompt, and skip frames while the socket is backed up.
    if (this.sendingPrompt || (this.ws?.bufferedAmount ?? 0) > 256 * 1024) return
    try {
      const frame = await this.captureFrame(this.captureAbort?.signal)
      const image =
        typeof frame === 'string' && frame.startsWith('data:') ? frame.slice(frame.indexOf(',') + 1) : frame
      if (!this.closed && typeof image === 'string' && image.length) {
        let currentEvidence = null
        if (typeof this.frameEvidence === 'function') {
          try {
            currentEvidence = this.frameEvidence('data:image/jpeg;base64,' + image) ?? null
          } catch {
            currentEvidence = null
          }
        }
        const now = Date.now()
        const gate = this.frameGate
          ? shouldUploadRealtimeFrame({
              previous: this.lastFrameEvidence,
              current: currentEvidence,
              compare: this.frameCompare,
              frameNo: this.frameNo,
              lastSentAt: this.lastFrameSentAt,
              now,
              heartbeatMs: this.frameHeartbeatMs,
            })
          : { upload: true, reason: 'gate_off' }
        if (!gate.upload) {
          this.frameSkipped++
          if (this.frameSkipped === 1 || this.frameSkipped % 10 === 0)
            this.onLog?.('frame.skip', `${this.frameSkipped} ${gate.reason}`)
          return
        }
        const frameId = 'frame_' + (this.frameNo + 1)
        this.lastFrameId = frameId
        this.lastFrameHash = createHash('sha256').update(image).digest('hex')
        this.lastFrameEvidence = currentEvidence
        this.lastFrameSentAt = now
        this.frameSkipped = 0
        this.frameNo++
        this.#send({ type: 'input_image_buffer.append', image, frame_id: frameId })
        this.onLog?.(
          'frame.upload',
          JSON.stringify({ frame: frameId, reason: gate.reason, bytes: Math.round((image.length * 3) / 4 / 1024) }),
        )
        if (this.frameNo <= 3 || this.frameNo % 20 === 0)
          this.onLog?.('frame', `#${this.frameNo} ${Math.round((image.length * 3) / 4 / 1024)}KB buffered=${this.ws?.bufferedAmount ?? 0}`)
      }
    } catch (error) {
      if (!this.closed) this.onError?.(error)
    }
  }

  async #frameLoop() {
    while (!this.closed) {
      const started = Date.now()
      await this.#sendFrameLoopOnce()
      await sleep(Math.max(0, 500 - (Date.now() - started))).catch(() => {})
    }
  }

  async #sendPrompt(signal) {
    const pcm = this.promptPcm
    const started = Date.now()
    const scheduleStart = performance.now()
    this.#send({ type: 'input_audio_unmute.commit' })
    for (let pos = 0, index = 0; pos < pcm.length; pos += 640, index++) {
      const wait = scheduleStart + index * 20 - performance.now()
      if (wait > 0) await sleep(wait, signal)
      signal?.throwIfAborted?.()
      if (this.closed) throw Error('实时连接已关闭')
      this.#send({
        type: 'input_audio_buffer.append',
        audio: pcm.subarray(pos, pos + 640).toString('base64'),
      })
    }
    this.#send({ type: 'input_audio_buffer.commit' })
    this.#send({ type: 'input_audio_mute.commit' })
    this.onLog?.('prompt.sent', `${pcm.length} bytes in ${Date.now() - started}ms`)
  }

  async #turn(signal, { prompt = true, startTimeoutMs = null, timeoutMs = 30000 } = {}) {
    this.sendingPrompt = prompt
    let startTimer = null
    const result = new Promise((resolve, reject) => {
      let timer = null
      const onAbort = () => this.#rejectPending(signal.reason)
      const finish = () => {
        if (timer) clearTimeout(timer)
        if (startTimer) clearTimeout(startTimer)
        signal?.removeEventListener('abort', onAbort)
      }
      if (startTimeoutMs != null) {
        startTimer = setTimeout(
          () => this.#rejectPending(Error('实时模型未继续响应')),
          startTimeoutMs,
        )
      }
      timer = setTimeout(() => this.#rejectPending(Error('实时模型响应超时（30 秒）')), timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending = {
        created: false,
        questionId: null,
        text: '',
        started: () => {
          if (startTimer) {
            clearTimeout(startTimer)
            startTimer = null
          }
        },
        resolve: (turn) => {
          finish()
          resolve(turn)
        },
        reject: (error) => {
          finish()
          reject(error)
        },
        finish,
      }
    })
    if (prompt) {
      this.onLog?.('turn.sendPrompt')
      this.#sendPrompt(signal)
        .then(() => {
          this.sendingPrompt = false
        })
        .catch((error) => {
          this.sendingPrompt = false
          this.#rejectPending(error)
        })
    } else {
      this.sendingPrompt = false
      this.onLog?.('turn.awaitContinuation')
    }
    return result
  }

  #registerTurn(turn) {
    if (turn?.kind === 'toolCalls') {
      for (const call of turn.calls) {
        if (call.name !== 'ui_done') this.outstandingTools.add(call.callId)
      }
    }
    return turn
  }

  // Called by the host after a tool call's local action (or wait) completes.
  // The tool result is a role=tool conversation item; after the last pending
  // call is answered, the server normally starts a new response on its own.
  sendToolResult(callId, outputText) {
    if (this.closed || !callId) return false
    const wasOutstanding = this.outstandingTools.delete(callId)
    const last = wasOutstanding && this.outstandingTools.size === 0
    if (last && !this.pending && !this.continuation) {
      this.continuation = this.#turn(null, {
        prompt: false,
        startTimeoutMs: 3500,
        timeoutMs: 30000,
      })
      // The next plan() awaits this promise; suppress an unhandled rejection
      // if the task is stopped or the next plan is never requested.
      this.continuation.catch(() => {})
    }
    this.#send({
      type: 'conversation.item.create',
      event_id: 'tool_' + Date.now() + '_' + ++this.toolEventSeq,
      items: [
        {
          type: 'message',
          role: 'tool',
          call_id: callId,
          content: [{ type: 'input_text', text: String(outputText ?? '') }],
        },
      ],
    })
    this.onLog?.(
      'tool.result',
      JSON.stringify({ call_id: callId, chars: String(outputText ?? '').length, last }),
    )
    return true
  }

  async plan({ instructions, signal } = {}) {
    if (this.closed) throw Error('实时会话已关闭')
    const text =
      instructions ??
      '你正在通过实时屏幕画面操作电脑。每次用户说“继续”“下一步”“该你走了”时，只输出一行 JSON 动作，不要输出解释或别的文字。任务完成时输出 {"action":"done"}。坐标使用 0-1000。'
    if (!this.ready) await this.connect(text)
    await this.ready
    signal?.throwIfAborted?.()
    if (this.continuation) {
      const continuation = this.continuation
      this.continuation = null
      const onAbort = () => this.#rejectPending(signal.reason)
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const turn = await continuation
        signal?.throwIfAborted?.()
        this.onLog?.('continuation.received', turn?.kind ?? '')
        return this.#registerTurn(turn)
      } catch (error) {
        if (signal?.aborted || this.closed) throw error
        this.onLog?.('continuation.none', error?.message ?? String(error))
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    }
    let lastError
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(300, signal)
      await sleep(250, signal)
      try {
        this.onLog?.('turn.start', String(attempt + 1))
        return this.#registerTurn(await this.#turn(signal))
      } catch (error) {
        lastError = error
        this.onLog?.('turn.error', error?.message ?? String(error))
        if (signal?.aborted || this.closed) throw error
        try {
          this.#send({ type: 'response.cancel' })
        } catch {}
      }
    }
    throw lastError ?? Error('实时模型多次未返回有效动作')
  }

  close() {
    if (this.closed) return
    this.closed = true
    if (this.readyTimer) clearTimeout(this.readyTimer)
    this.captureAbort?.abort()
    this.#rejectPending(Error('实时会话已结束'))
    try {
      if (this.ws?.readyState === WebSocket.OPEN)
        this.ws.send(JSON.stringify({ type: 'session.close' }))
    } catch {}
    const ws = this.ws
    setTimeout(() => {
      try {
        ws?.close()
      } catch {}
    }, 250)
  }
}
