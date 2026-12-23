const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-evaluation-'))
const originalHomedir = os.homedir
os.homedir = () => home
const client = require('../feishu/llm-client.cjs')
os.homedir = originalHomedir
test.after(() => fs.rmSync(home, { recursive: true, force: true }))

function mockResponses(t) {
  client.saveLlmConfig({ provider: 'api', apiKey: 'fixture', baseUrl: 'https://example.invalid', model: 'mock' })
  const replies = []
  t.mock.method(global, 'fetch', () => new Promise((resolve) => {
    replies.push((summary) => resolve({
      ok: true,
      text: async () => JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ summary, risks: [], recommendation: 'review' }) } }],
      }),
    }))
  }))
  return replies
}

test('parallel approvals merge cache entries and identical requests share one evaluation', async (t) => {
  const replies = mockResponses(t)
  const evaluate = (id) => client.evaluateApprovalCached(id, { title: id })
  const pending = [evaluate('one'), evaluate('two'), evaluate('one')]
  assert.equal(replies.length, 2)
  replies[1]('second')
  await pending[1]
  replies[0]('first')
  await Promise.all(pending)
  const saved = JSON.parse(fs.readFileSync(path.join(home, '.xiaojue-pet', 'approval-evaluations.json'), 'utf8'))
  assert.deepEqual(Object.keys(saved.entries).sort(), ['one', 'two'])
  assert.equal((await evaluate('two')).cached, true)
  assert.equal(replies.length, 2)
})

test('late completion cannot replace a forced refresh of the same approval', async (t) => {
  const replies = mockResponses(t)
  const evaluate = (force) => client.evaluateApprovalCached('three', { title: 'new' }, { force })
  const old = evaluate(false)
  const fresh = evaluate(true)
  replies[1]('current')
  await fresh
  replies[0]('outdated')
  await old
  const hit = await evaluate(false)
  assert.equal(hit.cached, true)
  assert.equal(hit.evaluation.summary, 'current')
})
