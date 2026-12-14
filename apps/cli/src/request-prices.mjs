const number = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 12, useGrouping: false })
const money = (v, c) => (v == null || !c ? 'unknown' : c + ' ' + number.format(v))
export function requestPriceLines(r, revision) {
  if (r.priceUnavailable) return ['  Local pricing unavailable; original measurements are retained.']
  const p = r.pricing
  if (!p) return []
  const out = [
    '  Configured token estimate (' +
      p.state +
      ', ' +
      p.billing +
      ', catalog ' +
      revision +
      '): ' +
      money(p.cost, p.currency),
  ]
  if (r.pricingBasis === 'observed-subscription')
    out.push('  Observed subscription route; plan charges and quota are separate.')
  if (p.cacheReadDifference != null)
    out.push('  Read price difference vs ordinary input: ' + money(p.cacheReadDifference, p.currency))
  for (const a of p.attempts) {
    out.push('  Priced attempt ' + a.attempt + ' (' + a.state + '): ' + money(a.cost, p.currency))
    if (p.currency)
      for (const c of a.components) {
        if (a.components.some((b) => b.combined?.includes(c.kind))) {
          out.push('    ' + c.kind + ' · included in the ordinary input line')
          continue
        }
        out.push(
          '    ' +
            c.kind +
            (c.combined?.length ? ' including ' + c.combined.join(', ') : '') +
            ' · ' +
            (c.tokens ?? 'unreported') +
            ' tokens × ' +
            (c.rate ?? 'unknown') +
            ' per million = ' +
            money(c.amount, p.currency),
        )
      }
  }
  const ref = r.publicReference
  if (ref) {
    out.push(
      '  DeepSeek public API estimate for ' +
        ref.quotedModel +
        ' · checked ' +
        ref.checkedOn +
        ' · ' +
        ref.sourceUrl,
    )
    for (const s of ref.scenarios)
      out.push(
        '    ' +
          s.id +
          ' (' +
          s.state +
          '): ' +
          money(s.cost, s.currency) +
          ' · read price difference ' +
          money(s.cacheReadDifference, s.currency),
      )
    out.push(
      '  ' + ref.peakWindowUtc + '. Neither scenario selects a billing time or changes the local catalog.',
    )
  }
  return out
}
