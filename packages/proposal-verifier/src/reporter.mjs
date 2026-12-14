/** Loaded by Node's test coordinator. A test file's stdout is data inside test:stdout, never a summary. */
export default async function* report(events) {
  const registered = { files: 0, tests: 0, passed: 0 }
  for await (const { type, data } of events) {
    if (type === 'test:summary' && data.file) {
      // Node also reports a passing file in the overall total for a completely empty .test.mjs.
      registered.files++
      registered.tests += data.counts.tests
      registered.passed += data.counts.passed
    } else if (type === 'test:summary' && !data.file)
      yield JSON.stringify({
        kind: 'summary',
        version: process.version,
        success: data.success,
        counts: data.counts,
        registered,
      }) + '\n'
    else if (type === 'test:fail')
      yield JSON.stringify({
        kind: 'failure',
        name: String(data.name).slice(0, 512),
        message: String(data.details?.error?.message ?? '').slice(0, 2048),
      }) + '\n'
    else if (type === 'test:stdout' || type === 'test:stderr')
      yield JSON.stringify({ kind: 'output', stream: type, message: String(data.message) }) + '\n'
  }
}
