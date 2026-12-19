const assert = require('node:assert/strict')
const test = require('node:test')

let watcher

test.before(async () => {
  // 隔离开发机环境：跳过 .env.local，并清掉可能已存在的真实身份，
  // 否则模块在导入时就带上真实 open_id，下面的 mock 永远不会被调用。
  process.env.PET_SKIP_ENV_FILE = '1'
  delete process.env.PET_MY_OPEN_ID
  delete process.env.PET_CHAT_ID
  watcher = await import('../feishu/group-watcher.mjs')
})

test('one-shot options only accept supported summary jobs', () => {
  assert.deepEqual(
    watcher.parseRunOptions(['--job', 'summary:12', '--label', '12 小时消息总结']),
    { job: 'summary:12', label: '12 小时消息总结', reportNow: false },
  )
  assert.throws(
    () => watcher.parseRunOptions(['--job', 'calendar.delete']),
    (error) => error.code === 'INVALID_COMMAND',
  )
})

test('current user open id can be discovered without .env.local', async () => {
  let calls = 0
  const openId = await watcher.resolveMyOpenId(async (args) => {
    calls++
    assert.deepEqual(args, ['auth', 'status', '--json'])
    return { identities: { user: { openId: 'ou_123abc' } } }
  })
  assert.equal(openId, 'ou_123abc')
  assert.equal(calls, 1)
})

test('message collection discovers chats and reads each chat once', async () => {
  const calls = []
  const runCommand = async (args) => {
    calls.push(args)
    if (args.slice(0, 2).join(' ') === 'im +chat-list') {
      return {
        ok: true,
        data: {
          chats: [
            { chat_id: 'oc_group1', name: '项目群', chat_mode: 'group' },
            { chat_id: 'oc_person1', name: '小杨', chat_mode: 'p2p' },
          ],
        },
      }
    }
    const chatId = args[args.indexOf('--chat-id') + 1]
    return {
      ok: true,
      data: {
        messages: [{
          message_id: `om_${chatId}`,
          create_time: '2026-07-28T10:00:00+08:00',
          content: '请确认方案',
          sender: { name: '同事' },
          msg_type: 'text',
        }],
      },
    }
  }
  const lines = await watcher.collectLines(6, {
    runCommand,
    configuredChatId: '',
    inboxChats: 2,
    classifyMessage: (message) => ({ name: message.sender.name, text: message.content }),
  })
  assert.equal(calls.length, 3)
  assert.equal(lines.length, 2)
  assert.match(lines[0], /\[项目群\] 同事: 请确认方案/)
  assert.match(lines[1], /\[私聊·小杨\] 同事: 请确认方案/)
})

test('missing message permission is surfaced instead of becoming an empty summary', async () => {
  const permissionError = watcher.errorFromEnvelope({
    ok: false,
    error: {
      type: 'authorization',
      subtype: 'missing_scope',
      message: 'missing required scope(s): im:message.history:readonly',
      missing_scopes: ['im:message.history:readonly'],
    },
  })
  await assert.rejects(
    watcher.collectLines(6, {
      configuredChatId: '',
      runCommand: async () => { throw permissionError },
    }),
    (error) => error.code === 'PERMISSION_REQUIRED' && error.missingScopes[0] === 'im:message.history:readonly',
  )

  const failure = watcher.formatJobFailure(permissionError)
  assert.equal(failure.label, '消息总结缺少飞书读取权限')
  assert.match(failure.report, /lark-cli auth login --scope/)
  assert.ok(watcher.MESSAGE_READ_SCOPES.includes('im:message.history:readonly'))
  for (const scope of watcher.MESSAGE_READ_SCOPES) assert.match(failure.command, new RegExp(scope))
})

test('one-shot command executes once and publishes actionable failures', async () => {
  let runs = 0
  const success = await watcher.handleCommand(
    { command: 'summary:6', label: '6 小时消息总结' },
    {
      runJob: async (hours, mode) => {
        runs++
        assert.equal(hours, 6)
        assert.equal(mode, 'summary')
      },
      postResult: async () => {},
    },
  )
  assert.equal(success.ok, true)
  assert.equal(runs, 1)

  const posts = []
  const failed = await watcher.handleCommand(
    { command: 'todo', label: '整理今日待办' },
    {
      runJob: async () => {
        throw new watcher.WatcherError('missing scope', {
          code: 'PERMISSION_REQUIRED',
          missingScopes: ['im:chat:read'],
        })
      },
      postResult: async (path, body) => posts.push({ path, body }),
    },
  )
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'PERMISSION_REQUIRED')
  assert.deepEqual(posts.map((item) => item.path), ['/api/report', '/api/event'])
})

function summaryFixture(order, priorityOffset = 0) {
  const now = Date.parse('2026-11-26T12:00:00+08:00')
  return {
    configuredChatId: 'oc_priority',
    inboxChats: 6,
    runCommand: async (args) => {
      if (args[1] === '+chat-list') {
        return { data: { chats: order.map((n) => ({ chat_id: 'oc_' + n, name: '群' + n })) } }
      }
      const id = args[args.indexOf('--chat-id') + 1]
      const offset = id === 'oc_priority' ? priorityOffset : 60
      const messages = Array.from({ length: 50 }, (_, i) => ({
        message_id: id + '-' + i,
        content: id + '-' + i,
        create_time: now - (offset + i) * 1000,
      }))
      return { data: { messages, has_more: id === 'oc_2' } }
    },
  }
}

test('350 messages retain priority, then the newest across chats regardless of traversal order', async () => {
  const lines = await watcher.collectLines(6, summaryFixture([0, 1, 2, 3, 4, 5]))
  assert.equal(lines.length, 300)
  assert.equal(lines.filter((s) => s.includes('oc_priority-')).length, 50)
  assert.match(lines.at(-1), /oc_priority-0$/)
  for (const n of [0, 1, 2, 3, 4, 5]) {
    assert.ok(lines.some((s) => s.endsWith('oc_' + n + '-0')))
    assert.ok(!lines.some((s) => s.endsWith('oc_' + n + '-49')))
  }
  const shuffled = await watcher.collectLines(6, summaryFixture([5, 2, 3, 0, 4, 1]))
  assert.deepEqual(shuffled, lines)
})

test('an older priority page is reserved, and the summary discloses global and per-chat limits', async () => {
  const { lines, coverage } = await watcher.collectSummary(6, summaryFixture([0, 1, 2, 3, 4, 5], 180))
  assert.equal(lines.length, 300)
  assert.equal(lines.filter((s) => s.includes('oc_priority-')).length, 50)
  assert.match(lines[0], /oc_priority-49$/)
  assert.match(coverage, /7\/7 个会话/)
  assert.match(coverage, /300\/350 条/)
  assert.match(coverage, /跳过 50 条/)
  assert.match(coverage, /1 个会话.*还有更早消息/)
  assert.match(coverage, /11-26 11:56.*11-26 11:59/)
})

test('sort by precise epoch, ignore deleted messages and do not reread duplicate chat ids', async () => {
  const { lines, coverage } = await watcher.collectSummary(3, {
    configuredChatId: '',
    runCommand: async (args) => {
      if (args[1] === '+chat-list') return { data: { chats: [{ chat_id: 'oc_a' }, { chat_id: 'oc_a' }, { chat_id: 'oc_b' }] } }
      if (args.includes('oc_b')) throw new Error('mock unavailable')
      return { data: { messages: Object.freeze([
        { content: 'last', create_time: '2026-01-01T00:00:01Z' },
        { content: 'first', create_time: '1767225600' },
        { content: 'second', create_time: 1767225600123 },
        { deleted: true, content: 'gone', create_time: 1767225602000 },
      ]) } }
    },
  })
  assert.deepEqual(lines.map((line) => line.split(': ').at(-1)), ['first', 'second', 'last'])
  assert.match(coverage, /1\/2 个会话/)
  assert.match(coverage, /1 个会话读取失败/)
})

test('a full page with no pagination flag is marked as possibly incomplete', async () => {
  const args = summaryFixture([])
  const read = args.runCommand
  args.runCommand = async (argv) => {
    const result = await read(argv)
    delete result.data.has_more
    return result
  }
  const { coverage } = await watcher.collectSummary(6, args)
  assert.match(coverage, /50 条.*可能/)
})
