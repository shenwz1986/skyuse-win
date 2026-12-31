import test from 'node:test'
import assert from 'node:assert/strict'
import { action, realtimeClick2First, realtimeTool } from '../src/actions.mjs'
import {
  REALTIME_TOOLS,
  REALTIME_TOOL_NAMES,
  actionsForRealtimeTool,
  buildRealtimeToolReceipt,
  normalizeRealtimeKey,
  parseRealtimeToolCall,
  realtimeStaleDecision,
} from '../src/realtime-tools.mjs'

test('realtime tools use the Seed-Realtime top-level function schema', () => {
  assert.deepEqual(REALTIME_TOOLS.map((t) => t.name), REALTIME_TOOL_NAMES)
  for (const tool of REALTIME_TOOLS) {
    assert.equal(tool.type, 'function')
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 20)
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.parameters.properties, 'object')
  }
  const click = REALTIME_TOOLS.find((t) => t.name === 'ui_click')
  assert.ok(click.parameters.properties.target)
  assert.ok(click.parameters.properties.x)
  assert.ok(click.parameters.properties.y)
})

test('parseRealtimeToolCall handles strings, objects, invalid JSON and missing ids', () => {
  const ok = parseRealtimeToolCall({ callId: 'c1', name: 'ui_click', arguments: '{"x":10,"y":20}' })
  assert.deepEqual(ok, { callId: 'c1', name: 'ui_click', args: { x: 10, y: 20 }, error: null })
  const obj = parseRealtimeToolCall({ call_id: 'c2', name: 'ui_wait', arguments: { ms: 250 } })
  assert.equal(obj.args.ms, 250)
  assert.equal(obj.error, null)
  const bad = parseRealtimeToolCall({ callId: 'c3', name: 'ui_click', arguments: '{oops' })
  assert.match(bad.error, /JSON/)
  const missing = parseRealtimeToolCall({ name: 'ui_wait', arguments: '{}' })
  assert.match(missing.error, /call_id/)
})

test('ui_click resolves a UIA target to its centre or falls back to coordinates', () => {
  // resolveUiaToolTarget gives the normalised centre; width/height are the
  // control's normalised size for the receipt.
  const target = { id: 'c1', name: 'Save', role: 'Button', x: 120, y: 210, width: 40, height: 20 }
  const call = parseRealtimeToolCall({ callId: 'c1', name: 'ui_click', arguments: '{"target":"Save"}' })
  const mapped = actionsForRealtimeTool(call, { target })
  assert.equal(mapped.error, null)
  assert.equal(mapped.kind, 'input')
  assert.deepEqual(mapped.actions.map((a) => [a.name, a.x, a.y]), [['click', 120, 210]])

  const byCoords = actionsForRealtimeTool(
    parseRealtimeToolCall({ callId: 'c2', name: 'ui_click', arguments: '{"x":"55","y":66}' }),
  )
  assert.deepEqual(byCoords.actions.map((a) => [a.name, a.x, a.y]), [['click', 55, 66]])
  const right = actionsForRealtimeTool(
    parseRealtimeToolCall({ callId: 'c3', name: 'ui_click', arguments: '{"x":1,"y":2,"button":"right"}' }),
  )
  assert.equal(right.actions[0].name, 'rightClick')
  const double = actionsForRealtimeTool(
    parseRealtimeToolCall({ callId: 'c4', name: 'ui_click', arguments: '{"x":1,"y":2,"count":2}' }),
  )
  assert.equal(double.actions[0].name, 'doubleClick')
})

test('invalid ui_click still returns a harmless wait and an error receipt payload', () => {
  const call = parseRealtimeToolCall({ callId: 'bad', name: 'ui_click', arguments: '{"target":"Missing"}' })
  const mapped = actionsForRealtimeTool(call, { target: null })
  assert.ok(mapped.error)
  assert.equal(mapped.kind, 'error')
  assert.deepEqual(mapped.actions.map((a) => [a.name, a.ms]), [['wait', 50]])
  const receipt = buildRealtimeToolReceipt({
    tool: { callId: 'bad', name: 'ui_click' },
    error: mapped.error,
    elapsedMs: 12.4,
    screenEpoch: 'frame_7',
  })
  assert.equal(receipt.ok, false)
  assert.equal(receipt.tool, 'ui_click')
  assert.equal(receipt.call_id, 'bad')
  assert.equal(receipt.action, null)
  assert.match(receipt.error, /未找到 UIA 控件/)
  assert.equal(receipt.screen_epoch, 'frame_7')
})

test('ui_click uses a grounding point when UIA did not resolve the target', () => {
  const call = parseRealtimeToolCall({ callId: 'g1', name: 'ui_click', arguments: '{"target":"Save"}' })
  const mapped = actionsForRealtimeTool(call, { target: null, groundedPoint: { x: 773, y: 738 } })
  assert.equal(mapped.error, null)
  assert.deepEqual(mapped.actions.map((a) => [a.name, a.x, a.y]), [['click', 773, 738]])
  const missing = actionsForRealtimeTool(
    parseRealtimeToolCall({ callId: 'g3', name: 'ui_click', arguments: '{"target":"Save"}' }),
    { target: null, groundingError: 'HTTP 401: invalid key' },
  )
  assert.ok(missing.error)
  assert.match(missing.error, /grounding 也失败：HTTP 401/)
})

test('ui_click2 maps to two clicks and a wait, carrying the first-click marker', () => {
  const call = parseRealtimeToolCall({
    callId: 'c5',
    name: 'ui_click2',
    arguments: '{"x":10,"y":20,"x2":30,"y2":40,"wait":900}',
  })
  const mapped = actionsForRealtimeTool(call)
  assert.equal(mapped.error, null)
  assert.equal(mapped.kind, 'click2')
  assert.deepEqual(mapped.actions.map((a) => a.name), ['click', 'click', 'wait'])
  assert.deepEqual(mapped.actions[0][realtimeClick2First], {
    waitMs: 900,
    from: { x: 10, y: 20 },
    to: { x: 30, y: 40 },
  })
  const copied = action(mapped.actions[1])
  assert.equal(copied[realtimeClick2First], undefined)
})

test('ui_type, ui_key, ui_scroll, ui_drag, ui_wait and ui_done map to normal actions', () => {
  const type = actionsForRealtimeTool(
    parseRealtimeToolCall({ callId: 'a', name: 'ui_type', arguments: '{"text":"hello"}' }),
  )
  assert.deepEqual(type.actions[0], { name: 'type', text: 'hello' })
  const numericType = actionsForRealtimeTool(
    parseRealtimeToolCall({ callId: 'n', name: 'ui_type', arguments: '{"text":165}' }),
  )
  assert.deepEqual(numericType.actions[0], { name: 'type', text: '165' })
  assert.equal(normalizeRealtimeKey('ctrl+shift+z'), 'primary+shift+z')
  assert.equal(normalizeRealtimeKey('return'), 'enter')
  assert.equal(normalizeRealtimeKey(' ESC '), 'esc')
  const key = actionsForRealtimeTool(
    parseRealtimeToolCall({ callId: 'b', name: 'ui_key', arguments: '{"key":"cmd+a"}' }),
  )
  assert.equal(key.actions[0].key, 'primary+a')
  const scroll = actionsForRealtimeTool(
    parseRealtimeToolCall({ callId: 'c', name: 'ui_scroll', arguments: '{"direction":"up","amount":300}' }),
  )
  assert.deepEqual(scroll.actions[0], { name: 'scroll', dy: -300 })
  const drag = actionsForRealtimeTool(
    parseRealtimeToolCall({ callId: 'd', name: 'ui_drag', arguments: '{"x":1,"y":2,"x2":3,"y2":4}' }),
  )
  assert.deepEqual(drag.actions[0], { name: 'drag', x: 1, y: 2, x2: 3, y2: 4 })
  const wait = actionsForRealtimeTool(
    parseRealtimeToolCall({ callId: 'e', name: 'ui_wait', arguments: '{"ms":700}' }),
  )
  assert.deepEqual(wait.actions[0], { name: 'wait', ms: 700 })
  const done = actionsForRealtimeTool(
    parseRealtimeToolCall({ callId: 'f', name: 'ui_done', arguments: '{"text":"全部完成"}' }),
  )
  assert.equal(done.kind, 'done')
  assert.deepEqual(done.actions[0], { name: 'done', text: '全部完成' })
})

test('invalid key/scroll/unknown tools degrade to an error wait instead of throwing', () => {
  for (const call of [
    { callId: 'x', name: 'ui_key', arguments: '{"key":"not-a-key"}' },
    { callId: 'y', name: 'ui_scroll', arguments: '{"direction":"sideways"}' },
    { callId: 'z', name: 'ui_unknown', arguments: '{}' },
  ]) {
    const mapped = actionsForRealtimeTool(parseRealtimeToolCall(call))
    assert.ok(mapped.error, call.name)
    assert.equal(mapped.kind, 'error')
    assert.equal(mapped.actions[0].name, 'wait')
  }
})

test('realtimeTool marker survives action() copies and receipts are compact structured JSON', () => {
  const a = action({ name: 'click', x: 10, y: 20 })
  Object.defineProperty(a, realtimeTool, { value: { callId: 'c9', name: 'ui_click' }, enumerable: false })
  const copy = action(a)
  assert.equal(copy[realtimeTool].callId, 'c9')
  assert.equal(JSON.stringify(copy), '{"name":"click","x":10,"y":20}')

  const receipt = buildRealtimeToolReceipt({
    tool: { callId: 'c9', name: 'ui_click' },
    action: { name: 'click', x: 10, y: 20 },
    target: { id: 'c1', name: 'Save', role: 'Button', x: 5, y: 10, width: 30, height: 20 },
    visual: { pixels_changed: true, target: true, body: false, relevant: true },
    changed: true,
    screenEpoch: 'frame_12',
    elapsedMs: 321.6,
  })
  assert.deepEqual(receipt, {
    ok: true,
    tool: 'ui_click',
    call_id: 'c9',
    action: 'click',
    x: 10,
    y: 20,
    uia: { id: 'c1', name: 'Save', role: 'Button', x: 5, y: 10, width: 30, height: 20 },
    changed: true,
    visual: { pixels_changed: true, target: true, body: false, relevant: true },
    screen_epoch: 'frame_12',
    elapsed_ms: 322,
  })
})

test('parseRealtimeToolCall preserves the decision frame metadata', () => {
  const evidence = { marker: 'frame-evidence' }
  const parsed = parseRealtimeToolCall({
    callId: 'c10',
    name: 'ui_click',
    arguments: '{"x":1,"y":2}',
    screenEpoch: 'frame_3',
    decisionEvidence: evidence,
    decisionFrameNo: 3,
  })
  assert.equal(parsed.screenEpoch, 'frame_3')
  assert.equal(parsed.decisionEvidence, evidence)
  assert.equal(parsed.decisionFrameNo, 3)
})

test('realtimeStaleDecision rejects only a relevant visual change after the decision frame', () => {
  const tool = {
    screenEpoch: 'frame_3',
    decisionEvidence: { id: 'before' },
    compareAction: { name: 'click', x: 10, y: 20 },
  }
  const compare = (_a, b) => ({ relevant: Boolean(b.relevant), changed: Boolean(b.relevant), target: false, body: false })
  assert.equal(realtimeStaleDecision(tool, { currentEvidence: { relevant: true }, currentEpoch: 'frame_5', compare }).stale, true)
  // Same frame epoch is never stale, even if the evidence object differs.
  assert.equal(realtimeStaleDecision(tool, { currentEvidence: { relevant: true }, currentEpoch: 'frame_3', compare }).stale, false)
  // A new frame with no relevant change (JPEG noise, cursor) is not stale.
  assert.equal(realtimeStaleDecision(tool, { currentEvidence: { relevant: false }, currentEpoch: 'frame_5', compare }).stale, false)
  // Without decision evidence or comparator we cannot prove staleness.
  assert.equal(realtimeStaleDecision({ ...tool, decisionEvidence: null }, { currentEvidence: {}, currentEpoch: 'frame_5', compare }).stale, false)
  assert.equal(realtimeStaleDecision(tool, { currentEvidence: {}, currentEpoch: 'frame_5', compare: null }).stale, false)
})

test('stale receipts carry error, decision_epoch and stale fields', () => {
  const receipt = buildRealtimeToolReceipt({
    tool: { callId: 's1', name: 'ui_click', screenEpoch: 'frame_3' },
    error: 'stale_screen：画面在决策后发生了变化，动作未执行；请基于最新画面重新决策',
    stale: true,
    screenEpoch: 'frame_5',
    decisionEpoch: 'frame_3',
    elapsedMs: 4,
  })
  assert.equal(receipt.ok, false)
  assert.equal(receipt.stale, true)
  assert.equal(receipt.decision_epoch, 'frame_3')
  assert.equal(receipt.screen_epoch, 'frame_5')
  assert.match(receipt.error, /stale_screen/)
})

test('receipts include grounding metadata when UIA missed and grounding supplied the point', () => {
  const grounded = { model: 'qwen3-vl-plus', target: 'Save', role: null, x: 773, y: 738, latency_ms: 901 }
  const receipt = buildRealtimeToolReceipt({
    tool: { callId: 'g9', name: 'ui_click' },
    action: { name: 'click', x: 773, y: 738 },
    target: null,
    grounded,
    changed: false,
    screenEpoch: 'frame_5',
    decisionEpoch: 'frame_2',
    elapsedMs: 1020,
  })
  assert.equal(receipt.ok, true)
  assert.equal(receipt.uia, null)
  assert.deepEqual(receipt.grounded, grounded)
  assert.equal(receipt.x, 773)
  assert.equal(receipt.y, 738)
})
