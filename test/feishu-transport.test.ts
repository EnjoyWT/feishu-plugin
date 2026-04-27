import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FeishuTransportPlugin,
  feishuEventToInboundEnvelope,
  resolveFeishuAccountConfig
} from '../src/feishu-transport.js'
import {
  TransportConnectError,
  type DeliveryCommand,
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

test('feishuEventToInboundEnvelope maps thread routing and reply target separately', () => {
  const envelope = feishuEventToInboundEnvelope(
    {
      tenant_key: 'tenant_a',
      sender: {
        sender_id: {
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

  assert.ok(envelope)
  assert.equal(envelope?.channelKind, 'thread')
  assert.equal(envelope?.externalThreadId, 'om_root')
  assert.equal(envelope?.routingKey, 'feishu:default:tenant_a:oc_chat:omt_thread:thread')
  assert.equal(envelope?.text, 'hello from thread')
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
  plugin.onInbound(async (envelope) => {
    received.push(envelope.externalMessageId)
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

  const chatCommand: DeliveryCommand = {
        deliveryId: 'delivery-chat',
        conversationId: 'conversation-1',
        bindingId: 'binding-1',
        transportId: 'feishu',
        transportAccountId: 'default',
        externalChatId: 'oc_chat',
        externalThreadId: null,
        mode: 'send',
        payload: {
          text: 'hello chat'
        }
      }

  const threadCommand: DeliveryCommand = {
        deliveryId: 'delivery-thread',
        conversationId: 'conversation-1',
        bindingId: 'binding-1',
        transportId: 'feishu',
        transportAccountId: 'default',
        externalChatId: 'oc_chat',
        externalThreadId: 'om_root',
        mode: 'edit',
        payload: {
          text: 'hello thread'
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
  assert.equal(threadResult.degradeMode, 'text_fallback')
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
