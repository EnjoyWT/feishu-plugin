import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FeishuTransportPlugin,
  feishuEventToInboundEvent,
  resolveFeishuAccountConfig
} from '../src/feishu-transport.js'
import {
  TransportConnectError,
  type ImDeliveryCommand,
  type PluginLogger
} from '../src/piagent-types.js'

const noopLogger: PluginLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
}

const flushAsyncWork = async (): Promise<void> => {
  await new Promise<void>((resolve) => setImmediate(resolve))
  await new Promise<void>((resolve) => setImmediate(resolve))
}

test('resolveFeishuAccountConfig reads saved runtime account config', () => {
  const config = resolveFeishuAccountConfig('ops-bot', {
    enabled: true,
    config: {
      appId: 'cli_ops',
      allowedChatIds: 'oc_a, oc_b',
      groupAtOnly: true,
      includeBotMessages: true,
      domain: 'lark'
    },
    secrets: {
      appSecret: 'secret_ops'
    }
  })

  assert.equal(config.appId, 'cli_ops')
  assert.equal(config.appSecret, 'secret_ops')
  assert.deepEqual([...config.allowedChatIds ?? []], ['oc_a', 'oc_b'])
  assert.equal(config.groupAtOnly, true)
  assert.equal(config.includeBotMessages, true)
  assert.equal(config.domain, 'lark')
})

test('resolveFeishuAccountConfig throws fatal connect error when credentials are missing', () => {
  assert.throws(
    () =>
      resolveFeishuAccountConfig('ops-bot', {
        enabled: true,
        config: {},
        secrets: {}
      }),
    (error) => {
      assert.equal(error instanceof TransportConnectError, true)
      assert.equal((error as TransportConnectError).retryable, false)
      assert.equal((error as TransportConnectError).code, 'missing_credentials')
      return true
    }
  )
})

test('FeishuTransportPlugin exposes IM v2 metadata, capabilities, and diagnostics', () => {
  const plugin = new FeishuTransportPlugin({
    logger: noopLogger,
    now: () => 1710000000000,
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(accountId, {
        enabled: true,
        config: { appId: 'cli_test' },
        secrets: { appSecret: 'secret_test' }
      })
  })

  assert.deepEqual(plugin.metadata, {
    id: 'feishu',
    displayName: 'Feishu',
    version: '0.1.0',
    protocolVersion: 2,
    platformKind: 'feishu'
  })

  const capabilities = plugin.getCapabilities('default')
  assert.equal(capabilities.canReplyInThread, true)
  assert.equal(capabilities.canQuoteReply, true)
  assert.equal(capabilities.canReceiveCardCallbacks, false)
  assert.deepEqual(capabilities.supportedInboundMessageTypes, [
    'text',
    'rich_text',
    'image',
    'file',
    'card_callback'
  ])
  assert.deepEqual(capabilities.supportedOutboundPayloadTypes, ['text'])

  const diagnostics = plugin.getDiagnostics('default')
  assert.equal(diagnostics.status, 'degraded')
  assert.equal(diagnostics.accountId, 'default')
  assert.equal(diagnostics.checks[0]?.id, 'account_config')
  assert.equal(diagnostics.checks[0]?.status, 'pass')
  assert.equal(diagnostics.checks[1]?.id, 'websocket_state')
  assert.equal(diagnostics.checks[1]?.status, 'warn')
})

test('feishuEventToInboundEvent maps thread routing and reply target separately', () => {
  const event = feishuEventToInboundEvent(
    {
      tenant_key: 'tenant_a',
      sender: {
        sender_id: {
          union_id: 'on_user',
          user_id: 'u_user',
          open_id: 'ou_user'
        },
        sender_type: 'user',
        tenant_key: 'tenant_a'
      },
      message: {
        message_id: 'om_reply',
        root_id: 'om_root',
        create_time: '1710000000000',
        chat_id: 'oc_chat',
        thread_id: 'omt_thread',
        chat_type: 'group',
        message_type: 'text',
        content: '{"text":"@_user_1 hello from thread"}',
        mentions: [
          {
            key: '@_user_1',
            id: {
              open_id: 'ou_bot'
            },
            name: 'PiAgent'
          }
        ]
      }
    },
    {
      accountId: 'default'
    }
  )

  assert.ok(event)
  assert.equal(event?.id, 'feishu-message:om_reply')
  assert.equal(event?.transportId, 'feishu')
  assert.equal(event?.accountId, 'default')
  assert.equal(event?.platform.tenantId, 'tenant_a')
  assert.equal(event?.chat.id, 'oc_chat')
  assert.equal(event?.chat.kind, 'group')
  assert.equal(event?.sender.id, 'ou_user')
  assert.equal(event?.sender.unionId, 'on_user')
  assert.equal(event?.sender.openId, 'ou_user')
  assert.equal(event?.sender.userId, 'u_user')
  assert.equal(event?.thread?.id, 'omt_thread')
  assert.equal(event?.thread?.rootMessageId, 'om_root')
  assert.equal(event?.thread?.replyToMessageId, 'om_root')
  assert.equal(event?.message.id, 'om_reply')
  assert.equal(event?.message.type, 'text')
  assert.equal(event?.message.text, 'hello from thread')
  assert.deepEqual(event?.message.mentions, [
    {
      id: 'ou_bot',
      name: 'PiAgent'
    }
  ])
  assert.equal(event?.routingHint?.scope, 'thread_shared')
})

test('FeishuTransportPlugin validates credentials via bot probe without starting websocket', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = []
  let wsStarted = false

  class FakeEventDispatcher {
    constructor(_params: Record<string, unknown>) {}
    register(): this {
      return this
    }
  }

  class FakeWSClient {
    constructor(_params: Record<string, unknown>) {}
    async start(): Promise<void> {
      wsStarted = true
    }
    close(): void {
      return undefined
    }
  }

  class FakeClient {
    constructor(_params: Record<string, unknown>) {}
  }

  const plugin = new FeishuTransportPlugin({
    logger: noopLogger,
    fetchImpl: async (input, init) => {
      requests.push({ url: String(input), init })
      if (String(input).endsWith('/tenant_access_token/internal')) {
        return new Response(
          JSON.stringify({
            code: 0,
            tenant_access_token: 'token-123'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (String(input).endsWith('/bot/v3/info')) {
        return new Response(JSON.stringify({ code: 0, bot: { app_name: 'PiAgent Bot' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      throw new Error(`Unexpected fetch call: ${String(input)}`)
    },
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(accountId, {
        enabled: true,
        config: { appId: 'cli_test', domain: 'feishu' },
        secrets: { appSecret: 'secret_test' }
      }),
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      LoggerLevel: { info: 3 }
    }
  })

  await plugin.validateAccount('default')

  assert.equal(wsStarted, false)
  assert.equal(requests.length, 2)
  assert.match(requests[0]?.url ?? '', /tenant_access_token\/internal$/)
  assert.match(requests[1]?.url ?? '', /bot\/v3\/info$/)
})

test('FeishuTransportPlugin maps domain config to SDK-compatible values and logs startup accurately', async () => {
  const clientParams: Record<string, unknown>[] = []
  const wsParams: Record<string, unknown>[] = []
  const infoLogs: Array<{ message: string; meta: unknown }> = []

  class FakeEventDispatcher {
    constructor(_params: Record<string, unknown>) {}
    register(): this {
      return this
    }
  }

  class FakeWSClient {
    constructor(params: Record<string, unknown>) {
      wsParams.push(params)
    }

    async start(): Promise<void> {
      return undefined
    }

    close(): void {
      return undefined
    }
  }

  class FakeClient {
    constructor(params: Record<string, unknown>) {
      clientParams.push(params)
    }
  }

  const plugin = new FeishuTransportPlugin({
    logger: {
      ...noopLogger,
      info: (message, meta) => {
        infoLogs.push({ message, meta })
      }
    },
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(accountId, {
        enabled: true,
        config: { appId: 'cli_test', domain: 'lark' },
        secrets: { appSecret: 'secret_test' }
      }),
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      LoggerLevel: { info: 3 }
    }
  })

  await plugin.connect('default')

  assert.equal(clientParams.length, 1)
  assert.equal(wsParams.length, 1)
  assert.equal(clientParams[0]?.domain, 'https://open.larksuite.com')
  assert.equal(wsParams[0]?.domain, 'https://open.larksuite.com')
  assert.deepEqual(infoLogs, [
    {
      message: 'Feishu transport started for account default',
      meta: { domain: 'lark' }
    }
  ])
})

test('FeishuTransportPlugin connect delivers deduplicated inbound events', async () => {
  const clientInstances: FakeClient[] = []
  const wsInstances: FakeWSClient[] = []

  class FakeEventDispatcher {
    handlers: Record<string, (data: unknown) => unknown> = {}

    constructor(_params: Record<string, unknown>) {}

    register(handlers: Record<string, (data: unknown) => unknown>): this {
      this.handlers = handlers
      return this
    }
  }

  class FakeWSClient {
    dispatcher?: FakeEventDispatcher
    closed = false

    constructor(_params: Record<string, unknown>) {
      wsInstances.push(this)
    }

    async start(params: { eventDispatcher: FakeEventDispatcher }): Promise<void> {
      this.dispatcher = params.eventDispatcher
    }

    close(): void {
      this.closed = true
    }
  }

  class FakeClient {
    readonly im = {
      v1: {
        message: {
          create: async () => ({ code: 0, msg: 'ok', data: { message_id: 'om_created' } }),
          reply: async () => ({ code: 0, msg: 'ok', data: { message_id: 'om_replied' } })
        }
      }
    }

    constructor(_params: Record<string, unknown>) {
      clientInstances.push(this)
    }
  }

  const plugin = new FeishuTransportPlugin({
    logger: noopLogger,
    now: () => 1000,
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(accountId, {
        enabled: true,
        config: { appId: 'cli_test' },
        secrets: { appSecret: 'secret_test' }
      }),
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      LoggerLevel: { info: 3 }
    }
  })

  const received: string[] = []
  plugin.onInbound(async (event) => {
    received.push(event.message.id)
  })

  await plugin.connect('default')
  assert.equal(clientInstances.length, 1)
  assert.equal(wsInstances.length, 1)

  const dispatcher = wsInstances[0]?.dispatcher
  assert.ok(dispatcher)
  const event = {
    sender: {
      sender_id: {
        open_id: 'ou_user'
      },
      sender_type: 'user'
    },
    message: {
      message_id: 'om_once',
      create_time: '1710000000000',
      chat_id: 'oc_chat',
      chat_type: 'p2p',
      message_type: 'text',
      content: '{"text":"hello"}'
    }
  }

  await dispatcher?.handlers['im.message.receive_v1']?.(event)
  await dispatcher?.handlers['im.message.receive_v1']?.(event)
  await flushAsyncWork()

  assert.deepEqual(received, ['om_once'])

  await plugin.disconnect('default')
  assert.equal(wsInstances[0]?.closed, true)
})

test('FeishuTransportPlugin logs inbound event filter reasons', async () => {
  const debugLogs: Array<{ message: string; meta: unknown }> = []
  const wsInstances: FakeWSClient[] = []

  class FakeEventDispatcher {
    handlers: Record<string, (data: unknown) => unknown> = {}

    constructor(_params: Record<string, unknown>) {}

    register(handlers: Record<string, (data: unknown) => unknown>): this {
      this.handlers = handlers
      return this
    }
  }

  class FakeWSClient {
    dispatcher?: FakeEventDispatcher

    constructor(_params: Record<string, unknown>) {
      wsInstances.push(this)
    }

    async start(params: { eventDispatcher: FakeEventDispatcher }): Promise<void> {
      this.dispatcher = params.eventDispatcher
    }

    close(): void {
      return undefined
    }
  }

  class FakeClient {
    constructor(_params: Record<string, unknown>) {}
  }

  const plugin = new FeishuTransportPlugin({
    logger: {
      ...noopLogger,
      debug: (message, meta) => {
        debugLogs.push({ message, meta })
      }
    },
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(accountId, {
        enabled: true,
        config: { appId: 'cli_test', groupAtOnly: true },
        secrets: { appSecret: 'secret_test' }
      }),
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      LoggerLevel: { info: 3 }
    }
  })

  await plugin.connect('default')
  const dispatcher = wsInstances[0]?.dispatcher
  assert.ok(dispatcher)

  await dispatcher?.handlers['im.message.receive_v1']?.({
    sender: {
      sender_id: {
        open_id: 'ou_user'
      },
      sender_type: 'user'
    },
    message: {
      message_id: 'om_unmentioned',
      create_time: '1710000000000',
      chat_id: 'oc_group',
      chat_type: 'group',
      message_type: 'text',
      content: '{"text":"hello without mention"}',
      mentions: []
    }
  })

  assert.deepEqual(
    debugLogs
      .filter((entry) => entry.message.startsWith('Feishu inbound event'))
      .map((entry) => ({ message: entry.message, meta: entry.meta })),
    [
      {
        message: 'Feishu inbound event received',
        meta: {
          accountId: 'default',
          messageId: 'om_unmentioned',
          chatId: 'oc_group',
          chatType: 'group',
          messageType: 'text',
          senderType: 'user'
        }
      },
      {
        message: 'Feishu inbound event dropped',
        meta: {
          accountId: 'default',
          messageId: 'om_unmentioned',
          chatId: 'oc_group',
          chatType: 'group',
          messageType: 'text',
          senderType: 'user',
          reason: 'group_at_required'
        }
      }
    ]
  )
})

test('FeishuTransportPlugin reports websocket runtime state changes', async () => {
  const states: string[] = []

  class FakeEventDispatcher {
    constructor(_params: Record<string, unknown>) {}
    register(): this {
      return this
    }
  }

  class FakeWSClient {
    private readonly logger: {
      info?: (...parts: unknown[]) => void
    }

    constructor(params: Record<string, unknown>) {
      this.logger = (params.logger ?? {}) as { info?: (...parts: unknown[]) => void }
    }

    async start(): Promise<void> {
      this.logger.info?.('[ws]', 'connect failed')
      this.logger.info?.('[ws]', 'ws client ready')
    }

    close(): void {
      this.logger.info?.('[ws]', 'ws client closed manually (force)')
    }
  }

  class FakeClient {
    constructor(_params: Record<string, unknown>) {}
  }

  const plugin = new FeishuTransportPlugin({
    logger: noopLogger,
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(accountId, {
        enabled: true,
        config: { appId: 'cli_test' },
        secrets: { appSecret: 'secret_test' }
      }),
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      LoggerLevel: { info: 3 }
    }
  })

  plugin.onAccountStatusChange((status) => {
    states.push(status.state)
  })

  await plugin.connect('default')
  await plugin.disconnect('default')

  assert.deepEqual(states, ['connecting', 'retrying', 'connected', 'disconnected'])
})

test('FeishuTransportPlugin listTargets searches visible group chats', async () => {
  const searchCalls: unknown[] = []

  class FakeEventDispatcher {
    constructor(_params: Record<string, unknown>) {}
    register(): this {
      return this
    }
  }

  class FakeWSClient {
    constructor(_params: Record<string, unknown>) {}
    async start(): Promise<void> {
      return undefined
    }
    close(): void {
      return undefined
    }
  }

  class FakeClient {
    readonly im = {
      v1: {
        chat: {
          search: async (payload: unknown) => {
            searchCalls.push(payload)
            return {
              code: 0,
              msg: 'ok',
              data: {
                items: [
                  {
                    chat_id: 'oc_ops',
                    name: 'Ops Group',
                    description: 'Operations room',
                    chat_status: 'normal'
                  },
                  {
                    chat_id: 'oc_archived',
                    name: 'Archived',
                    chat_status: 'dissolved'
                  }
                ]
              }
            }
          }
        }
      }
    }

    constructor(_params: Record<string, unknown>) {}
  }

  const plugin = new FeishuTransportPlugin({
    logger: noopLogger,
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(accountId, {
        enabled: true,
        config: { appId: 'cli_test' },
        secrets: { appSecret: 'secret_test' }
      }),
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      LoggerLevel: { info: 3 }
    }
  })

  const targets = await plugin.listTargets({
    accountId: 'default',
    query: 'ops',
    limit: 5,
    channelKind: 'group'
  })

  assert.deepEqual(searchCalls, [
    {
      params: {
        query: 'ops',
        page_size: 5,
        user_id_type: 'open_id'
      }
    }
  ])
  assert.deepEqual(targets, [
    {
      transportId: 'feishu',
      transportAccountId: 'default',
      externalChatId: 'oc_ops',
      channelKind: 'group',
      title: 'Ops Group',
      description: 'Operations room',
      source: 'plugin',
      targetKind: 'group'
    }
  ])
})

test('FeishuTransportPlugin listTargets resolves direct message contacts from email', async () => {
  const batchGetIdCalls: unknown[] = []

  class FakeEventDispatcher {
    constructor(_params: Record<string, unknown>) {}
    register(): this {
      return this
    }
  }

  class FakeWSClient {
    constructor(_params: Record<string, unknown>) {}
    async start(): Promise<void> {
      return undefined
    }
    close(): void {
      return undefined
    }
  }

  class FakeClient {
    readonly contact = {
      v3: {
        user: {
          batchGetId: async (payload: unknown) => {
            batchGetIdCalls.push(payload)
            return {
              code: 0,
              msg: 'ok',
              data: {
                user_list: [
                  {
                    user_id: 'ou_alice',
                    email: 'alice@example.com',
                    status: { is_resigned: false, is_exited: false }
                  }
                ]
              }
            }
          }
        }
      }
    }

    constructor(_params: Record<string, unknown>) {}
  }

  const plugin = new FeishuTransportPlugin({
    logger: noopLogger,
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(accountId, {
        enabled: true,
        config: { appId: 'cli_test' },
        secrets: { appSecret: 'secret_test' }
      }),
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      LoggerLevel: { info: 3 }
    }
  })

  const targets = await plugin.listTargets({
    accountId: 'default',
    query: 'alice@example.com',
    limit: 5,
    channelKind: 'dm'
  })

  assert.deepEqual(batchGetIdCalls, [
    {
      data: {
        emails: ['alice@example.com'],
        include_resigned: false
      },
      params: {
        user_id_type: 'open_id'
      }
    }
  ])
  assert.deepEqual(targets, [
    {
      transportId: 'feishu',
      transportAccountId: 'default',
      externalChatId: 'ou_alice',
      externalUserId: 'ou_alice',
      channelKind: 'dm',
      title: 'alice@example.com',
      description: 'email: alice@example.com',
      source: 'plugin',
      targetKind: 'contact'
    }
  ])
})

test('FeishuTransportPlugin listTargets searches visible direct message contacts by name', async () => {
  const listCalls: unknown[] = []

  class FakeEventDispatcher {
    constructor(_params: Record<string, unknown>) {}
    register(): this {
      return this
    }
  }

  class FakeWSClient {
    constructor(_params: Record<string, unknown>) {}
    async start(): Promise<void> {
      return undefined
    }
    close(): void {
      return undefined
    }
  }

  class FakeClient {
    readonly contact = {
      v3: {
        user: {
          list: async (payload: unknown) => {
            listCalls.push(payload)
            return {
              code: 0,
              msg: 'ok',
              data: {
                has_more: false,
                items: [
                  {
                    open_id: 'ou_alice',
                    user_id: 'u_alice',
                    union_id: 'on_alice',
                    name: 'Alice Ops',
                    en_name: 'Alice',
                    email: 'alice@example.com',
                    job_title: 'SRE',
                    status: { is_resigned: false, is_exited: false }
                  },
                  {
                    open_id: 'ou_bob',
                    name: 'Bob Finance',
                    email: 'bob@example.com',
                    status: { is_resigned: false, is_exited: false }
                  }
                ]
              }
            }
          }
        }
      }
    }

    constructor(_params: Record<string, unknown>) {}
  }

  const plugin = new FeishuTransportPlugin({
    logger: noopLogger,
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(accountId, {
        enabled: true,
        config: { appId: 'cli_test' },
        secrets: { appSecret: 'secret_test' }
      }),
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      LoggerLevel: { info: 3 }
    }
  })

  const targets = await plugin.listTargets({
    accountId: 'default',
    query: 'alice',
    limit: 5,
    channelKind: 'dm'
  })

  assert.deepEqual(listCalls, [
    {
      params: {
        user_id_type: 'open_id',
        department_id_type: 'open_department_id',
        page_size: 100
      }
    }
  ])
  assert.deepEqual(targets, [
    {
      transportId: 'feishu',
      transportAccountId: 'default',
      externalChatId: 'ou_alice',
      externalUserId: 'ou_alice',
      channelKind: 'dm',
      title: 'Alice Ops',
      description: 'email: alice@example.com · title: SRE',
      source: 'plugin',
      targetKind: 'contact'
    }
  ])
})

test('FeishuTransportPlugin send uses create for chats and reply for thread messages', async () => {
  const createCalls: unknown[] = []
  const replyCalls: unknown[] = []

  class FakeEventDispatcher {
    constructor(_params: Record<string, unknown>) {}
    register(): this {
      return this
    }
  }

  class FakeWSClient {
    constructor(_params: Record<string, unknown>) {}
    async start(): Promise<void> {
      return undefined
    }
    close(): void {
      return undefined
    }
  }

  class FakeClient {
    readonly im = {
      v1: {
        message: {
          create: async (payload: unknown) => {
            createCalls.push(payload)
            return { code: 0, msg: 'ok', data: { message_id: 'om_created' } }
          },
          reply: async (payload: unknown) => {
            replyCalls.push(payload)
            return { code: 0, msg: 'ok', data: { message_id: 'om_replied' } }
          }
        }
      }
    }

    constructor(_params: Record<string, unknown>) {}
  }

  const plugin = new FeishuTransportPlugin({
    logger: noopLogger,
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(accountId, {
        enabled: true,
        config: { appId: 'cli_test' },
        secrets: { appSecret: 'secret_test' }
      }),
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      LoggerLevel: { info: 3 }
    }
  })

  const chatCommand: ImDeliveryCommand = {
        deliveryId: 'delivery-chat',
        conversationId: 'conversation-1',
        bindingId: 'binding-1',
        transportId: 'feishu',
        accountId: 'default',
        audience: {
          kind: 'chat',
          chatKind: 'group',
          externalChatId: 'oc_chat',
          externalThreadId: null
        },
        payload: {
          kind: 'text',
          text: 'hello chat'
        },
        policy: {
          preferThread: false,
          splitLongText: true,
          allowCardFallback: true
        }
      }

  const threadCommand: ImDeliveryCommand = {
        deliveryId: 'delivery-thread',
        conversationId: 'conversation-1',
        bindingId: 'binding-1',
        transportId: 'feishu',
        accountId: 'default',
        audience: {
          kind: 'thread',
          chatKind: 'group',
          externalChatId: 'oc_chat',
          externalThreadId: 'om_root'
        },
        replyContext: {
          rootMessageId: 'om_root'
        },
        payload: {
          kind: 'text',
          text: 'hello thread'
        },
        policy: {
          preferThread: true,
          splitLongText: true,
          allowCardFallback: true
        }
      }

  const chatResult = await plugin.send(chatCommand)
  const threadResult = await plugin.send(threadCommand)

  assert.equal(chatResult.status, 'sent')
  assert.equal(chatResult.externalMessageId, 'om_created')
  assert.equal(chatResult.degradeMode, 'native')
  assert.equal(createCalls.length, 1)
  assert.deepEqual(createCalls[0], {
        params: {
          receive_id_type: 'chat_id'
        },
        data: {
          receive_id: 'oc_chat',
          msg_type: 'text',
          content: '{"text":"hello chat"}',
          uuid: 'delivery-chat'
        }
      })

  assert.equal(threadResult.status, 'sent')
  assert.equal(threadResult.externalMessageId, 'om_replied')
  assert.equal(threadResult.degradeMode, 'native')
  assert.equal(replyCalls.length, 1)
  assert.deepEqual(replyCalls[0], {
        path: {
          message_id: 'om_root'
        },
        data: {
          content: '{"text":"hello thread"}',
          msg_type: 'text',
          reply_in_thread: true,
          uuid: 'delivery-thread'
        }
  })
})

test('FeishuTransportPlugin send uses user receive id types for direct messages', async () => {
  const createCalls: unknown[] = []

  class FakeEventDispatcher {
    constructor(_params: Record<string, unknown>) {}
    register(): this {
      return this
    }
  }

  class FakeWSClient {
    constructor(_params: Record<string, unknown>) {}
    async start(): Promise<void> {
      return undefined
    }
    close(): void {
      return undefined
    }
  }

  class FakeClient {
    readonly im = {
      v1: {
        message: {
          create: async (payload: unknown) => {
            createCalls.push(payload)
            return { code: 0, msg: 'ok', data: { message_id: 'om_created' } }
          },
          reply: async () => ({ code: 0, msg: 'ok', data: { message_id: 'om_replied' } })
        }
      }
    }

    constructor(_params: Record<string, unknown>) {}
  }

  const plugin = new FeishuTransportPlugin({
    logger: noopLogger,
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(accountId, {
        enabled: true,
        config: { appId: 'cli_test' },
        secrets: { appSecret: 'secret_test' }
      }),
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      LoggerLevel: { info: 3 }
    }
  })

  const result = await plugin.send({
    deliveryId: 'delivery-dm',
    conversationId: 'conversation-1',
    bindingId: 'binding-1',
    transportId: 'feishu',
    accountId: 'default',
    audience: {
      kind: 'user',
      chatKind: 'dm',
      externalChatId: 'ou_alice',
      externalUserId: 'ou_alice',
      externalThreadId: null
    },
    payload: {
      kind: 'text',
      text: 'hello dm'
    },
    policy: {
      preferThread: false,
      splitLongText: true,
      allowCardFallback: true
    }
  })

  assert.equal(result.status, 'sent')
  assert.deepEqual(createCalls, [
    {
      params: {
        receive_id_type: 'open_id'
      },
      data: {
        receive_id: 'ou_alice',
        msg_type: 'text',
        content: '{"text":"hello dm"}',
        uuid: 'delivery-dm'
      }
    }
  ])
})
