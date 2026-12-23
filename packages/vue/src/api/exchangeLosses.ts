export interface ExchangeLossEntry {
  scope: 'workbook' | 'sheet' | 'cell' | 'object'
  target: string
  property: string
  status: 'lost' | 'transformed' | 'preserved'
  reason: string
}

export type NormalizedLossSeverity = 'blocking' | 'warning' | 'info'
export type NormalizedLossAction = 'keep_original' | 'review' | 'none'

export interface NormalizedExchangeLoss {
  code: string
  severity: NormalizedLossSeverity
  location: string
  action: NormalizedLossAction
  scope: ExchangeLossEntry['scope']
  property: string
}

function severityForStatus(status: ExchangeLossEntry['status']): NormalizedLossSeverity {
  if (status === 'lost') return 'blocking'
  if (status === 'transformed') return 'warning'
  return 'info'
}

function actionForSeverity(severity: NormalizedLossSeverity): NormalizedLossAction {
  if (severity === 'blocking') return 'keep_original'
  if (severity === 'warning') return 'review'
  return 'none'
}

/**
 * Normalizes v1 ExchangeLossEntry items and deduplicates by the pair (location, code).
 * Two distinct lost properties/reasons on the same sheet/location are always preserved.
 */
export function normalizeExchangeLosses(
  entries: readonly ExchangeLossEntry[],
  unresolvedLocations: readonly string[] = [],
): NormalizedExchangeLoss[] {
  const unresolved = new Set(unresolvedLocations)
  const seen = new Map<string, NormalizedExchangeLoss>()

  for (const entry of entries) {
    const location = entry.target
    const code = entry.reason
    const baseSeverity = severityForStatus(entry.status)
    const severity: NormalizedLossSeverity = unresolved.has(location) ? 'blocking' : baseSeverity
    const key = `${location}\u0000${code}`

    const existing = seen.get(key)
    if (!existing) {
      seen.set(key, {
        code,
        severity,
        location,
        action: actionForSeverity(severity),
        scope: entry.scope,
        property: entry.property,
      })
    } else if (severity === 'blocking' && existing.severity !== 'blocking') {
      seen.set(key, {
        ...existing,
        severity: 'blocking',
        action: 'keep_original',
      })
    }
  }

  return [...seen.values()]
}
