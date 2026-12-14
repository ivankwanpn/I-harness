import { sameInputCoordinate } from '@ih-neo/model-usage'

/** Join only the receipt authorized by this dispatch's protected checkpoint to its operator reading. */
export function observeForegroundInput({
  comparisons,
  inputMeter,
  birth,
  route,
  request,
  measurement,
  deliver,
  readPresentation,
}) {
  let verifiedPrior
  const ticket = comparisons.begin(birth, route, request, (receipt) => {
    verifiedPrior = receipt
  })
  return inputMeter.tap(ticket, {
    birth,
    route,
    request,
    measurement,
    deliver,
    async readPriorDispatch(previous) {
      previous.signal.throwIfAborted()
      if (
        !verifiedPrior ||
        verifiedPrior.sessionId !== request.sessionId ||
        verifiedPrior.purpose !== 'turn' ||
        previous.sessionId !== request.sessionId ||
        previous.birth !== birth ||
        !sameInputCoordinate(verifiedPrior, previous)
      )
        return
      const presentation = await readPresentation(previous, previous.signal)
      previous.signal.throwIfAborted()
      if (presentation) return { birth, presentation, receipt: verifiedPrior }
    },
  })
}
