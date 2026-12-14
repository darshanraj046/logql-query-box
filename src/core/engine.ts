import { chipText } from './chips'
import { compile, MAX_BRANCHES } from './compile'
import { activeValues, appendTerm, clearField, editSpans, facetEdit, quoteValue, stackQuery, termText } from './edit'
import { parse } from './parse'
import { isRiskyRegex, reEsc, regexError, toJsRegex } from './regex'
import { defaultSchema, resolveSchema, type ResolvedSchema, type Schema } from './schema'
import { innerQuotes, suggest, tokenAtCaret, type KnownValues } from './suggest'
import { tokenize, eqTerm } from './tokenize'
import { activeTree, condProblem, evaluate, expandGroups, hasRiskyRegex, isNegative, problems, toFilter, valOf } from './tree'
import type { Analysis, CompileResult, Cond, FieldValues, LogRecord, ParseResult, QueryNode, Span, SuggestExtras, SuggestionList, UnknownValue, ValuePart } from './types'

export interface EngineOptions {
  schema?: Schema
  values?: FieldValues
  matchCase?: boolean
  maxBranches?: number
  baseSelector?: Record<string, string>
}

export interface Engine {
  schema: ResolvedSchema
  parse(query: string): ParseResult
  analyze(query: string): Analysis
  validate(query: string): string
  compile(tree: QueryNode | null): CompileResult
  evaluate(tree: QueryNode | null, record: LogRecord): boolean
  activeTree(node: QueryNode): QueryNode | null
  chipText(node: QueryNode): string
  isNegative(node: QueryNode): boolean
  highlightPattern(tree: QueryNode | null): RegExp | null
  suggest(query: string, caret: number, extras?: SuggestExtras): SuggestionList
  tokenAt(query: string, caret: number): string
  removeNode(query: string, node: QueryNode): string
  appendTerm(query: string, field: string, values: string[], negative?: boolean): string
  toggleValue(query: string, field: string, value: string, negative?: boolean): string
  clearField(query: string, field: string): string
  combine(query: string): string
  stack(query: string): string
  replaceValue(query: string, field: string, from: string, to: string, negative?: boolean): string
  activeValues(query: string, field: string, negative?: boolean): Set<string>
}

const NO_LOGQL: CompileResult = { branches: [], tooMany: false, count: 0 }

function indexValues(values: FieldValues = {}): KnownValues {
  const known: KnownValues = new Map()
  for (const [field, list] of Object.entries(values)) {
    const entries = new Map<string, number | undefined>()
    for (const item of list) {
      if (typeof item === 'string') entries.set(item, undefined)
      else entries.set(item.value, item.count)
    }
    known.set(field, entries)
  }
  return known
}

export function createEngine(options: EngineOptions = {}): Engine {
  const schema = resolveSchema(options.schema ?? defaultSchema, options.baseSelector)
  const known = indexValues(options.values)
  const matchCase = !!options.matchCase
  const maxBranches = options.maxBranches ?? MAX_BRANCHES
  const parseQuery = (q: string) => parse(q, schema, known)
  const compileTree = (tree: QueryNode | null) => compile(tree, schema, matchCase, maxBranches)
  const activeExpanded = (node: QueryNode) => {
    const tree = activeTree(node)
    return tree && expandGroups(tree, schema)
  }

  const toggleValue = (query: string, field: string, value: string, negative = false) => {
    let q = query
    if (activeValues(parseQuery(q), field, !negative).has(value)) q = facetEdit(q, parseQuery(q), schema, field, value, !negative)
    return facetEdit(q, parseQuery(q), schema, field, value, negative)
  }

  return {
    schema,
    parse: parseQuery,
    compile: compileTree,
    activeTree: activeExpanded,
    chipText: (node) => chipText(node, schema),
    isNegative,
    analyze(query) {
      const parsed = parseQuery(query)
      const blocked = (error: string, errorAt?: Span, fix?: string, fixLabel?: string): Analysis => ({ query, parsed, error, errorAt, fix, fixLabel, tree: null, logql: NO_LOGQL, filter: null, riskyRegex: false, unknownValues: [] })
      const loose = innerQuotes(query, schema)
      if (loose) return blocked('Quotes inside your text need a backslash: \\"', [loose.at, loose.at + 1], loose.fix, 'Treat them as text')
      if (parsed.error) {
        const at = parsed.errorAt?.[0]
        const before = at === undefined ? '' : query.slice(0, at).trimEnd()
        if (at !== undefined && query.slice(at) === '"' && before.endsWith('"')) return { ...blocked('Extra " at the end', parsed.errorAt, before, 'Remove it'), otherFix: { fix: `${before.slice(0, -1)}\\""`, label: 'Keep it as text' } }
        return blocked(parsed.error, parsed.errorAt)
      }
      const firstBad = (n: QueryNode): Cond | null => (n.type === 'cond' ? (condProblem(n) ? n : null) : n.children.reduce<Cond | null>((hit, c) => hit ?? firstBad(c), null))
      const n = problems(parsed.root as QueryNode).length ? firstBad(parsed.root as QueryNode) : null
      if (n) {
        const pattern = valOf(n)
        const bad = regexError(pattern) as NonNullable<ReturnType<typeof regexError>>
        const [s, e] = (n.spans as Span[])[0]
        const raw = pattern.replace(/\//g, '\\/')
        const from = query.lastIndexOf(raw, e - raw.length)
        const shift = pattern.slice(0, bad.at).split('/').length - 1
        const at = from >= s ? from + bad.at + shift : s
        const width = Math.max(1, Math.min(pattern.length - bad.at, /^\\./.test(pattern.slice(bad.at)) ? 2 : 1))
        return blocked(`In /${raw}/, ${bad.reason} (character ${bad.at + shift + 1}).`, [at, Math.min(at + width, from >= s ? from + raw.length : e)])
      }
      if (schema.operator === '=') {
        const toks = tokenize(query, schema).toks.filter((t) => t.t !== 'skip')
        for (let k = 0; k < toks.length - 1; k++) {
          const t = toks[k]
          const next = toks[k + 1]
          if (t.t !== 'term' || t.field || t.neg || t.kind !== 'word' || next.t !== 'term' || next.field || next.neg) continue
          const name = (t.value as string).replace(/,+$/, '')
          const field = schema.alias.get(name.toLowerCase())
          if (!field || field === schema.lineField) continue
          const f = schema.fields.get(field)
          const word = String(next.value ?? next.parts?.[0]?.v ?? '').replace(/,+$/, '').toLowerCase()
          const names = [...(f?.values ?? []), ...(known.get(field)?.keys() ?? []), ...(f?.synonyms.keys() ?? []), ...(f?.groups.keys() ?? [])].map((v) => v.toLowerCase())
          if (!(t.value as string).endsWith(',') && names.length && !names.includes(word)) continue
          const fix = `${query.slice(0, t.s)}${name} = ${query.slice(next.s)}`
          return blocked(`“${name}” is a field, so it needs an operator, like ${name} = ${query.slice(next.s, next.e).replace(/,+$/, '')}. Without one this searches the log text for the word. To search for the word itself, write "${name}".`, [t.s, t.s + name.length], fix)
        }
        const names = [...schema.fields.values()].map((f) => f.primary)
        for (let k = 0; k < toks.length - 1; k++) {
          const t = toks[k]
          const next = toks[k + 1]
          if (t.t !== 'term' || t.field || t.neg || t.kind !== 'word' || next.t !== 'term' || next.field || next.neg || next.kind !== 'word') continue
          const name = String(t.value)
          if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) || schema.alias.has(name.toLowerCase()) || !/^(?:!=|!~|=~|=)/.test(String(next.value))) continue
          return blocked(`“${name}” is not a field. Use ${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}. To search the log text for “${name}”, write it in quotes.`, [t.s, next.e])
        }
      }
      const tree = activeExpanded(parsed.root as QueryNode)
      const logql = compileTree(tree)
      const error = logql.tooMany
        ? `This filter expands into ${logql.count} OR branches. Use comma lists such as level:error,warn to stay under ${maxBranches}.`
        : null
      const unknownValues: UnknownValue[] = []
      for (const n of parsed.children) {
        if (n.type !== 'cond') continue
        const f = schema.fields.get(n.field)
        const names = [...new Set([...(f?.values ?? []), ...(known.get(n.field)?.keys() ?? [])])]
        if (!f || !names.length || n.field === schema.lineField) continue
        if (!n.parts) {
          const v = valOf(n)
          if ((n.op !== 'regex' && n.op !== 'not_regex') || isRiskyRegex(v)) continue
          const re = toJsRegex(v, false, !n.anywhere)
          if (names.some((name) => re.test(name))) continue
          const lit = v.replace(/^\^/, '').replace(/\$$/, '').toLowerCase()
          const matches = /^[\w.-]+$/.test(lit) ? names.filter((name) => name.toLowerCase().includes(lit)).slice(0, 3) : []
          unknownValues.push({ field: n.field, value: v, negative: isNegative(n), matches, regex: true })
          continue
        }
        for (const p of n.parts) {
          const low = p.v.toLowerCase()
          if (p.wild || !low || f.groups.has(low) || names.some((v) => v.toLowerCase() === low)) continue
          unknownValues.push({ field: n.field, value: p.v, negative: isNegative(n), matches: names.filter((v) => v.toLowerCase().includes(low)).slice(0, 3) })
        }
      }
      let freeText: Analysis['freeText']
      if (schema.operator === '=' && !schema.freeText) {
        const t = tokenize(query, schema).toks.find((x) => x.t === 'term' && !x.field && !x.neg && !(x.kind === 'word' && schema.alias.has(String(x.value).toLowerCase())))
        const line = schema.fields.get(schema.lineField)?.primary
        if (t && line) {
          const raw = query.slice(t.s, t.e)
          freeText = { value: raw, fix: `${query.slice(0, t.s)}${line} contains ${raw}${query.slice(t.e)}` }
        }
      }
      return { query, parsed, error, tree, logql, filter: tree ? toFilter(tree) : null, riskyRegex: !!tree && hasRiskyRegex(tree), unknownValues, freeText }
    },
    validate(query) {
      const parsed = parseQuery(query)
      if (parsed.error) return `This filter is not valid: ${parsed.error}`
      return problems(parsed.root as QueryNode).length ? 'A regular expression in this filter is not valid for Loki.' : ''
    },
    evaluate: (tree, record) => (tree ? evaluate(tree, record, schema, matchCase) : true),
    highlightPattern(tree) {
      const sources: { s: string; ci: boolean }[] = []
      const walk = (n: QueryNode): void => {
        if (n.type === 'group') return n.children.forEach(walk)
        if (n.field !== schema.lineField) return
        if (n.op === 'contains') sources.push({ s: reEsc(valOf(n)), ci: !matchCase })
        else if (n.op === 'eq') sources.push({ s: `^${reEsc(valOf(n))}$`, ci: !matchCase })
        else if (n.op === 'regex' && !isRiskyRegex(valOf(n))) {
          const re = toJsRegex(valOf(n), false, false)
          sources.push({ s: re.source, ci: !matchCase || re.flags.includes('i') })
        }
      }
      if (tree) walk(tree)
      if (!sources.length) return null
      try {
        if (sources.some((x) => x.ci !== sources[0].ci)) {
          try {
            return new RegExp(sources.map((x) => (x.ci ? `(?i:${x.s})` : x.s)).join('|'), 'gu')
          } catch {
            return new RegExp(sources.map((x) => x.s).join('|'), 'giu')
          }
        }
        return new RegExp(sources.map((x) => x.s).join('|'), sources[0].ci ? 'giu' : 'gu')
      } catch {
        return null
      }
    },
    suggest: (query, caret, extras) => suggest(query, caret, schema, known, extras),
    tokenAt: (query, caret) => tokenAtCaret(query, caret, schema).text,
    removeNode: (query, node) => editSpans(query, node.spans as Span[], '', schema),
    appendTerm: (query, field, values, negative = false) =>
      appendTerm(query, termText(schema, field, values.map((v) => ({ v, wild: false })), negative), schema),
    toggleValue,
    clearField: (query, field) => clearField(query, parseQuery(query), schema, field),
    combine(query) {
      let q = query
      if (schema.operator === '=') {
        const toks = tokenize(q, schema).toks.filter((t) => t.t !== 'skip')
        const joins: [number, number, string][] = []
        toks.forEach((t, i) => {
          if (t.t !== 'term' || !t.field || t.field === schema.lineField || !t.parts?.length || (joins.length && t.s < joins[joins.length - 1][1])) return
          const op = /[A-Za-z_][A-Za-z0-9_.]*\s*(!=|=)\s*/y
          op.lastIndex = q[t.s] === '-' ? t.s + 1 : t.s
          if (!op.test(q)) return
          const f = schema.fields.get(t.field)
          const names = [...new Set([...(f?.values ?? []), ...(known.get(t.field)?.keys() ?? [])])].filter((v) => v.includes(' '))
          if (!names.length) return
          const last = t.parts[t.parts.length - 1]
          const comma = q[t.e - 1] === ','
          const words: string[] = comma ? [] : [last.v]
          let start = comma ? -1 : t.e - last.v.length
          if (!comma && (last.wild || q.slice(start, t.e) !== last.v)) return
          let best: [number, string] | null = null
          for (let k = i + 1; k < toks.length; k++) {
            const w = toks[k]
            if (w.t !== 'term' || w.field || w.kind !== 'word' || !/^[ \t]+$/.test(q.slice(k === i + 1 ? t.e : toks[k - 1].e, w.s))) break
            if (start < 0) start = w.s
            const text = (w.value as string).replace(/,$/, '')
            words.push(text)
            const name = names.find((n) => n.toLowerCase() === words.join(' ').toLowerCase())
            if (name) best = [w.s + text.length, name]
            if ((w.value as string).endsWith(',')) break
          }
          if (best) joins.push([start, best[0], best[1]])
        })
        for (const [a, b, name] of joins.reverse()) q = q.slice(0, a) + quoteValue(name) + q.slice(b)
      }
      for (let pass = 0; pass < 50; pass++) {
        const parsed = parseQuery(q)
        const node = parsed.error ? undefined : (parsed.children.find((n) => n.type === 'cond' && !!n.parts && (n.spans as Span[]).length > 1) as Cond | undefined)
        if (!node) break
        q = editSpans(q, node.spans as Span[], termText(schema, node.field, node.parts as ValuePart[], isNegative(node)), schema)
      }
      let out = ''
      let last = 0
      for (const t of tokenize(q, schema).toks) {
        if (t.t !== 'term' || !t.field) continue
        const op = eqTerm()
        op.lastIndex = q[t.s] === '-' ? t.s + 1 : t.s
        const m = op.exec(q)
        if (!m) continue
        const values = t.parts && schema.operator === '=' ? t.parts.map((p) => (p.wild ? p.v : quoteValue(p.v))).join(', ') : q.slice(m.index + m[0].length, t.e)
        const text = `${m[1]} ${m[2].trim()} ${values}`
        if (text === q.slice(m.index, t.e)) continue
        out += q.slice(last, m.index) + text
        last = t.e
      }
      return out + q.slice(last)
    },
    stack: (query) => stackQuery(query, schema),
    replaceValue(query, field, from, to, negative = false) {
      const parsed = parseQuery(query)
      const node = parsed.error ? undefined : (parsed.children.find((n) => n.type === 'cond' && n.field === field && isNegative(n) === negative && (n.parts ? n.parts.some((p) => p.v === from) : valOf(n) === from)) as Cond | undefined)
      if (!node) return query
      if (!node.parts) return editSpans(query, node.spans as Span[], termText(schema, field, [{ v: to, wild: to.includes('*') }], negative), schema)
      const parts = (node.parts as ValuePart[]).map((p) => (p.v === from ? { v: to, wild: to.includes('*') } : p))
      return editSpans(query, node.spans as Span[], termText(schema, field, parts, negative), schema)
    },
    activeValues: (query, field, negative = false) => activeValues(parseQuery(query), field, negative)
  }
}
