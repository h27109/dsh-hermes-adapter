const MAX_ANSWER_LENGTH = 1024 * 1024

function invalid(message) {
  return Object.assign(new Error(message), { status: 400, rpcCode: -32602 })
}

/** Hermes displays strings only. Keep labels and skip choices in a private map. */
export function clarificationQuestions(questions) {
  if (!Array.isArray(questions) || !questions.length) return
  const result = new Map()
  for (const item of questions) {
    if (!item || typeof item.id !== 'string' || !item.id || result.has(item.id)
      || typeof item.question !== 'string' || !item.question.trim()
      || (item.options !== undefined && !Array.isArray(item.options))
      || (item.intent && item.intent.kind !== 'plan-review')) return
    const options = new Map()
    const labels = new Set()
    for (const option of item.options ?? []) {
      if (typeof option?.label !== 'string' || !option.label.trim() || labels.has(option.label)) return
      labels.add(option.label)
      const base = typeof option.description === 'string' && option.description.trim() ? `${option.label} — ${option.description}` : option.label
      options.set(uniqueDisplay(base, options), option.label)
    }
    const multiSelect = item.multiSelect === true && options.size > 0
    const skip = uniqueDisplay(multiSelect ? 'Skip this question (select alone)' : 'Skip this question', options)
    options.set(skip, null)
    result.set(item.id, {
      wire: { qid: item.id, question: [item.header, item.question, item.detail].filter(Boolean).join('\n\n'),
        choices: [...options.keys()], multi_select: multiSelect },
      options,
      multiSelect,
    })
  }
  return result
}

function uniqueDisplay(base, options) {
  let display = base
  for (let number = 2; options.has(display); number++) display = `${base} (${number})`
  return display
}

export function parseClarificationAnswer(id, question, answer) {
  if (typeof answer !== 'string' || answer.length > MAX_ANSWER_LENGTH) throw invalid('Invalid clarification answer')
  if (!answer.trim()) return { id, selected: [] }
  let choices
  if (question.multiSelect) {
    try { choices = JSON.parse(answer) } catch { /* Typed replies are sent as plain text. */ }
  } else if (question.options.has(answer)) {
    choices = [answer]
  }
  if (Array.isArray(choices)) {
    if (new Set(choices).size !== choices.length || choices.some(choice => !question.options.has(choice))) {
      throw invalid('Invalid clarification selections')
    }
    const selected = choices.map(choice => question.options.get(choice))
    if (selected.includes(null) && selected.length > 1) throw invalid('Choose Skip by itself')
    return { id, selected: selected.filter(label => label !== null) }
  }
  return { id, selected: [], custom: answer }
}

export function continuedQuestions(values) {
  const queued = new Set()
  const inbox = values?.inbox
  for (const entry of [...(inbox?.['next-step'] ?? []), ...(inbox?.['next-turn'] ?? [])]) {
    if (entry?.source?.kind === 'user-question-reply') queued.add(entry.source.callId)
  }
  return (values?.userQuestions?.active ?? []).filter(row => row.state === 'continued' && !queued.has(row.callId))
}
