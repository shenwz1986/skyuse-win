// Native function-calling tools for the Doubao Seed-Realtime screen planner.
// The definitions use the top-level shape documented by the Seed-Realtime API
// (type/name/description/parameters). The host maps a tool call to the same
// local `action()` objects the text-JSON protocol uses, then returns a compact
// receipt to the model as a role=tool message.
import { action, realtimeClick2First } from './actions.mjs'

export const REALTIME_TOOL_NAMES = [
  'ui_click',
  'ui_click2',
  'ui_type',
  'ui_key',
  'ui_scroll',
  'ui_drag',
  'ui_wait',
  'ui_done',
]

export const REALTIME_TOOLS = [
  {
    type: 'function',
    name: 'ui_click',
    description:
      'Click a visible UI target. Prefer `target` (the visible Windows UIA control name, exact or substring) so the host binds and verifies the real control and clicks its centre. Otherwise pass x and y in 0-1000 screen coordinates. Use button="right" for a right click, count=2 for a double click.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Visible UIA control name (preferred).' },
        role: { type: 'string', description: 'Optional UIA role filter, e.g. Button.' },
        x: { type: 'integer', description: '0-1000 normalized x, used when target is absent.' },
        y: { type: 'integer', description: '0-1000 normalized y, used when target is absent.' },
        button: { type: 'string', enum: ['left', 'right'] },
        count: { type: 'integer', description: '1 (default) for a single click, or 2 for a double click.' },
      },
    },
  },
  {
    type: 'function',
    name: 'ui_click2',
    description:
      'Two clicks in one tool call: click (x,y), then click (x2,y2), then wait `wait` ms. Use for "select a piece / item, then click its destination" interactions. If the first click produces no relevant visual change, the host cancels the second click and reports an error.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer', description: '0-1000 normalized first click x.' },
        y: { type: 'integer', description: '0-1000 normalized first click y.' },
        x2: { type: 'integer', description: '0-1000 normalized second click x.' },
        y2: { type: 'integer', description: '0-1000 normalized second click y.' },
        wait: { type: 'integer', description: 'Milliseconds to wait after the second click (default 1200).' },
      },
      required: ['x', 'y', 'x2', 'y2'],
    },
  },
  {
    type: 'function',
    name: 'ui_type',
    description: 'Type text into the currently focused field/input. Click/focus the field first if needed.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to type (max 500 chars).' } },
      required: ['text'],
    },
  },
  {
    type: 'function',
    name: 'ui_key',
    description:
      'Press one key or shortcut. Examples: enter, tab, esc, space, up, down, left, right, backspace, delete, primary+a, primary+c, primary+v, primary+z, primary+shift+z, primary+tab.',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Key or shortcut name.' } },
      required: ['key'],
    },
  },
  {
    type: 'function',
    name: 'ui_scroll',
    description: 'Scroll the screen or a point. direction is up/down/left/right; amount is optional (default 600, max 1200).',
    parameters: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'integer' },
        x: { type: 'integer', description: 'Optional 0-1000 normalized scroll point.' },
        y: { type: 'integer' },
      },
      required: ['direction'],
    },
  },
  {
    type: 'function',
    name: 'ui_drag',
    description: 'Drag with the left mouse button from (x,y) to (x2,y2), all 0-1000 normalized coordinates.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer' },
        y: { type: 'integer' },
        x2: { type: 'integer' },
        y2: { type: 'integer' },
      },
      required: ['x', 'y', 'x2', 'y2'],
    },
  },
  {
    type: 'function',
    name: 'ui_wait',
    description: 'Wait without touching the UI (50-3000 ms), e.g. for an opponent move, loading or an animation.',
    parameters: {
      type: 'object',
      properties: { ms: { type: 'integer' } },
      required: ['ms'],
    },
  },
  {
    type: 'function',
    name: 'ui_done',
    description: 'Finish the task and report completion text. Only use when the task is actually complete.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Short completion statement.' } },
      required: ['text'],
    },
  },
]

const KEY_ALIASES = {
  return: 'enter',
  escape: 'esc',
  del: 'delete',
  spacebar: 'space',
  up_arrow: 'up',
  down_arrow: 'down',
  left_arrow: 'left',
  right_arrow: 'right',
}

export function normalizeRealtimeKey(raw) {
  let key = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
  if (!key) throw Error('ui_key 缺少 key')
  key = key.replace(/^(ctrl|control|cmd|command|meta|win|super)\+/, 'primary+')
  const [head, ...rest] = key.split('+')
  const normalizedHead = KEY_ALIASES[head] ?? head
  return [normalizedHead, ...rest].join('+')
}

function coordinate(value) {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(1000, Math.round(n)))
}

function requirePoint(args, xKey = 'x', yKey = 'y') {
  const x = coordinate(args?.[xKey])
  const y = coordinate(args?.[yKey])
  if (x == null || y == null) throw Error('坐标无效：需要 0-1000 的 ' + xKey + '/' + yKey)
  return { x, y }
}

export function parseRealtimeToolCall(call) {
  const callId = String(call?.callId ?? call?.call_id ?? '')
  const name = String(call?.name ?? '')
  let args = {}
  let error = null
  const raw = call?.arguments
  if (typeof raw === 'string') {
    if (raw.trim()) {
      try {
        args = JSON.parse(raw)
      } catch {
        error = '工具参数不是合法 JSON'
        args = {}
      }
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    args = raw
  } else if (raw != null) {
    error = '工具参数必须是 JSON 对象'
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    error = error ?? '工具参数必须是 JSON 对象'
    args = {}
  }
  if (!callId) error = error ?? '工具调用缺少 call_id'
  if (!name) error = error ?? '工具调用缺少 name'
  const parsed = { callId, name, args, error }
  if (call?.screenEpoch !== undefined) parsed.screenEpoch = call.screenEpoch
  if (call?.decisionEvidence !== undefined) parsed.decisionEvidence = call.decisionEvidence
  if (call?.decisionFrameNo !== undefined) parsed.decisionFrameNo = call.decisionFrameNo
  return parsed
}

// Decide whether a tool action became stale between the moment the model's
// function call arrived (the frame/evidence it was based on) and now. We only
// reject on a *relevant* visual change, not on JPEG noise or a moved cursor.
export function realtimeStaleDecision(tool, { currentEvidence = null, currentEpoch = null, compare = null } = {}) {
  if (!tool || !compare) return { stale: false, reason: null, info: null }
  const decisionEpoch = tool.screenEpoch ?? null
  if (!decisionEpoch || !currentEpoch || decisionEpoch === currentEpoch) return { stale: false, reason: null, info: null }
  if (!tool.decisionEvidence || !currentEvidence) return { stale: false, reason: null, info: null }
  let info = null
  try {
    info = compare(tool.decisionEvidence, currentEvidence, tool.compareAction ?? null, { allowListUpdate: true })
  } catch {
    return { stale: false, reason: null, info: null }
  }
  if (info?.relevant) return { stale: true, reason: 'screen_changed', info, decisionEpoch, currentEpoch }
  return { stale: false, reason: null, info }
}

// Map one parsed tool call to local actions. `target` is the host-resolved UIA
// control (normalized rect + centre), if any. Invalid calls still return one
// harmless wait action plus `error`, so the host can send an error receipt and
// let the model correct itself instead of crashing the task.
export function actionsForRealtimeTool(
  call,
  { target = null, groundedPoint = null, groundingError = null } = {},
) {
  try {
    if (call?.error) throw Error(call.error)
    const name = String(call?.name ?? '')
    const args = call?.args ?? {}
    if (!REALTIME_TOOL_NAMES.includes(name)) throw Error('未知工具：' + (name || '(空)'))
    if (name === 'ui_click') {
      const button = args.button === 'right' ? 'right' : 'left'
      const count = Number(args.count) === 2 ? 2 : 1
      let x
      let y
      if (target) {
        x = target.x
        y = target.y
      } else if (
        groundedPoint &&
        Number.isFinite(Number(groundedPoint.x)) &&
        Number.isFinite(Number(groundedPoint.y))
      ) {
        x = coordinate(groundedPoint.x)
        y = coordinate(groundedPoint.y)
        if (x == null || y == null) throw Error('grounding 坐标无效')
      } else {
        if (typeof args.target === 'string' && args.target.trim() && args.x == null && args.y == null) {
          const reason = groundingError ? '，grounding 也失败：' + groundingError : '；请核对名称，或提供 x/y 坐标'
          throw Error('未找到 UIA 控件“' + args.target.trim() + '”' + reason)
        }
        ;({ x, y } = requirePoint(args))
      }
      const actionName = button === 'right' ? 'rightClick' : count === 2 ? 'doubleClick' : 'click'
      const a = action({ name: actionName, x, y })
      return { actions: [a], kind: 'input', compareAction: a, error: null }
    }
    if (name === 'ui_click2') {
      const from = requirePoint(args)
      const to = requirePoint(args, 'x2', 'y2')
      const wait = Math.max(50, Math.min(3000, Math.round(Number(args.wait ?? 1200) || 1200)))
      const first = action({ name: 'click', x: from.x, y: from.y })
      Object.defineProperty(first, realtimeClick2First, {
        value: { waitMs: wait, from, to },
        enumerable: false,
      })
      const second = action({ name: 'click', x: to.x, y: to.y })
      const pause = action({ name: 'wait', ms: wait })
      return { actions: [first, second, pause], kind: 'click2', compareAction: first, error: null }
    }
    if (name === 'ui_type') {
      // Models occasionally emit a number (e.g. {"text":165}) for a string
      // argument. Coerce finite numbers so entering a computed total still
      // works instead of failing the whole tool call.
      const text =
        typeof args.text === 'string'
          ? args.text
          : typeof args.text === 'number' && Number.isFinite(args.text)
            ? String(args.text)
            : ''
      const a = action({ name: 'type', text })
      return { actions: [a], kind: 'input', compareAction: a, error: null }
    }
    if (name === 'ui_key') {
      const key = normalizeRealtimeKey(args.key)
      const a = action({ name: 'key', key })
      return { actions: [a], kind: 'input', compareAction: a, error: null }
    }
    if (name === 'ui_scroll') {
      const direction = String(args.direction ?? '').toLowerCase()
      const amount = Math.max(100, Math.min(1200, Math.round(Number(args.amount ?? 600) || 600)))
      let dx = 0
      let dy = 0
      if (direction === 'up') dy = -amount
      else if (direction === 'down') dy = amount
      else if (direction === 'left') dx = -amount
      else if (direction === 'right') dx = amount
      else throw Error('ui_scroll 的 direction 必须是 up/down/left/right')
      const input = { name: 'scroll', dx, dy }
      if (args.x != null || args.y != null) {
        ;({ x: input.x, y: input.y } = requirePoint(args))
      }
      const a = action(input)
      return { actions: [a], kind: 'input', compareAction: a, error: null }
    }
    if (name === 'ui_drag') {
      const from = requirePoint(args)
      const to = requirePoint(args, 'x2', 'y2')
      const a = action({ name: 'drag', x: from.x, y: from.y, x2: to.x, y2: to.y })
      return { actions: [a], kind: 'input', compareAction: a, error: null }
    }
    if (name === 'ui_wait') {
      const ms = Math.max(50, Math.min(3000, Math.round(Number(args.ms ?? 800) || 800)))
      const a = action({ name: 'wait', ms })
      return { actions: [a], kind: 'wait', compareAction: null, error: null }
    }
    if (name === 'ui_done') {
      const text = typeof args.text === 'string' && args.text.trim() ? args.text : '已完成'
      const a = action({ name: 'done', text })
      return { actions: [a], kind: 'done', compareAction: null, error: null }
    }
    throw Error('未实现的工具：' + name)
  } catch (error) {
    return {
      actions: [action({ name: 'wait', ms: 50 })],
      kind: 'error',
      compareAction: null,
      error: error?.message ?? String(error),
    }
  }
}

export function buildRealtimeToolReceipt({
  tool,
  action: performed = null,
  error = null,
  target = null,
  visual = null,
  changed = false,
  screenEpoch = null,
  decisionEpoch = null,
  stale = false,
  grounded = null,
  elapsedMs = 0,
}) {
  const ok = !error
  const receipt = {
    ok,
    tool: tool?.name ?? '',
    call_id: tool?.callId ?? '',
    action: ok ? performed?.name ?? tool?.name ?? '' : null,
    x: ok && performed?.x != null ? performed.x : null,
    y: ok && performed?.y != null ? performed.y : null,
    uia: target
      ? {
          id: target.id ?? null,
          name: target.name ?? null,
          role: target.role ?? null,
          x: target.x ?? null,
          y: target.y ?? null,
          width: target.width ?? null,
          height: target.height ?? null,
        }
      : null,
    changed: Boolean(changed),
    visual,
    screen_epoch: screenEpoch,
    elapsed_ms: Math.max(0, Math.round(elapsedMs)),
  }
  if (decisionEpoch != null) receipt.decision_epoch = decisionEpoch
  if (stale) receipt.stale = true
  if (grounded) receipt.grounded = grounded
  if (!ok) receipt.error = String(error)
  return receipt
}
