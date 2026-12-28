// Vision grounding fallback for realtime `ui_click(target=...)` calls that do
// not match a visible Windows UIA control. Works with any OpenAI-compatible
// vision Chat Completions endpoint (DashScope qwen3-vl-plus, vLLM, SGLang,
// Ollama, ...). The model receives the current ROI screenshot and must return
// {"x": int, "y": int} in 0-1000 coordinates relative to that screenshot.

export const DEFAULT_GROUNDING_MODEL = 'qwen3-vl-plus'
export const DEFAULT_GROUNDING_TIMEOUT_MS = 8000

export function createGroundingStats() {
  return { attempts: 0, succeeded: 0, failed: 0, skipped: 0, totalLatencyMs: 0, last: null }
}

// Record one UIA-miss outcome. `skipped` means grounding was off/unconfigured
// and no endpoint call was made; it is counted separately and does not lower
// the success rate of actual grounding attempts.
export function recordGrounding(stats, outcome = {}) {
  if (!stats || typeof stats !== 'object') return stats
  if (outcome.skipped) {
    stats.skipped = (stats.skipped ?? 0) + 1
    return stats
  }
  const ok = outcome.ok === true
  const latencyMs = Math.max(0, Math.round(Number(outcome.latencyMs ?? outcome.latency_ms ?? 0) || 0))
  stats.attempts = (stats.attempts ?? 0) + 1
  if (ok) stats.succeeded = (stats.succeeded ?? 0) + 1
  else stats.failed = (stats.failed ?? 0) + 1
  stats.totalLatencyMs = (stats.totalLatencyMs ?? 0) + latencyMs
  stats.last = {
    ok,
    target: outcome.target ?? null,
    role: outcome.role ?? null,
    model: outcome.model ?? null,
    x: ok ? (outcome.x ?? null) : null,
    y: ok ? (outcome.y ?? null) : null,
    latencyMs,
    error: ok ? null : String(outcome.error ?? 'grounding failed').slice(0, 200),
    at: new Date(outcome.at ?? Date.now()).toISOString(),
  }
  return stats
}

export function formatGroundingStats(stats, english = false) {
  const attempts = Number(stats?.attempts) || 0
  const succeeded = Number(stats?.succeeded) || 0
  const failed = Number(stats?.failed) || 0
  const skipped = Number(stats?.skipped) || 0
  const total = Number(stats?.totalLatencyMs) || 0
  const last = stats?.last ?? null
  if (!attempts && !skipped) {
    return english ? 'No grounding attempts yet this run.' : '本次运行尚无 grounding 记录。'
  }
  const lines = []
  if (!attempts) {
    lines.push(
      english
        ? `No grounding attempts yet this run (skipped ${skipped} UIA misses because it is off/unconfigured).`
        : `本次运行尚无 grounding 尝试（已跳过 ${skipped} 次 UIA 未命中：grounding 关闭或未配置）。`,
    )
  } else {
    const rate = Math.round((succeeded / attempts) * 100)
    const avg = Math.round(total / attempts)
    lines.push(
      english
        ? `This run: ${succeeded}/${attempts} successful (${rate}%), avg ${avg} ms${failed ? `, failed ${failed}` : ''}${skipped ? `, skipped ${skipped}` : ''}.`
        : `本次运行：成功 ${succeeded}/${attempts}（${rate}%），平均 ${avg} ms${failed ? `，失败 ${failed}` : ''}${skipped ? `，跳过 ${skipped}` : ''}。`,
    )
  }
  if (last) {
    const result = last.ok
      ? english
        ? `success · ${last.latencyMs} ms · ${last.target} → (${last.x}, ${last.y})`
        : `成功 · ${last.latencyMs} ms · ${last.target} → (${last.x}, ${last.y})`
      : english
        ? `failed · ${last.latencyMs} ms · ${last.target}${last.error ? ' · ' + last.error : ''}`
        : `失败 · ${last.latencyMs} ms · ${last.target}${last.error ? ' · ' + last.error : ''}`
    lines.push((english ? 'Last: ' : '最近：') + result)
  }
  return lines.join(english ? ' ' : ' ')
}

export function buildGroundingRequest({ model = DEFAULT_GROUNDING_MODEL, image, target, role = null } = {}) {
  if (typeof image !== 'string' || !image) throw Error('grounding 缺少截图')
  if (typeof target !== 'string' || !target.trim()) throw Error('grounding 缺少目标描述')
  const label = target.trim()
  const roleText = role ? ` (UI role: ${role})` : ''
  const prompt =
    `Locate the UI control "${label}"${roleText} in this screenshot. Return ONLY a strict JSON object ` +
    '{"x": integer, "y": integer} with the clickable centre point in 0-1000 coordinates relative to the whole image ' +
    '(top-left 0,0; bottom-right 1000,1000). No markdown, no explanation.'
  return {
    model,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: image } },
        ],
      },
    ],
    temperature: 0,
    max_tokens: 80,
  }
}

function pointFromValue(value) {
  if (Array.isArray(value)) {
    if (value.length === 4 && value.every((v) => Number.isFinite(Number(v)))) {
      return { x: (Number(value[0]) + Number(value[2])) / 2, y: (Number(value[1]) + Number(value[3])) / 2 }
    }
    if (value.length >= 2 && value.slice(0, 2).every((v) => Number.isFinite(Number(v)))) {
      return { x: Number(value[0]), y: Number(value[1]) }
    }
    return null
  }
  if (!value || typeof value !== 'object') return null
  if (Number.isFinite(Number(value.x)) && Number.isFinite(Number(value.y)))
    return { x: Number(value.x), y: Number(value.y) }
  for (const key of ['point', 'center', 'centre', 'position', 'coords', 'coordinates', 'bbox', 'box']) {
    if (value[key] !== undefined) {
      const found = pointFromValue(value[key])
      if (found) return found
    }
  }
  return null
}

function balancedJsonSlices(text) {
  const slices = []
  for (let start = 0; start < text.length; start++) {
    const open = text[start]
    if (open !== '{' && open !== '[') continue
    const close = open === '{' ? '}' : ']'
    let depth = 0
    let quoted = false
    let escaped = false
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
      if (c === open) depth++
      else if (c === close && --depth === 0) {
        slices.push(text.slice(start, i + 1))
        start = i
        break
      }
    }
  }
  return slices
}

// Parse a point from a model reply that may be clean JSON, fenced JSON, or have
// prose around it. Accepts {x,y}, [x,y], {point:[x,y]}, or a four-value bbox.
export function parseGroundingPoint(text) {
  if (typeof text !== 'string' || !text.trim()) throw Error('grounding 返回为空')
  const source = text.replace(/```(?:json)?/gi, '').trim()
  let lastError = null
  for (const slice of balancedJsonSlices(source)) {
    try {
      const value = JSON.parse(slice)
      const found = pointFromValue(value)
      if (!found) continue
      const x = Math.round(found.x)
      const y = Math.round(found.y)
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1000 || y < 0 || y > 1000) {
        lastError = Error(`grounding 坐标超出 0-1000：(${found.x}, ${found.y})`)
        continue
      }
      return { x, y }
    } catch (error) {
      lastError = error
    }
  }
  // qwen3-vl-plus occasionally omits the "y" key: {"x": 694, 738}. Accept the
  // obvious two-coordinate reading before giving up; still enforce 0-1000.
  const xy = source.match(/["']?x["']?\s*[:=]\s*(-?\d+(?:\.\d+)?)[^\d-]+(-?\d+(?:\.\d+)?)/i)
  if (xy) {
    const x = Math.round(Number(xy[1]))
    const y = Math.round(Number(xy[2]))
    if (x >= 0 && x <= 1000 && y >= 0 && y <= 1000) return { x, y }
  }
  const bare = [...source.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]))
  if (bare.length === 2 && bare.every((n) => n >= 0 && n <= 1000))
    return { x: Math.round(bare[0]), y: Math.round(bare[1]) }
  throw lastError ?? Error('grounding 返回中没有合法的 {x,y}')
}

export async function groundTarget({
  url,
  model = DEFAULT_GROUNDING_MODEL,
  apiKey = '',
  image,
  target,
  role = null,
  timeoutMs = DEFAULT_GROUNDING_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  if (typeof url !== 'string' || !url.trim()) throw Error('grounding 未配置 endpoint（SKYDIVE_GROUNDING_URL）')
  if (typeof fetchImpl !== 'function') throw Error('grounding 缺少 fetch 实现')
  const base = url.trim().replace(/\/+$/, '')
  const endpoint = base.endsWith('/chat/completions') ? base : base + '/chat/completions'
  const body = buildGroundingRequest({ model, image, target, role })
  const controller = new AbortController()
  let timedOut = false
  const timeout = Math.max(500, Math.min(30000, Number(timeoutMs) || DEFAULT_GROUNDING_TIMEOUT_MS))
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeout)
  const onAbort = () => controller.abort(signal.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const started = Date.now()
  try {
    const headers = { 'Content-Type': 'application/json' }
    if (apiKey) headers.Authorization = 'Bearer ' + apiKey
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!response.ok) {
      let detail = ''
      try {
        detail = (await response.text()).slice(0, 240)
      } catch {}
      throw Error(`grounding HTTP ${response.status}${detail ? ': ' + detail : ''}`)
    }
    const payload = await response.json()
    const content = payload?.choices?.[0]?.message?.content
    const text = Array.isArray(content)
      ? content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('')
      : typeof content === 'string'
        ? content
        : ''
    let point
    try {
      point = parseGroundingPoint(text)
    } catch (error) {
      throw Error('grounding 返回无法解析：' + text.slice(0, 200) + '（' + error.message + '）')
    }
    return { x: point.x, y: point.y, model, latencyMs: Date.now() - started }
  } catch (error) {
    if (timedOut) throw Error(`grounding 超时（${timeout}ms）`)
    if (signal?.aborted) throw signal.reason ?? error
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
