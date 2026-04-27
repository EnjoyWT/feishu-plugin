import * as Lark from '@larksuiteoapi/node-sdk'
import { TransportConnectError } from './piagent-types.js'
import type {
  DeliveryCommand,
  DeliveryResult,
  InboundEnvelope,
  PluginLogger,
  PluginManifest,
  TransportAccountStatusChange,
  TransportCapabilities,
  TransportPluginAccountRuntimeConfig,
  TransportInboundHandler,
  TransportPlugin
} from './piagent-types.js'

export const FEISHU_TRANSPORT_ID = 'feishu'
export const FEISHU_MAX_TEXT_LENGTH = 150 * 1024

const INBOUND_DEDUPE_TTL_MS = 10 * 60 * 1000
const INBOUND_DEDUPE_MAX_SIZE = 2048

type FeishuApiClient = {
  im?: {
    v1?: {
      message?: {
        create?: (payload?: unknown) => Promise<FeishuApiResponse>
        reply?: (payload?: unknown) => Promise<FeishuApiResponse>
      }
    }
    message?: {
      create?: (payload?: unknown) => Promise<FeishuApiResponse>
      reply?: (payload?: unknown) => Promise<FeishuApiResponse>
    }
  }
}

type FeishuWsClient = {
  start(params: { eventDispatcher: unknown }): Promise<void>
  close(params?: { force?: boolean }): void
}

type FeishuEventDispatcherLike = {
  register(handlers: Record<string, (data: unknown) => unknown>): unknown
}

type FeishuSdkLike = {
  Client: new (params: Record<string, unknown>) => FeishuApiClient
  WSClient: new (params: Record<string, unknown>) => FeishuWsClient
  EventDispatcher: new (
    params: Record<string, unknown>
  ) => FeishuEventDispatcherLike
  Domain?: {
    Feishu?: unknown
    Lark?: unknown
  }
  LoggerLevel?: {
    info?: number
  }
}

type FeishuApiResponse = {
  code?: number
  msg?: string
  data?: {
    message_id?: string
    root_id?: string
    parent_id?: string
    thread_id?: string
  }
}

export type FeishuMessageReceiveEvent = {
  event_id?: string
  tenant_key?: string
  sender: {
    sender_id?: {
      union_id?: string
      user_id?: string
      open_id?: string
    }
    sender_type: string
    tenant_key?: string
  }
  message: {
    message_id: string
    root_id?: string
    parent_id?: string
    create_time: string
    update_time?: string
    chat_id: string
    thread_id?: string
    chat_type: string
    message_type: string
    content: string
    mentions?: Array<{
      key: string
      id: {
        union_id?: string
        user_id?: string
        open_id?: string
      }
      name: string
      tenant_key?: string
    }>
    user_agent?: string
  }
}

export type FeishuInboundContext = {
  accountId: string
  allowedChatIds?: Set<string> | null
  groupAtOnly?: boolean
  includeBotMessages?: boolean
}

export type FeishuAccountConfig = {
  accountId: string
  appId: string
  appSecret: string
  allowedChatIds: Set<string> | null
  groupAtOnly: boolean
  includeBotMessages: boolean
  domain?: 'feishu' | 'lark'
}

type ConnectedFeishuAccount = {
  config: FeishuAccountConfig
  client: FeishuApiClient
  wsClient: FeishuWsClient
  recentInboundMessageIds: Map<string, number>
}

type FeishuFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type FeishuTransportOptions = {
  logger?: PluginLogger
  sdk?: FeishuSdkLike
  now?: () => number
  fetchImpl?: FeishuFetch
  resolveAccountConfig?: (accountId: string) => FeishuAccountConfig
}

const noopLogger: PluginLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
}

const FEISHU_OPEN_BASE_URLS = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com'
} as const

const readRuntimeString = (
  runtimeConfig: TransportPluginAccountRuntimeConfig | null | undefined,
  key: string
): string | null => {
  const configValue = runtimeConfig?.config[key]
  if (typeof configValue === 'string' && configValue.trim())
    return configValue.trim()

  const secretValue = runtimeConfig?.secrets[key]
  if (typeof secretValue === 'string' && secretValue.trim())
    return secretValue.trim()

  return null
}

const parseBooleanString = (
  value: string | null | undefined,
  fallback: boolean
): boolean => {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!normalized) return fallback
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return fallback
}

const parseBooleanConfig = (
  value: string | number | boolean | null | undefined,
  fallback: boolean
): boolean => {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (value === 1) return true
    if (value === 0) return false
  }
  return parseBooleanString(typeof value === 'string' ? value : null, fallback)
}

export const parseCsvSet = (value: string | null): Set<string> | null => {
  const items = String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)

  return items.length > 0 ? new Set(items) : null
}

export const resolveFeishuAccountConfig = (
  accountId: string,
  runtimeConfig?: TransportPluginAccountRuntimeConfig | null
): FeishuAccountConfig => {
  const appId = readRuntimeString(runtimeConfig, 'appId')
  const appSecret = readRuntimeString(runtimeConfig, 'appSecret')
  if (!appId || !appSecret) {
    throw new TransportConnectError(
      `Feishu app credentials are not configured for account "${accountId}". ` +
        'Save App ID/App Secret in plugin settings.',
      {
        code: 'missing_credentials',
        retryable: false
      }
    )
  }

  const domainValue = readRuntimeString(runtimeConfig, 'domain')
  const normalizedDomain =
    domainValue?.trim().toLowerCase() === 'lark'
      ? 'lark'
      : domainValue?.trim().toLowerCase() === 'feishu'
        ? 'feishu'
        : undefined
  const allowedChatIdsValue = readRuntimeString(runtimeConfig, 'allowedChatIds')

  return {
    accountId,
    appId,
    appSecret,
    allowedChatIds: parseCsvSet(allowedChatIdsValue),
    groupAtOnly: parseBooleanConfig(runtimeConfig?.config.groupAtOnly, false),
    includeBotMessages: parseBooleanConfig(runtimeConfig?.config.includeBotMessages, false),
    domain: normalizedDomain
  }
}

const safeJsonParse = <T>(value: string): T | null => {
  try {
    return JSON.parse(value) as T
  } catch {
    return null
  }
}

const normalizeText = (value: string): string =>
  value.replace(/\r\n/g, '\n').trim()

const stripLeadingMentionPlaceholders = (value: string): string => {
  const stripped = normalizeText(value)
    .replace(/^(?:@_user_\d+\s*)+/i, '')
    .trim()
  return stripped || normalizeText(value)
}

const collectTextNodes = (
  value: unknown,
  results: string[] = [],
  depth = 0
): string[] => {
  if (depth > 8 || value == null) return results

  if (typeof value === 'string') {
    const normalized = normalizeText(value)
    if (normalized) results.push(normalized)
    return results
  }

  if (Array.isArray(value)) {
    for (const item of value) collectTextNodes(item, results, depth + 1)
    return results
  }

  if (typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      if (key === 'text' || key === 'content' || key === 'title') {
        collectTextNodes(nested, results, depth + 1)
      } else if (depth < 4) {
        collectTextNodes(nested, results, depth + 1)
      }
    }
  }

  return results
}

const extractInboundText = (
  messageType: string,
  rawContent: string
): string | null => {
  const parsed = safeJsonParse<unknown>(rawContent)
  if (messageType === 'text') {
    const text =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).text
        : null
    if (typeof text === 'string') return stripLeadingMentionPlaceholders(text)
  }

  const collected = parsed ? [...new Set(collectTextNodes(parsed))] : []
  const synthesized = normalizeText(collected.join('\n'))
  if (synthesized) return stripLeadingMentionPlaceholders(synthesized)

  if (
    messageType === 'image' ||
    messageType === 'file' ||
    messageType === 'audio' ||
    messageType === 'media' ||
    messageType === 'sticker' ||
    messageType === 'interactive'
  ) {
    return `[feishu:${messageType}]`
  }

  return null
}

const resolveChannelKind = (
  chatType: string | undefined,
  threadRoutingId: string | null
): InboundEnvelope['channelKind'] | null => {
  if (threadRoutingId) return 'thread'
  if (chatType === 'p2p') return 'dm'
  if (chatType === 'group') return 'group'
  return null
}

const extractSenderId = (event: FeishuMessageReceiveEvent): string | null =>
  event.sender.sender_id?.open_id?.trim() ||
  event.sender.sender_id?.user_id?.trim() ||
  event.sender.sender_id?.union_id?.trim() ||
  null

const normalizeReceivedAt = (value: string | number | undefined): string => {
  const timestamp = Number(value ?? 0)
  if (Number.isFinite(timestamp) && timestamp > 0) {
    return new Date(timestamp).toISOString()
  }
  return new Date().toISOString()
}

const buildRoutingKey = (
  accountId: string,
  tenantKey: string | undefined,
  chatId: string,
  threadRoutingId: string | null,
  channelKind: InboundEnvelope['channelKind']
): string =>
  [
    'feishu',
    accountId,
    tenantKey?.trim() || '-',
    chatId,
    threadRoutingId || '-',
    channelKind
  ].join(':')

const contentLooksMentioned = (
  rawContent: string,
  mentionCount: number
): boolean => mentionCount > 0 || rawContent.includes('@_user_')

export const feishuEventToInboundEnvelope = (
  event: FeishuMessageReceiveEvent,
  context: FeishuInboundContext
): InboundEnvelope | null => {
  const messageId = String(event.message?.message_id ?? '').trim()
  const chatId = String(event.message?.chat_id ?? '').trim()
  if (!messageId || !chatId) return null

  if (context.allowedChatIds && !context.allowedChatIds.has(chatId)) return null

  const senderType = String(event.sender?.sender_type ?? '')
    .trim()
    .toLowerCase()
  if (!context.includeBotMessages && senderType === 'bot') return null

  const threadRoutingId = String(event.message.thread_id ?? '').trim() || null
  const channelKind = resolveChannelKind(
    event.message.chat_type,
    threadRoutingId
  )
  if (!channelKind) return null

  if (
    channelKind === 'group' &&
    context.groupAtOnly &&
    !contentLooksMentioned(
      event.message.content,
      event.message.mentions?.length ?? 0
    )
  ) {
    return null
  }

  const text = extractInboundText(
    event.message.message_type,
    event.message.content
  )
  if (!text) return null

  const replyTargetMessageId =
    String(event.message.root_id ?? '').trim() ||
    (threadRoutingId ? messageId : null)

  return {
    envelopeId: `feishu-message:${messageId}`,
    transportId: FEISHU_TRANSPORT_ID,
    transportAccountId: context.accountId,
    externalMessageId: messageId,
    externalChatId: chatId,
    externalThreadId: replyTargetMessageId,
    externalUserId: extractSenderId(event),
    channelKind,
    receivedAt: normalizeReceivedAt(event.message.create_time),
    text,
    routingKey: buildRoutingKey(
      context.accountId,
      event.tenant_key || event.sender.tenant_key,
      chatId,
      threadRoutingId,
      channelKind
    )
  }
}

const extractOutgoingText = (payload: unknown): string => {
  if (typeof payload === 'string') return normalizeText(payload)
  if (!payload || typeof payload !== 'object') return ''

  const record = payload as Record<string, unknown>
  if (typeof record.text === 'string') return normalizeText(record.text)
  if (typeof record.content === 'string') return normalizeText(record.content)

  return ''
}

const formatUnknown = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack || value.message
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

const resolveMessageApi = (
  client: FeishuApiClient
): {
  create: (payload?: unknown) => Promise<FeishuApiResponse>
  reply: (payload?: unknown) => Promise<FeishuApiResponse>
} => {
  const messageApi = client.im?.v1?.message ?? client.im?.message
  if (
    typeof messageApi?.create !== 'function' ||
    typeof messageApi.reply !== 'function'
  ) {
    throw new Error(
      'Feishu SDK client does not expose message.create/message.reply APIs'
    )
  }

  return {
    create: messageApi.create.bind(messageApi),
    reply: messageApi.reply.bind(messageApi)
  }
}

const assertApiSuccess = (
  action: string,
  response: FeishuApiResponse
): FeishuApiResponse => {
  if ((response.code ?? 0) !== 0) {
    throw new Error(
      `${action} failed (${response.code ?? 'unknown'}): ${response.msg || 'Unknown error'}`
    )
  }

  return response
}

const buildDeliveryUuid = (deliveryId: string): string => {
  const normalized = deliveryId.trim().replace(/[^a-zA-Z0-9._-]+/g, '-')
  return normalized.slice(0, 50) || 'piagent-feishu-delivery'
}

const pruneRecentInboundIds = (
  seen: Map<string, number>,
  now: number
): void => {
  for (const [messageId, timestamp] of seen.entries()) {
    if (now - timestamp > INBOUND_DEDUPE_TTL_MS) seen.delete(messageId)
  }

  while (seen.size > INBOUND_DEDUPE_MAX_SIZE) {
    const oldest = seen.keys().next().value
    if (!oldest) break
    seen.delete(oldest)
  }
}

const rememberInboundMessage = (
  seen: Map<string, number>,
  messageId: string,
  now: number
): boolean => {
  pruneRecentInboundIds(seen, now)
  if (seen.has(messageId)) return false
  seen.set(messageId, now)
  return true
}

export class FeishuTransportPlugin implements TransportPlugin {
  readonly metadata = {
    id: FEISHU_TRANSPORT_ID,
    displayName: 'Feishu',
    version: '0.1.0'
  }

  private readonly handlers = new Set<TransportInboundHandler>()
  private readonly accountStatusHandlers = new Set<
    (status: TransportAccountStatusChange) => Promise<void> | void
  >()
  private readonly accounts = new Map<string, ConnectedFeishuAccount>()
  private readonly accountRuntimeStates = new Map<
    string,
    TransportAccountStatusChange['state']
  >()
  private readonly sdk: FeishuSdkLike
  private readonly logger: PluginLogger
  private readonly now: () => number
  private readonly fetchImpl: FeishuFetch
  private readonly resolveAccountConfig: (
    accountId: string
  ) => FeishuAccountConfig
  private inboundQueue = Promise.resolve()

  constructor(options: FeishuTransportOptions = {}) {
    this.sdk = options.sdk ?? (Lark as unknown as FeishuSdkLike)
    this.logger = options.logger ?? noopLogger
    this.now = options.now ?? (() => Date.now())
    if (typeof options.fetchImpl === 'function') this.fetchImpl = options.fetchImpl
    else if (typeof globalThis.fetch === 'function') this.fetchImpl = globalThis.fetch.bind(globalThis)
    else throw new Error('Fetch API is not available for Feishu transport validation')
    this.resolveAccountConfig =
      options.resolveAccountConfig ?? resolveFeishuAccountConfig
  }

  getCapabilities(): TransportCapabilities {
    return {
      canEditMessage: false,
      canStreamByEdit: false,
      canRenderButtons: false,
      canRenderRichCards: false,
      canReplyInThread: true,
      canUploadImage: false,
      canUploadFile: false,
      canCollectStructuredForm: false,
      maxTextLength: FEISHU_MAX_TEXT_LENGTH
    }
  }

  async validateAccount(accountId: string): Promise<void> {
    const config = this.resolveAccountConfig(accountId)
    const accessToken = await this.fetchTenantAccessToken(config)
    await this.fetchBotInfo(config, accessToken)
  }

  async connect(accountId: string): Promise<void> {
    if (this.accounts.has(accountId)) return
    this.emitAccountStatus({
      accountId,
      state: 'connecting',
      error: null,
      errorCode: null
    })

    let wsClient: FeishuWsClient | null = null
    try {
      const config = this.resolveAccountConfig(accountId)
      const client = this.createApiClient(accountId, config)
      wsClient = this.createWsClient(accountId, config)
      const account: ConnectedFeishuAccount = {
        config,
        client,
        wsClient,
        recentInboundMessageIds: new Map()
      }

      this.accounts.set(accountId, account)

      const eventDispatcher = new this.sdk.EventDispatcher({}).register({
        'im.message.receive_v1': async (data: unknown) => {
          const connected = this.accounts.get(accountId)
          if (!connected) return

          const envelope = feishuEventToInboundEnvelope(
            data as FeishuMessageReceiveEvent,
            {
              accountId,
              allowedChatIds: connected.config.allowedChatIds,
              groupAtOnly: connected.config.groupAtOnly,
              includeBotMessages: connected.config.includeBotMessages
            }
          )

          if (!envelope) return

          const remembered = rememberInboundMessage(
            connected.recentInboundMessageIds,
            envelope.externalMessageId,
            this.now()
          )
          if (!remembered) return

          this.enqueueInbound(envelope)
        }
      })

      await wsClient.start({ eventDispatcher })
      this.logger.info(`Feishu transport started for account ${accountId}`, {
        domain: config.domain ?? 'feishu'
      })
    } catch (error) {
      this.accounts.delete(accountId)
      try {
        wsClient?.close({ force: true })
      } catch {
        // ignore close errors on failed startup
      }
      const failure = this.resolveConnectFailure(error)
      this.emitAccountStatus({
        accountId,
        state: failure.state,
        error: failure.message,
        errorCode: failure.errorCode
      })
      throw this.toConnectError(error, failure)
    }
  }

  private async fetchTenantAccessToken(
    config: FeishuAccountConfig
  ): Promise<string> {
    const response = await this.fetchImpl(
      `${this.resolveOpenBaseUrl(config.domain)}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          app_id: config.appId,
          app_secret: config.appSecret
        })
      }
    )

    const payload = (await response.json().catch(() => null)) as
      | {
          code?: number
          msg?: string
          tenant_access_token?: string
        }
      | null

    const token = payload?.tenant_access_token?.trim()
    if (response.ok && payload?.code === 0 && token) return token

    const message = payload?.msg?.trim() || response.statusText || 'Failed to fetch tenant access token'
    throw new TransportConnectError(`Feishu credential validation failed: ${message}`, {
      code: 'invalid_credentials',
      retryable: false
    })
  }

  private async fetchBotInfo(
    config: FeishuAccountConfig,
    accessToken: string
  ): Promise<void> {
    const response = await this.fetchImpl(
      `${this.resolveOpenBaseUrl(config.domain)}/open-apis/bot/v3/info`,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json'
        }
      }
    )

    const payload = (await response.json().catch(() => null)) as
      | {
          code?: number
          msg?: string
          bot?: {
            app_name?: string
            bot_name?: string
          }
        }
      | null

    if (response.ok && payload?.code === 0) return

    const message = payload?.msg?.trim() || response.statusText || 'Failed to fetch bot info'
    throw new TransportConnectError(`Feishu bot probe failed: ${message}`, {
      code: 'bot_probe_failed',
      retryable: false
    })
  }

  async disconnect(accountId: string): Promise<void> {
    const account = this.accounts.get(accountId)
    if (!account) return

    this.accounts.delete(accountId)
    try {
      account.wsClient.close({ force: true })
    } catch (error) {
      this.logger.warn(
        `Feishu transport close failed for account ${accountId}`,
        error
      )
    }
    this.emitAccountStatus({
      accountId,
      state: 'disconnected',
      error: null,
      errorCode: null
    })
  }

  async send(command: DeliveryCommand): Promise<DeliveryResult> {
    const text = extractOutgoingText(command.payload)
    if (!text) {
      return {
        status: 'failed',
        error: 'Feishu transport requires a text payload'
      }
    }

    const client = this.getOrCreateApiClient(command.transportAccountId)
    const messageApi = resolveMessageApi(client)
    const content = JSON.stringify({ text })
    const uuid = buildDeliveryUuid(command.deliveryId)
    const degradeMode = command.mode === 'send' ? 'native' : 'text_fallback'

    if (command.externalThreadId) {
      const response = assertApiSuccess(
        'Feishu message.reply',
        await messageApi.reply({
          path: {
            message_id: command.externalThreadId
          },
          data: {
            content,
            msg_type: 'text',
            reply_in_thread: true,
            uuid
          }
        })
      )

      return {
        status: 'sent',
        externalMessageId: response.data?.message_id ?? null,
        degradeMode,
        raw: response
      }
    }

    const response = assertApiSuccess(
      'Feishu message.create',
      await messageApi.create({
        params: {
          receive_id_type: 'chat_id'
        },
        data: {
          receive_id: command.externalChatId,
          msg_type: 'text',
          content,
          uuid
        }
      })
    )

    return {
      status: 'sent',
      externalMessageId: response.data?.message_id ?? null,
      degradeMode,
      raw: response
    }
  }

  onInbound(handler: TransportInboundHandler): () => void {
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }

  onAccountStatusChange(
    handler: (status: TransportAccountStatusChange) => Promise<void> | void
  ): () => void {
    this.accountStatusHandlers.add(handler)
    return () => this.accountStatusHandlers.delete(handler)
  }

  private enqueueInbound(envelope: InboundEnvelope): void {
    this.inboundQueue = this.inboundQueue
      .catch(() => undefined)
      .then(async () => {
        for (const handler of this.handlers) {
          await handler(envelope)
        }
      })
      .catch((error) => {
        this.logger.error('Feishu inbound dispatch failed', error)
      })
  }

  private getOrCreateApiClient(accountId: string): FeishuApiClient {
    return (
      this.accounts.get(accountId)?.client ??
      this.createApiClient(accountId, this.resolveAccountConfig(accountId))
    )
  }

  private createApiClient(
    accountId: string,
    config: FeishuAccountConfig
  ): FeishuApiClient {
    return new this.sdk.Client(this.buildSdkConfig(accountId, config))
  }

  private createWsClient(
    accountId: string,
    config: FeishuAccountConfig
  ): FeishuWsClient {
    return new this.sdk.WSClient({
      ...this.buildSdkConfig(accountId, config),
      autoReconnect: true
    })
  }

  private buildSdkConfig(
    accountId: string,
    config: FeishuAccountConfig
  ): Record<string, unknown> {
    return {
      appId: config.appId,
      appSecret: config.appSecret,
      domain: this.resolveSdkDomain(config.domain),
      logger: this.createSdkLogger(accountId),
      loggerLevel: this.sdk.LoggerLevel?.info
    }
  }

  private createSdkLogger(accountId: string) {
    const emit = (level: keyof PluginLogger, parts: unknown[]) => {
      const message = parts.map(formatUnknown).join(' ')
      this.handleSdkLog(accountId, message)
      this.logger[level](message)
    }

    return {
      error: (...parts: unknown[]) => emit('error', parts),
      warn: (...parts: unknown[]) => emit('warn', parts),
      info: (...parts: unknown[]) => emit('info', parts),
      debug: (...parts: unknown[]) => emit('debug', parts),
      trace: (...parts: unknown[]) => emit('debug', parts)
    }
  }

  private handleSdkLog(accountId: string, message: string): void {
    const normalized = message.trim().toLowerCase()
    if (!normalized) return

    if (normalized.includes('invalid url')) {
      this.emitAccountStatus({
        accountId,
        state: 'fatal',
        error: message,
        errorCode: 'invalid_url'
      })
      return
    }

    if (!normalized.includes('[ws]')) return

    if (normalized.includes('ws client ready')) {
      this.emitAccountStatus({
        accountId,
        state: 'connected',
        error: null,
        errorCode: null
      })
      return
    }

    if (normalized.includes('ws client closed manually')) {
      this.emitAccountStatus({
        accountId,
        state: 'disconnected',
        error: null,
        errorCode: null
      })
      return
    }

    if (normalized.includes('connect failed')) {
      if (this.accountRuntimeStates.get(accountId) === 'fatal') return
      this.emitAccountStatus({
        accountId,
        state: 'retrying',
        error: message,
        errorCode: null
      })
    }
  }

  private emitAccountStatus(status: TransportAccountStatusChange): void {
    const previousState = this.accountRuntimeStates.get(status.accountId)
    if (
      previousState === status.state &&
      (status.state === 'connecting' ||
        status.state === 'connected' ||
        status.state === 'disconnected')
    ) {
      return
    }

    this.accountRuntimeStates.set(status.accountId, status.state)
    for (const handler of this.accountStatusHandlers) {
      void handler(status)
    }
  }

  private resolveConnectFailure(error: unknown): {
    state: Extract<TransportAccountStatusChange['state'], 'retrying' | 'fatal'>
    errorCode: string | null
    retryable: boolean
    message: string
  } {
    const message =
      error instanceof Error ? error.message : String(error ?? 'Unknown error')

    if (
      error instanceof Error &&
      'retryable' in error &&
      typeof (error as TransportConnectError).retryable === 'boolean'
    ) {
      const connectError = error as TransportConnectError
      return {
        state: connectError.retryable ? 'retrying' : 'fatal',
        errorCode: connectError.code,
        retryable: connectError.retryable,
        message: connectError.message
      }
    }

    const normalized = message.toLowerCase()
    if (
      normalized.includes('not configured') ||
      normalized.includes('missing credentials') ||
      normalized.includes('invalid url')
    ) {
      return {
        state: 'fatal',
        errorCode: normalized.includes('invalid url')
          ? 'invalid_url'
          : 'missing_credentials',
        retryable: false,
        message
      }
    }

    return {
      state: 'retrying',
      errorCode: null,
      retryable: true,
      message
    }
  }

  private toConnectError(
    error: unknown,
    failure: ReturnType<FeishuTransportPlugin['resolveConnectFailure']>
  ): Error {
    if (error instanceof Error && 'retryable' in error) return error
    return new TransportConnectError(failure.message, {
      code: failure.errorCode ?? undefined,
      retryable: failure.retryable,
      cause: error
    })
  }

  private resolveSdkDomain(domain: FeishuAccountConfig['domain']): unknown {
    if (domain === 'lark') {
      return this.sdk.Domain?.Lark ?? 'https://open.larksuite.com'
    }
    return this.sdk.Domain?.Feishu ?? 'https://open.feishu.cn'
  }

  private resolveOpenBaseUrl(domain: FeishuAccountConfig['domain']): string {
    return FEISHU_OPEN_BASE_URLS[domain === 'lark' ? 'lark' : 'feishu']
  }
}

export const FEISHU_TRANSPORT_MANIFEST: PluginManifest = {
  id: FEISHU_TRANSPORT_ID,
  kind: 'transport',
  apiVersion: '1',
  version: '0.1.0',
  entry: './dist/index.mjs',
  displayName: 'Feishu',
  description:
    'Feishu IM transport plugin using long connection event delivery and bot message APIs.',
  permissions: {
    network: ['open.feishu.cn', 'open.larksuite.com']
  },
  contributes: {
    transport: {},
    settings: {
      scope: 'transport_account',
      supportsMultipleAccounts: false,
      fields: [
        {
          key: 'appId',
          type: 'text',
          label: 'App ID',
          required: true,
          placeholder: 'cli_xxx',
          description: 'Feishu/Lark app ID from the developer console.'
        },
        {
          key: 'appSecret',
          type: 'secret',
          label: 'App Secret',
          required: true,
          description: 'Feishu/Lark app secret from the developer console.'
        },
        {
          key: 'allowedChatIds',
          type: 'text',
          label: 'Allowed Chat IDs',
          placeholder: 'oc_xxx,oc_yyy',
          description:
            'Optional comma-separated chat IDs. Leave empty to accept all chats.'
        },
        {
          key: 'groupAtOnly',
          type: 'boolean',
          label: 'Group @ Only',
          defaultValue: false,
          description: 'Only handle group messages that mention the bot.'
        },
        {
          key: 'includeBotMessages',
          type: 'boolean',
          label: 'Include Bot Messages',
          defaultValue: false,
          description:
            'Include messages sent by bots. Usually keep this disabled.'
        },
        {
          key: 'domain',
          type: 'select',
          label: 'Domain',
          defaultValue: 'feishu',
          options: [
            { value: 'feishu', label: 'Feishu' },
            { value: 'lark', label: 'Lark' }
          ],
          description:
            'Use Feishu for China mainland tenants, Lark for global tenants.'
        }
      ]
    }
  }
}
