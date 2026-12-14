type PublicApiTariffRates = Readonly<{
  currency: 'USD'
  input: number
  output: number
  cacheRead: number
  cacheWrite: 'input'
}>

type TariffOption<Id extends 'off-peak' | 'peak'> = Readonly<{
  id: Id
  rates: PublicApiTariffRates
}>

type PublicApiTariffScenarios = Readonly<{
  id: string
  provider: 'DeepSeek'
  quotedModel: string
  sourceUrl: string
  checkedOn: '2026-12-06'
  peakWindowUtc: string
  options: readonly [TariffOption<'off-peak'>, TariffOption<'peak'>]
}>

function tariffOption<Id extends 'off-peak' | 'peak'>(
  id: Id,
  input: number,
  output: number,
  cacheRead: number,
): TariffOption<Id> {
  return Object.freeze({
    id,
    rates: Object.freeze({ currency: 'USD', input, output, cacheRead, cacheWrite: 'input' }),
  })
}

function deepSeekTariffs(
  quotedModel: string,
  input: number,
  output: number,
  cacheRead: number,
): PublicApiTariffScenarios {
  return Object.freeze({
    id: `deepseek-public-api/${quotedModel}`,
    provider: 'DeepSeek',
    quotedModel,
    sourceUrl: 'https://api-docs.deepseek.com/quick_start/pricing/',
    checkedOn: '2026-12-06',
    peakWindowUtc:
      '01:00–04:00 and 06:00–10:00 UTC, Monday through Friday, excluding Chinese public holidays',
    options: Object.freeze([
      tariffOption('off-peak', input / 2, output / 2, cacheRead / 2),
      tariffOption('peak', input, output, cacheRead),
    ] as const),
  })
}

const flash = deepSeekTariffs('deepseek-flash', 0.3, 1.2, 0.006)
const pro = deepSeekTariffs('deepseek-v4-pro', 1.32, 3.96, 0.044)

/** Look up reference rates by exact model ID for explicit scenario selection. */
export function getPublicApiTariffScenarios(model: string): PublicApiTariffScenarios | undefined {
  switch (model) {
    case 'deepseek-flash':
    case 'deepseek-v4-flash':
    case 'deepseek-v4-flash-vision-exp':
      return flash
    case 'deepseek-v4-pro':
      return pro
    default:
      return undefined
  }
}
