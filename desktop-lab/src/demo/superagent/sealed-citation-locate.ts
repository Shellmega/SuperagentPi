import type { ActResultState, ActState } from './types'
import type { CitationScan, LocatedCitation } from './citation-locate'

/** A semantic result records physical lines and UTF-16 offsets at verification time. */
export function scanSealedCitations(
  result: ActResultState,
  submission: Pick<ActState, 'text' | 'requestId' | 'operationId'> | undefined,
  itemId?: string,
): CitationScan | null {
  const delivery = result.delivery
  if (!delivery || !submission || result.operationId !== submission.operationId ||
      result.operationId !== delivery.operationId ||
      (delivery.requestId != null && delivery.requestId !== submission.requestId) ||
      (delivery.itemId != null && delivery.itemId !== itemId) ||
      delivery.verification?.bodyMatchesDraft !== true || delivery.verification.bodyDigestMatches === false ||
      delivery.source?.runId !== result.source?.runId ||
      delivery.source?.assistantEntryId !== result.source?.assistantEntryId ||
      (!result.deliveryId || delivery.deliveryId !== result.deliveryId) ||
      !Array.isArray(delivery.findings) || !Array.isArray(delivery.verification.failures) ||
      !result.digest || result.digest.toLowerCase() !== delivery.body?.sha256?.toLowerCase() ||
      result.body !== delivery.body.markdown || result.bytes !== delivery.body.bytes ||
      delivery.material?.submitted !== submission.text) return null

  // Agent offsets use the exact normalized submission, retaining interior full-width spaces.
  const normalized = submission.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  if (normalized !== delivery.material.normalized) return null
  const lines = normalized ? normalized.split('\n') : []
  const citations: LocatedCitation[] = []
  for (const finding of delivery.findings) {
    if (!Array.isArray(finding?.citations)) return null
    for (const citation of finding.citations) {
      if (!Array.isArray(citation?.fragments) || citation.fragments.length === 0) return null
      for (const fragment of citation.fragments) {
        if (!fragment) return null
        const { line, quote, start, end } = fragment
        const lineText = lines[line - 1]
        if (!Number.isInteger(line) || line < citation.startLine || line > citation.endLine ||
            lineText === undefined || !Number.isInteger(start) || !Number.isInteger(end) ||
            start < 0 || start >= end || end > lineText.length || lineText.slice(start, end) !== quote) return null
        citations.push({ id: `c${citations.length}`, line, quote, lineText, start, end, status: 'located', reason: 'located' })
      }
    }
  }
  for (const failure of delivery.verification.failures) {
    if (!failure?.citation || !Number.isInteger(failure.citation.startLine) || typeof failure.citation.quote !== 'string') return null
    const { startLine: line, quote } = failure.citation
    citations.push({
      id: `c${citations.length}`, line, quote, lineText: lines[line - 1] ?? '',
      start: -1, end: -1, status: 'unlocated', reason: 'unverified', detail: failure.detail,
    })
  }
  return { citations, lines, materialFound: lines.length > 0 }
}
