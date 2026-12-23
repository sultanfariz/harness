const STOPPED = 'Request stopped by usage-credit-guard.'

function stopped(e, reason = 'Approval was not granted') {
  return {
    turnId: e.turnId,
    index: e.index,
    answer: `${STOPPED} ${reason}.`,
    toolUses: [],
    stopReason: null,
    usage: null,
  }
}

function usageWindows(rateLimits, observedResets) {
  const kinds = ['five_hour', 'seven_day']
  if (!Array.isArray(rateLimits) || !rateLimits.some(limit => kinds.includes(limit?.kind))) return []
  const now = Date.now()
  return kinds.map(kind => {
    const limit = rateLimits.find(item => item?.kind === kind)
    if (limit) {
      const deadline = typeof limit.resetsAt === 'string' ? Date.parse(limit.resetsAt) : NaN
      const previous = observedResets.get(kind)
      if (Number.isFinite(limit.percentUsed) && limit.percentUsed >= 0 && Number.isFinite(deadline)) {
        if (!previous || deadline > previous.deadline) {
          observedResets.set(kind, { deadline, refreshed: false })
        } else if (deadline < previous.deadline) {
          return undefined
        }
      } else if (previous) {
        previous.refreshed = true
      }
      return { ...limit, reset: false }
    }
    const previous = observedResets.get(kind)
    // Claude drops expired windows; allow one request to obtain the new reading.
    if (previous && previous.deadline <= now && !previous.refreshed) {
      return { kind, percentUsed: 0, reset: true }
    }
    return undefined
  })
}

function consumeResets(usage, observedResets) {
  for (const kind of usage.resetKinds ?? []) {
    const previous = observedResets.get(kind)
    if (previous) previous.refreshed = true
  }
}

async function isDeepSeek($) {
  try {
    const endpoint = new URL(await $.env.get('ANTHROPIC_BASE_URL'))
    return endpoint.protocol === 'https:' && endpoint.hostname === 'api.deepseek.com'
  } catch {
    return false
  }
}

async function checkUsage($, observedResets) {
  if (await isDeepSeek($)) return { blocked: false }
  const usage = await $.session.usage()
  const limits = usage?.rateLimits
  if (!Array.isArray(limits)) return { blocked: true, reason: 'Usage data is unavailable' }

  const [fiveHour, sevenDay] = usageWindows(limits, observedResets)
  const resetKinds = [fiveHour, sevenDay].filter(limit => limit?.reset).map(limit => limit.kind)
  const known = [fiveHour?.percentUsed, sevenDay?.percentUsed]
  if (known.some(value => !Number.isFinite(value) || value < 0)) {
    return { blocked: true, reason: resetReason('Five-hour or seven-day usage data is missing or invalid', [fiveHour, sevenDay]), resetKinds }
  }

  const exhausted = []
  if (fiveHour.percentUsed >= 100) exhausted.push('five-hour')
  if (sevenDay.percentUsed >= 100) exhausted.push('seven-day')
  if (exhausted.length) {
    return { blocked: true, reason: resetReason(`${exhausted.join(' and ')} usage is at or above 100%`, [fiveHour, sevenDay].filter(limit => limit.percentUsed >= 100)), resetKinds }
  }
  // Reserve before returning across an await so concurrent requests cannot reuse it.
  consumeResets({ resetKinds }, observedResets)
  return { blocked: false }
}

function resetReason(reason, relevant) {
  const resetTimes = relevant
    .map(limit => {
      if (typeof limit?.resetsAt !== 'string') return undefined
      const time = Date.parse(limit.resetsAt)
      if (!Number.isFinite(time)) return undefined
      const name = limit.kind === 'five_hour' ? 'five-hour' : 'seven-day'
      return `${name} resets ${new Date(time).toISOString()}`
    })
    .filter(Boolean)
  return resetTimes.length ? `${reason}; ${resetTimes.join('; ')}` : reason
}

function usageStatus(rateLimits, observedResets, context, contextOnly) {
  const [fiveHour, sevenDay] = usageWindows(rateLimits, observedResets)
  const five = fiveHour?.percentUsed
  const seven = sevenDay?.percentUsed
  const display = limit => limit?.reset ? 'reset' : Number.isFinite(limit?.percentUsed) && limit.percentUsed >= 0 ? `${limit.percentUsed}%` : '?'
  const approvalRequired = !Number.isFinite(five) || five < 0 || !Number.isFinite(seven) || seven < 0 || five >= 100 || seven >= 100
  const tokens = Number.isSafeInteger(context?.tokens) && context.tokens >= 0 ? context.tokens.toLocaleString('en-US') : '?'
  const contextText = `context: ${context?.estimated && tokens !== '?' ? '~' : ''}${tokens} tokens`
  if (contextOnly) return `Context usage · ${contextText}`
  return `Guard active · 5h: ${display(fiveHour)} · weekly: ${display(sevenDay)} · ${contextText}${approvalRequired ? ' · approval required' : ''}`
}

async function showUsageStatus($, rateLimits, observedResets, context) {
  const contextOnly = await isDeepSeek($)
  if (contextOnly && !(Number.isSafeInteger(context?.tokens) && context.tokens >= 0)) {
    try {
      const usage = await $.session.usage({ breakdown: 'summary' })
      context = { tokens: usage?.context?.breakdown?.totalTokens, estimated: true }
    } catch {
      // Keep an unknown count when even the local estimate is unavailable.
    }
  }
  try {
    const result = $.ui.status(usageStatus(rateLimits, observedResets, context, contextOnly))
    if (result && typeof result.catch === 'function') result.catch(() => {})
  } catch {
    // Display failures must not affect session lifecycle or request gates.
  }
}

async function refreshUsageStatus($, observedResets, context) {
  try {
    const usage = await $.session.usage()
    await showUsageStatus($, usage?.rateLimits, observedResets, context ?? usage?.context)
  } catch {
    await showUsageStatus($, undefined, observedResets, context)
  }
}

async function allowBlocked($, reason, description, scope) {
  const option = scope === 'prompt' ? 'Allow this prompt' : 'Allow this request'
  const subject = scope === 'prompt' ? "this prompt's requests" : 'this request'
  const unit = scope === 'prompt' ? 'prompt' : 'request'
  try {
    const answer = await $.ui.ask(
      `Usage credit guard: ${reason}. This ${unit} may use paid usage credits. Allow ${subject} for ${description}?`,
      ['Stop', option],
    )
    return answer === option
  } catch {
    return false
  }
}

export function register(on) {
  const observedResets = new Map()
  const approvedTurns = new Set()
  let activeMainTurnId = null
  const isActiveTurnApproved = () => activeMainTurnId !== null && approvedTurns.has(activeMainTurnId)

  on('session.end', ($, e, next) => {
    observedResets.clear()
    approvedTurns.clear()
    activeMainTurnId = null
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) activeMainTurnId = e.turnId
    else if (isActiveTurnApproved()) approvedTurns.add(e.turnId)
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    approvedTurns.delete(e.turnId)
    if (e.agentId === undefined && activeMainTurnId === e.turnId) activeMainTurnId = null
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    await refreshUsageStatus($, observedResets)
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    await showUsageStatus($, e.rateLimits, observedResets, e.context)
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (!e.agentId && e.trigger !== 'precompute' && !result.skip) {
      // The usage snapshot can still describe the old window while compaction returns.
      await refreshUsageStatus($, observedResets, { tokens: result.tokensAfter })
    }
    return result
  })

  on('turn.step', async function* ($, e, next) {
    if (approvedTurns.has(e.turnId) || (e.agentId !== undefined && isActiveTurnApproved())) {
      approvedTurns.add(e.turnId)
      return yield* next(e)
    }

    let usage
    try {
      usage = await checkUsage($, observedResets)
    } catch {
      usage = { blocked: true, reason: 'Usage data could not be read' }
    }

    if (usage.blocked && !(await allowBlocked($, usage.reason, e.model, 'prompt'))) {
      return stopped(e, usage.reason)
    }
    if (usage.blocked) {
      approvedTurns.add(e.turnId)
      if (e.agentId === undefined) activeMainTurnId = e.turnId
    }
    consumeResets(usage, observedResets)
    return yield* next(e)
  }).catch(async function* ($, e, next) {
    return stopped(e, 'The guard failed and did not approve the request')
  })

  // These are separate paid-request APIs exposed to mods, outside turn.step.
  on('model.complete', ($, e, next) => guardModelApi($, e, next, observedResets, isActiveTurnApproved)).catch(refuseModelApiFailure)
  on('model.fork', ($, e, next) => guardModelApi($, e, next, observedResets, isActiveTurnApproved)).catch(refuseModelApiFailure)
  on('model.classify', ($, e, next) => guardModelApi($, e, next, observedResets, isActiveTurnApproved)).catch(refuseModelApiFailure)
}

async function guardModelApi($, e, next, observedResets, isTurnApproved) {
  if (isTurnApproved()) return next(e)
  let usage
  try {
    usage = await checkUsage($, observedResets)
  } catch {
    usage = { blocked: true, reason: 'Usage data could not be read' }
  }
  const description = e.model ? e.model : 'model API call'
  if (usage.blocked && !(await allowBlocked($, usage.reason, description, 'request'))) {
    return { deny: `Request stopped by usage-credit-guard: ${usage.reason}.` }
  }
  consumeResets(usage, observedResets)
  return next(e)
}

async function refuseModelApiFailure($, e, next) {
  return { deny: 'Request stopped by usage-credit-guard because its guard failed.' }
}
