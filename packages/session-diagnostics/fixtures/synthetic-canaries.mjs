const marker = (field) => 'FAKE_SESSION_DIAGNOSTICS_' + field + '_0A98'

export const liveEvidence = Object.freeze({
  observer: 'live',
  queuedCount: 1,
  active: 'started',
  draftReceipt: 'matched',
  modelStage: 'receiving',
})

export function syntheticCanaries() {
  const extra = {
    sessionId: marker('SESSION_ID'),
    operationId: marker('OPERATION_ID'),
    clock: marker('CLOCK'),
    workspace: 'D:/synthetic/' + marker('PATH'),
    version: marker('USER_VERSION'),
    url: 'http://invalid.example/' + marker('ENDPOINT'),
    model: marker('MODEL_NAME'),
    apiKey: marker('FAKE_SECRET'),
    messages: [{ content: marker('PRIVATE_TEXT') }],
    call: { id: marker('CALL_ID'), arguments: { command: marker('ARGUMENTS') } },
    externalLogs: [marker('EXTERNAL_LOG')],
    stack: marker('STACK'),
    code: marker('RAW_CODE'),
    composer: marker('RAW_COMPOSER_TEXT'),
    fault: marker('UNCLASSIFIED_CODE'),
  }
  const canaries = [
    extra.sessionId, extra.operationId, extra.clock, extra.workspace, extra.version, extra.url,
    extra.model, extra.apiKey, extra.messages[0].content, extra.call.id, extra.call.arguments.command,
    extra.externalLogs[0], extra.stack, extra.code, extra.composer, extra.fault,
  ]
  return { evidence: { ...liveEvidence, ...extra }, canaries }
}
