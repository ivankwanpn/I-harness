// Pure synthetic exchanges for proposal-team-native. No renderer, server or filesystem access.
const { createHash } = require('node:crypto')
const { isDeepStrictEqual: equal } = require('node:util')

const file = 'README.md'
const oldText = 'April closes on day 30.'
const newText = 'The April ledger closes on April 30.'
const readme = 'Monthly ledger\n' + oldText + '\nEnd of the recorded note.\n'
const bytes = Buffer.byteLength(readme)
const question = '請準備四月月結說明，先保留原文。'
const answer = '已準備好核對四月的月結說明。'
const brief = '將 README 的結帳日期寫成 April 30，保留其他行。'
const members = [
  { id: 'implementer', label: '編輯建議', permission: 'propose', access: 'proposal-only',
    profile: 'control', provider: '對帳組', model: 'book' },
  { id: 'reviewer', label: '獨立複核', permission: 'review', access: 'read-only',
    profile: 'audit', provider: '複核組', model: 'judge' },
]

// Only fixed check labels may leave the fixture, even when parsing a malformed packet.
class CheckFailed extends Error {}
function check(ok, label) {
  if (!ok) throw new CheckFailed(label)
}
const safeError = (e) => e instanceof CheckFailed ? e.message : 'Unexpected proposal team fixture error'
const gitId = (v) => typeof v === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)
const textOf = ({ content }) => typeof content === 'string' ? content : content.map((p) => p.text).join('')

function reviewInput(data, parent) {
  const version = createHash(parent.length === 40 ? 'sha1' : 'sha256')
    .update('blob ' + bytes + '\0' + readme).digest('hex')
  const [source] = data.files
  check(data.source === 'proposal' && data.revision === parent && source.path === file &&
    source.version === version && source.content === readme, 'Review did not receive the original proposal')
  const deps = data.handoff.dependencies
  check(deps.length === 1 && deps[0].id === 'implementer' && /^[a-f0-9]{64}$/.test(deps[0].evidence),
    'Missing implementer evidence')
  const suggestion = JSON.parse(deps[0].text)
  const target = suggestion.proposal
  const edit = { line: 2, column: 1, endLine: 2, endColumn: oldText.length + 1, oldText, newText }
  check(gitId(target) && target !== parent && equal(suggestion, {
    brief, revision: parent, proposal: target, files: [file],
    edits: { revision: parent, files: [{ path: file, version, edits: [edit] }] },
  }), 'Review did not receive the exact independent edit')
  return { target, evidence: deps[0].evidence }
}

function scenario() {
  const calls = []
  let fault, parent, review
  function respond(profile, { body, protocol, offered, result }) {
    const [editor, reviewer] = members
    const member = calls.length < 2 ? editor : reviewer
    check(calls.length < 3 && protocol === 'chat' && !result &&
      profile === member.profile && body.model === member.model, 'Repeated or misrouted request')
    const input = textOf(body.messages.findLast((m) => m.role === 'user'))
    if (!calls.length) {
      check(input === question, 'Unexpected opening request')
      calls.push('opening')
      return { text: answer }
    }
    check(parent && !offered.length, 'Premature request or unexpected worker tools')
    const lines = body.messages.filter((m) => ['system', 'developer'].includes(m.role))
      .map(textOf).join('\n').split(/\r?\n/)
    check(members.every((m) => lines.includes(m.id) === (m === member)), 'Wrong role instructions')
    const data = JSON.parse(input)
    check(data.brief === brief && data.files.length === 1, 'Unexpected task scope')
    if (member === editor) {
      check(equal(data.files, [{ file: 1, path: file, text: readme }]) &&
        equal(data.handoff.dependencies, []), 'Wrong editing input')
      calls.push(editor.id)
      return { text: JSON.stringify({ edits: [{ file: 1, oldText, newText }] }) }
    }
    review = reviewInput(data, parent)
    review.verdict = JSON.stringify({
      verdict: 'approve', summary: '日期明確，其他行未變。', evidence: [review.evidence],
    })
    calls.push(reviewer.id)
    return { text: review.verdict }
  }
  return {
    calls,
    get review() { return review },
    start(revision) {
      check(gitId(revision) && !parent && calls.length === 1, 'Missing original proposal before dispatch')
      parent = revision
    },
    reply(profile, packet) {
      try {
        return respond(profile, packet)
      } catch (e) {
        fault ??= new CheckFailed(safeError(e))
        throw fault
      }
    },
    healthy() {
      if (fault) throw fault
    },
  }
}

module.exports = { file, oldText, newText, readme, bytes, question, answer, brief, members, check, safeError, scenario }
