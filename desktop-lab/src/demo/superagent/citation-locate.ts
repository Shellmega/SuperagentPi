/**
 * S7: turn the citations in a sealed Act result into per-quote locations inside the
 * material that was submitted for that item.
 *
 * The result Markdown is evidence and must never be rewritten. This module only
 * derives display metadata from it. A quote is searched on the physical line the
 * result names, never in the whole document: the same sentence may occur on several
 * lines, and a table/row may cite two different fragments from one line.
 */

export interface ParsedCitation {
  /** Stable body-order id. */
  id: string
  /** 1-based line number printed by the result. */
  line: number
  /** Quote exactly as printed between the citation brackets, trimmed. */
  quote: string
  /** Character offset of the match in the result body (display only). */
  bodyIndex: number
}

export type LocateReason = 'located' | 'empty' | 'range' | 'not-on-line' | 'unverified'

export interface LocatedCitation extends Omit<ParsedCitation, 'bodyIndex'> {
  detail?: string
  status: 'located' | 'unlocated'
  reason: LocateReason
  /** Offset of the highlighted fragment inside `lineText`; -1 when unlocated. */
  start: number
  end: number
  /** Material line the result names; empty when the line is out of range. */
  lineText: string
}

export interface CitationScan {
  citations: LocatedCitation[]
  /** Material split into physical lines after newline normalization. */
  lines: string[]
  materialFound: boolean
}

/** A citation and its quoted source always occupy one physical Markdown line. */
const CITATION_PREFIX = /(?:原文[^\S\r\n]*)?第[^\S\r\n]*(\d+)[^\S\r\n]*行[^\S\r\n]*(?:[：:][^\S\r\n]*)?([「“"])/g
const CLOSING_QUOTE: Record<string, string> = { '「': '」', '“': '”', '"': '"' }

/** Locate the matching outer delimiter, including nested labels such as 「导出」. */
function closingQuote(text: string, start: number, opening: string): number {
  const closing = CLOSING_QUOTE[opening]
  let depth = 1
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\n' || char === '\r') return -1
    if (char !== closing) {
      if (char === opening) depth += 1
      continue
    }
    if (opening === '"') {
      // ASCII uses the same delimiter on each side. Internal labels consume pairs.
      if (depth === 1 && atCitationBoundary(text, index + 1)) return index
      depth = depth === 1 ? 2 : 1
    } else if (--depth === 0) {
      return index
    }
  }
  return -1
}

function atCitationBoundary(text: string, index: number): boolean {
  const boundary = /[^\S\r\n]*(?:$|[\r\n|；;，,。！？!?）)]|(?:原文[^\S\r\n]*)?第[^\S\r\n]*\d+[^\S\r\n]*行)/y
  boundary.lastIndex = index
  return boundary.test(text)
}

/** Match the line normalization used before the executor split the material. */
export function normalizeMaterial(raw: string): string {
  return String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u3000/g, ' ')
    .trim()
}

export function materialLines(raw: string): string[] {
  const text = normalizeMaterial(raw)
  return text ? text.split('\n') : []
}

export function parseCitations(body: string): ParsedCitation[] {
  const text = String(body ?? '')
  const citations: ParsedCitation[] = []
  const prefix = new RegExp(CITATION_PREFIX)
  let match: RegExpExecArray | null
  while ((match = prefix.exec(text)) !== null) {
    const start = prefix.lastIndex
    const end = closingQuote(text, start, match[2])
    if (end < 0) continue
    // A host citation bullet contains the complete quote. An early stray closer
    // followed by more source text cannot authorize a prefix highlight.
    const lineStart = Math.max(text.lastIndexOf('\n', match.index - 1), text.lastIndexOf('\r', match.index - 1)) + 1
    if (!atCitationBoundary(text, end + 1) && /^[\t ]*-[\t ]*$/.test(text.slice(lineStart, match.index))) continue
    citations.push({
      id: `c${citations.length}`,
      line: Number(match[1]),
      quote: text.slice(start, end).trim(),
      bodyIndex: match.index,
    })
    prefix.lastIndex = end + 1
  }
  return citations
}

/**
 * Find the quote on one line. `occurrence` disambiguates identical quotes cited
 * twice from the same line; different quotes each start at occurrence 0.
 */
export function locateQuoteOnLine(
  line: string,
  quote: string,
  occurrence = 0,
): { start: number; end: number } | null {
  if (!line || !quote) return null
  let from = 0
  for (let index = 0; index <= occurrence; index += 1) {
    const at = line.indexOf(quote, from)
    if (at < 0) return null
    if (index === occurrence) return { start: at, end: at + quote.length }
    from = at + Math.max(1, quote.length)
  }
  return null
}

export function scanCitations(body: string, material: string): CitationScan {
  const lines = materialLines(material)
  const occurrences = new Map<string, number>()
  const citations = parseCitations(body).map((citation): LocatedCitation => {
    const lineText = citation.line >= 1 && citation.line <= lines.length ? lines[citation.line - 1] : ''
    const lineStart = Math.max(body.lastIndexOf('\n', citation.bodyIndex - 1), body.lastIndexOf('\r', citation.bodyIndex - 1)) + 1
    if (/^\s*>\s*未验证引用[：:]/.test(body.slice(lineStart, citation.bodyIndex))) {
      return { ...citation, status: 'unlocated', reason: 'unverified', start: -1, end: -1, lineText }
    }
    const key = `${citation.line}\u0000${citation.quote}`
    const occurrence = occurrences.get(key) ?? 0
    occurrences.set(key, occurrence + 1)

    if (!citation.quote) {
      return { ...citation, status: 'unlocated', reason: 'empty', start: -1, end: -1, lineText }
    }
    if (!lineText) {
      return { ...citation, status: 'unlocated', reason: 'range', start: -1, end: -1, lineText }
    }
    const found = locateQuoteOnLine(lineText, citation.quote, occurrence)
    if (!found) {
      return { ...citation, status: 'unlocated', reason: 'not-on-line', start: -1, end: -1, lineText }
    }
    return { ...citation, status: 'located', reason: 'located', start: found.start, end: found.end, lineText }
  })
  return { citations, lines, materialFound: lines.length > 0 }
}
