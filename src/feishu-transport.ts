import * as Lark from '@larksuiteoapi/node-sdk'
import { TransportConnectError } from './piagent-types.js'
import type {
  ImDeliveryCommand,
  ImDeliveryPayload,
  ImDeliveryResult,
  ImMessageType,
  ImPluginDiagnostics,
  ImSessionScope,
  ImTransportCapabilities,
  ImTransportInboundEvent,
  PluginLogger,
  PluginManifest,
  TransportAccountStatusChange,
  TransportPluginAccountRuntimeConfig,
  ImTransportPlugin,
  TransportTargetEntry,
  TransportTargetListQuery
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
      chat?: FeishuChatApi
    }
    message?: {
      create?: (payload?: unknown) => Promise<FeishuApiResponse>
      reply?: (payload?: unknown) => Promise<FeishuApiResponse>
    }
    chat?: FeishuChatApi
  }
  contact?: {
    v3?: {
      user?: FeishuContactUserApi
    }
    user?: FeishuContactUserApi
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

type FeishuMessageResponseData = {
  message_id?: string
  root_id?: string
  parent_id?: string
  thread_id?: string
}

type FeishuChatItem = {
  chat_id?: string
  name?: string
  description?: string
  chat_status?: string
  external?: boolean
  tenant_key?: string
  labels?: string[]
}

type FeishuChatListData = {
  items?: FeishuChatItem[]
  page_token?: string
  has_more?: boolean
}

type FeishuContactUserStatus = {
  is_frozen?: boolean
  is_resigned?: boolean
  is_activated?: boolean
  is_exited?: boolean
  is_unjoin?: boolean
}

type FeishuContactUserItem = {
  union_id?: string
  user_id?: string
  open_id?: string
  name?: string
  en_name?: string
  nickname?: string
  email?: string
  mobile?: string
  mobile_visible?: boolean
  status?: FeishuContactUserStatus
  job_title?: string
  description?: string
  department_ids?: string[]
}

type FeishuContactBatchUserItem = {
  user_id?: string
  email?: string
  mobile?: string
  status?: FeishuContactUserStatus
}

type FeishuContactUserListData = {
  items?: FeishuContactUserItem[]
  page_token?: string
  has_more?: boolean
}

type FeishuContactBatchGetIdData = {
  user_list?: FeishuContactBatchUserItem[]
}

type FeishuApiResponse<TData = FeishuMessageResponseData> = {
  code?: number
  msg?: string
  data?: TData
}

type FeishuChatApi = {
  list?: (payload?: unknown) => Promise<FeishuApiResponse<FeishuChatListData>>
  search?: (payload?: unknown) => Promise<FeishuApiResponse<FeishuChatListData>>
}

type FeishuContactUserApi = {
  batchGetId?: (
    payload?: unknown
  ) => Promise<FeishuApiResponse<FeishuContactBatchGetIdData>>
  list?: (
    payload?: unknown
  ) => Promise<FeishuApiResponse<FeishuContactUserListData>>
}

type FeishuReceiveIdType =
  | 'open_id'
  | 'user_id'
  | 'union_id'
  | 'email'
  | 'chat_id'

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

type FeishuMentionItem = NonNullable<
  FeishuMessageReceiveEvent['message']['mentions']
>[number]

export type FeishuInboundContext = {
  accountId: string
  appId?: string | null
  allowedChatIds?: Set<string> | null
  groupAtOnly?: boolean
  includeBotMessages?: boolean
}

type FeishuInboundDropReason =
  | 'missing_message_or_chat'
  | 'chat_not_allowed'
  | 'bot_message_ignored'
  | 'unsupported_channel_kind'
  | 'group_at_required'
  | 'empty_or_unsupported_content'

type FeishuInboundEventResult = {
  event: ImTransportInboundEvent | null
  dropReason?: FeishuInboundDropReason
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

const resolveChatKind = (
  chatType: string | undefined
): ImTransportInboundEvent['chat']['kind'] | null => {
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

const contentLooksMentioned = (
  rawContent: string,
  mentionCount: number
): boolean => mentionCount > 0 || rawContent.includes('@_user_')

const resolveInboundMessageType = (messageType: string): ImMessageType => {
  if (messageType === 'text') return 'text'
  if (messageType === 'post') return 'rich_text'
  if (messageType === 'image') return 'image'
  if (messageType === 'file') return 'file'
  if (messageType === 'interactive') return 'card_callback'
  return 'system'
}

const resolveDefaultSessionScope = (
  chatKind: ImTransportInboundEvent['chat']['kind'],
  threadId: string | null
): ImSessionScope => {
  if (threadId) return 'thread_shared'
  if (chatKind === 'dm') return 'dm'
  return 'group_per_member'
}

const normalizeMentionId = (
  mention: FeishuMentionItem
): string =>
  String(
    mention.id?.open_id ??
      mention.id?.user_id ??
      mention.id?.union_id ??
      mention.key ??
      ''
  ).trim()

const normalizeMentions = (
  mentions: FeishuMessageReceiveEvent['message']['mentions'] | undefined
): ImTransportInboundEvent['message']['mentions'] => {
  const normalized = (mentions ?? [])
    .map((mention) => {
      const id = normalizeMentionId(mention)
      if (!id) return null
      const name = String(mention.name ?? '').trim()
      return {
        id,
        ...(name ? { name } : {})
      }
    })
    .filter((mention): mention is NonNullable<typeof mention> => Boolean(mention))
  return normalized.length > 0 ? normalized : undefined
}

const inboundEventLogMeta = (
  accountId: string,
  event: FeishuMessageReceiveEvent
): Record<string, string> => ({
  accountId,
  messageId: String(event.message?.message_id ?? '').trim() || '-',
  chatId: String(event.message?.chat_id ?? '').trim() || '-',
  chatType: String(event.message?.chat_type ?? '').trim() || '-',
  messageType: String(event.message?.message_type ?? '').trim() || '-',
  senderType: String(event.sender?.sender_type ?? '').trim() || '-'
})

const buildFeishuInboundEventResult = (
  event: FeishuMessageReceiveEvent,
  context: FeishuInboundContext
): FeishuInboundEventResult => {
  const messageId = String(event.message?.message_id ?? '').trim()
  const chatId = String(event.message?.chat_id ?? '').trim()
  if (!messageId || !chatId) {
    return { event: null, dropReason: 'missing_message_or_chat' }
  }

  if (context.allowedChatIds && !context.allowedChatIds.has(chatId)) {
    return { event: null, dropReason: 'chat_not_allowed' }
  }

  const senderType = String(event.sender?.sender_type ?? '')
    .trim()
    .toLowerCase()
  if (!context.includeBotMessages && senderType === 'bot') {
    return { event: null, dropReason: 'bot_message_ignored' }
  }

  const threadRoutingId = String(event.message.thread_id ?? '').trim() || null
  const chatKind = resolveChatKind(event.message.chat_type)
  if (!chatKind) {
    return { event: null, dropReason: 'unsupported_channel_kind' }
  }

  if (
    chatKind === 'group' &&
    !threadRoutingId &&
    context.groupAtOnly &&
    !contentLooksMentioned(
      event.message.content,
      event.message.mentions?.length ?? 0
    )
  ) {
    return { event: null, dropReason: 'group_at_required' }
  }

  const text = extractInboundText(
    event.message.message_type,
    event.message.content
  )
  if (!text) {
    return { event: null, dropReason: 'empty_or_unsupported_content' }
  }

  const replyTargetMessageId =
    String(event.message.root_id ?? '').trim() ||
    (threadRoutingId ? messageId : null)
  const replyToMessageId =
    String(event.message.parent_id ?? '').trim() ||
    String(event.message.root_id ?? '').trim() ||
    null
  const tenantId =
    String(event.tenant_key ?? '').trim() ||
    String(event.sender.tenant_key ?? '').trim() ||
    null
  const senderId = extractSenderId(event)
  if (!senderId) {
    return { event: null, dropReason: 'missing_message_or_chat' }
  }

  return {
    event: {
      id: `feishu-message:${messageId}`,
      transportId: FEISHU_TRANSPORT_ID,
      accountId: context.accountId,
      receivedAt: normalizeReceivedAt(event.message.create_time),
      platform: {
        tenantId,
        appId: context.appId ?? null,
        raw: event
      },
      chat: {
        id: chatId,
        kind: chatKind,
        tenantId
      },
      sender: {
        id: senderId,
        tenantId,
        unionId: event.sender.sender_id?.union_id ?? null,
        openId: event.sender.sender_id?.open_id ?? null,
        userId: event.sender.sender_id?.user_id ?? null,
        isBot: senderType === 'bot'
      },
      thread: threadRoutingId
        ? {
            id: threadRoutingId,
            rootMessageId: replyTargetMessageId,
            replyToMessageId
          }
        : null,
      message: {
        id: messageId,
        type: resolveInboundMessageType(event.message.message_type),
        text,
        mentions: normalizeMentions(event.message.mentions),
        raw: event.message
      },
      routingHint: {
        scope: resolveDefaultSessionScope(chatKind, threadRoutingId)
      }
    }
  }
}

export const feishuEventToInboundEvent = (
  event: FeishuMessageReceiveEvent,
  context: FeishuInboundContext
): ImTransportInboundEvent | null =>
  buildFeishuInboundEventResult(event, context).event

const extractOutgoingText = (
  payload: ImDeliveryPayload
): { text: string; degradeMode: string } => {
  if (payload.kind === 'text') {
    return { text: normalizeText(payload.text), degradeMode: 'native' }
  }
  if (payload.kind === 'markdown') {
    return {
      text: normalizeText(payload.fallbackText || payload.markdown),
      degradeMode: 'text_fallback'
    }
  }
  if (payload.kind === 'rich_card') {
    return {
      text: normalizeText(payload.fallbackText),
      degradeMode: 'text_fallback'
    }
  }
  if (payload.kind === 'interaction') {
    return {
      text: normalizeText(payload.prompt),
      degradeMode: 'text_fallback'
    }
  }
  if (payload.kind === 'file') {
    return {
      text: normalizeText(payload.fallbackText ?? '[feishu:file]'),
      degradeMode: 'text_fallback'
    }
  }
  return { text: '', degradeMode: 'unsupported' }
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

const resolveChatApi = (client: FeishuApiClient): FeishuChatApi => {
  const chatApi = client.im?.v1?.chat ?? client.im?.chat
  return {
    list:
      typeof chatApi?.list === 'function'
        ? chatApi.list.bind(chatApi)
        : undefined,
    search:
      typeof chatApi?.search === 'function'
        ? chatApi.search.bind(chatApi)
        : undefined
  }
}

const resolveContactUserApi = (client: FeishuApiClient): FeishuContactUserApi => {
  const userApi = client.contact?.v3?.user ?? client.contact?.user
  return {
    batchGetId:
      typeof userApi?.batchGetId === 'function'
        ? userApi.batchGetId.bind(userApi)
        : undefined,
    list:
      typeof userApi?.list === 'function'
        ? userApi.list.bind(userApi)
        : undefined
  }
}

const assertApiSuccess = <TData>(
  action: string,
  response: FeishuApiResponse<TData>
): FeishuApiResponse<TData> => {
  if ((response.code ?? 0) !== 0) {
    throw new Error(
      `${action} failed (${response.code ?? 'unknown'}): ${response.msg || 'Unknown error'}`
    )
  }

  return response
}

const normalizeListTargetLimit = (value: number | null | undefined): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 50
  return Math.max(1, Math.min(Math.trunc(value), 100))
}

const FEISHU_CONTACT_PAGE_SIZE = 100
const FEISHU_CONTACT_SEARCH_MAX_PAGES = 5

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MOBILE_PATTERN = /^\+?\d[\d\s().-]{5,}$/

const isEmailQuery = (value: string): boolean => EMAIL_PATTERN.test(value)

const isMobileQuery = (value: string): boolean =>
  MOBILE_PATTERN.test(value) && !value.includes('@')

const isDirectFeishuReceiverId = (value: string): boolean =>
  /^(?:ou|on|oc|u)_/.test(value)

const normalizeSearchable = (value: unknown): string =>
  String(value ?? '')
    .trim()
    .toLowerCase()

const hasInactiveUserStatus = (
  status: FeishuContactUserStatus | undefined
): boolean =>
  Boolean(
    status?.is_resigned ||
      status?.is_exited ||
      status?.is_unjoin ||
      status?.is_frozen
  )

const contactUserId = (
  item: FeishuContactUserItem | FeishuContactBatchUserItem
): string => {
  const record = item as FeishuContactUserItem
  return (
    String(record.open_id ?? '').trim() ||
    String(record.user_id ?? '').trim() ||
    String(record.union_id ?? '').trim()
  )
}

const normalizeContactDescription = (
  item: FeishuContactUserItem | FeishuContactBatchUserItem
): string | undefined => {
  const record = item as FeishuContactUserItem
  const parts = [
    record.email ? `email: ${String(record.email).trim()}` : '',
    record.mobile ? `mobile: ${String(record.mobile).trim()}` : '',
    record.job_title ? `title: ${String(record.job_title).trim()}` : '',
    record.description ? String(record.description).trim() : ''
  ].filter(Boolean)

  return parts.length > 0 ? parts.join(' · ') : undefined
}

const contactItemToTarget = (
  accountId: string,
  item: FeishuContactUserItem | FeishuContactBatchUserItem,
  fallbackTitle?: string
): TransportTargetEntry | null => {
  if (hasInactiveUserStatus(item.status)) return null

  const userId = contactUserId(item)
  if (!userId) return null

  const record = item as FeishuContactUserItem
  const title =
    String(record.name ?? '').trim() ||
    String(record.nickname ?? '').trim() ||
    String(record.en_name ?? '').trim() ||
    String(record.email ?? '').trim() ||
    String(record.mobile ?? '').trim() ||
    fallbackTitle?.trim() ||
    userId
  const description = normalizeContactDescription(item)

  return {
    transportId: FEISHU_TRANSPORT_ID,
    transportAccountId: accountId,
    externalChatId: userId,
    externalUserId: userId,
    channelKind: 'dm',
    title,
    ...(description ? { description } : {}),
    source: 'plugin',
    targetKind: 'contact'
  }
}

const inferReceiveIdType = (
  receiveId: string,
  chatKind?: ImDeliveryCommand['audience']['chatKind']
): FeishuReceiveIdType => {
  if (/^oc_/.test(receiveId)) return 'chat_id'
  if (/^ou_/.test(receiveId)) return 'open_id'
  if (/^on_/.test(receiveId)) return 'union_id'
  if (isEmailQuery(receiveId)) return 'email'
  if (chatKind === 'dm') return 'user_id'
  return 'chat_id'
}

const directReceiverTarget = (
  accountId: string,
  receiveId: string
): TransportTargetEntry => ({
  transportId: FEISHU_TRANSPORT_ID,
  transportAccountId: accountId,
  externalChatId: receiveId,
  externalUserId: receiveId,
  channelKind: 'dm',
  title: receiveId,
  description: `direct ${inferReceiveIdType(receiveId, 'dm')} receiver`,
  source: 'plugin',
  targetKind: 'contact'
})

const contactMatchesQuery = (
  item: FeishuContactUserItem,
  normalizedQuery: string
): boolean => {
  if (!normalizedQuery) return true
  return [
    item.name,
    item.en_name,
    item.nickname,
    item.email,
    item.mobile,
    item.open_id,
    item.user_id,
    item.union_id,
    item.job_title
  ].some((value) => normalizeSearchable(value).includes(normalizedQuery))
}

const dedupeTargets = (
  targets: TransportTargetEntry[]
): TransportTargetEntry[] => {
  const deduped = new Map<string, TransportTargetEntry>()
  for (const target of targets) {
    deduped.set(
      [
        target.transportId,
        target.transportAccountId,
        target.externalChatId,
        target.externalThreadId || '-',
        target.channelKind
      ].join(':'),
      target
    )
  }
  return [...deduped.values()]
}

const resolveMessageReceiver = (
  command: ImDeliveryCommand
): { receiveId: string; receiveIdType: FeishuReceiveIdType } => {
  const externalUserId = String(command.audience.externalUserId ?? '').trim()
  const externalChatId = String(command.audience.externalChatId ?? '').trim()
  const receiveId =
    (command.audience.kind === 'user' || command.audience.chatKind === 'dm') &&
    externalUserId
      ? externalUserId
      : externalChatId

  return {
    receiveId,
    receiveIdType: inferReceiveIdType(receiveId, command.audience.chatKind)
  }
}

const normalizeChatDescription = (item: FeishuChatItem): string | undefined => {
  const parts = [
    typeof item.description === 'string' ? item.description.trim() : '',
    item.external ? 'External chat' : '',
    typeof item.tenant_key === 'string' && item.tenant_key.trim()
      ? `Tenant ${item.tenant_key.trim()}`
      : ''
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(' · ') : undefined
}

const chatItemToTarget = (
  accountId: string,
  item: FeishuChatItem
): TransportTargetEntry | null => {
  const chatId = String(item.chat_id ?? '').trim()
  if (!chatId) return null

  const status = String(item.chat_status ?? 'normal')
    .trim()
    .toLowerCase()
  if (status === 'dissolved' || status === 'dissolved_save') return null

  const title = String(item.name ?? '').trim() || chatId
  const description = normalizeChatDescription(item)

  return {
    transportId: FEISHU_TRANSPORT_ID,
    transportAccountId: accountId,
    externalChatId: chatId,
    channelKind: 'group',
    title,
    ...(description ? { description } : {}),
    source: 'plugin',
    targetKind: 'group'
  }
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

export class FeishuTransportPlugin implements ImTransportPlugin {
  readonly metadata = {
    id: FEISHU_TRANSPORT_ID,
    displayName: 'Feishu',
    version: '0.1.0',
    protocolVersion: 2,
    platformKind: 'feishu'
  } as const

  private readonly handlers = new Set<
    (event: ImTransportInboundEvent) => Promise<void> | void
  >()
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

  getCapabilities(_accountId?: string): ImTransportCapabilities {
    return {
      canEditMessage: false,
      canStreamByEdit: false,
      canRenderButtons: false,
      canRenderRichCards: false,
      canReplyInThread: true,
      canQuoteReply: true,
      canMentionUsers: true,
      canUploadImage: false,
      canUploadFile: false,
      canCollectStructuredForm: false,
      canReceiveCardCallbacks: false,
      maxTextLength: FEISHU_MAX_TEXT_LENGTH,
      supportedInboundMessageTypes: [
        'text',
        'rich_text',
        'image',
        'file',
        'card_callback'
      ],
      supportedOutboundPayloadTypes: ['text']
    }
  }

  getDiagnostics(accountId: string): ImPluginDiagnostics {
    const observedAt = new Date(this.now()).toISOString()
    const checks: ImPluginDiagnostics['checks'] = []
    let config: FeishuAccountConfig | null = null

    try {
      config = this.resolveAccountConfig(accountId)
      checks.push({
        id: 'account_config',
        status: 'pass',
        message: 'Feishu account credentials are configured.',
        observedAt,
        detail: {
          domain: config.domain ?? 'feishu',
          allowedChatCount: config.allowedChatIds?.size ?? null,
          groupAtOnly: config.groupAtOnly,
          includeBotMessages: config.includeBotMessages
        }
      })
    } catch (error) {
      checks.push({
        id: 'account_config',
        status: 'fail',
        message: error instanceof Error ? error.message : String(error),
        observedAt
      })
    }

    const state = this.accountRuntimeStates.get(accountId) ?? 'disconnected'
    checks.push({
      id: 'websocket_state',
      status: state === 'connected' ? 'pass' : state === 'fatal' ? 'fail' : 'warn',
      message:
        state === 'connected'
          ? 'Feishu websocket is connected.'
          : `Feishu websocket state is ${state}.`,
      observedAt,
      detail: { state }
    })

    checks.push({
      id: 'capabilities',
      status: 'pass',
      message: 'Feishu IM v2 capabilities are available.',
      observedAt,
      detail: this.getCapabilities(accountId)
    })

    const hasFailure = checks.some((check) => check.status === 'fail')
    const hasWarning = checks.some((check) => check.status === 'warn')
    return {
      accountId,
      status: hasFailure ? 'unavailable' : hasWarning ? 'degraded' : 'healthy',
      checks
    }
  }

  async listTargets(input: TransportTargetListQuery): Promise<TransportTargetEntry[]> {
    const accountId = String(input.accountId ?? '').trim()
    if (!accountId) throw new Error('accountId is required')

    if (input.channelKind === 'thread') return []

    const client = this.getOrCreateApiClient(accountId)
    const query = String(input.query ?? '').trim()
    const limit = normalizeListTargetLimit(input.limit)
    const includeGroups = !input.channelKind || input.channelKind === 'group'
    const includeContacts =
      input.channelKind === 'dm' ||
      (!input.channelKind &&
        Boolean(query) &&
        (isEmailQuery(query) ||
          isMobileQuery(query) ||
          isDirectFeishuReceiverId(query)))

    const targets: TransportTargetEntry[] = []
    if (includeGroups) {
      targets.push(...(await this.listGroupTargets(client, accountId, query, limit)))
    }
    if (includeContacts) {
      targets.push(...(await this.listContactTargets(client, accountId, query, limit)))
    }

    return dedupeTargets(targets).slice(0, limit)
  }

  private async listGroupTargets(
    client: FeishuApiClient,
    accountId: string,
    query: string,
    limit: number
  ): Promise<TransportTargetEntry[]> {
    const chatApi = resolveChatApi(client)

    const response =
      query && chatApi.search
        ? assertApiSuccess(
            'Feishu chat.search',
            await chatApi.search({
              params: {
                query,
                page_size: limit,
                user_id_type: 'open_id'
              }
            })
          )
        : chatApi.list
          ? assertApiSuccess(
              'Feishu chat.list',
              await chatApi.list({
                params: {
                  page_size: limit,
                  sort_type: 'ByActiveTimeDesc',
                  user_id_type: 'open_id'
                }
              })
            )
          : null

    return (response?.data?.items ?? [])
      .map((item) => chatItemToTarget(accountId, item))
      .filter((item): item is TransportTargetEntry => Boolean(item))
  }

  private async listContactTargets(
    client: FeishuApiClient,
    accountId: string,
    query: string,
    limit: number
  ): Promise<TransportTargetEntry[]> {
    const contactApi = resolveContactUserApi(client)
    const normalizedQuery = normalizeSearchable(query)

    if (query && (isEmailQuery(query) || isMobileQuery(query))) {
      if (contactApi.batchGetId) {
        const directTargets = await this.batchResolveContactTargets(
          contactApi,
          accountId,
          query
        )
        if (directTargets.length > 0) return directTargets.slice(0, limit)
      }
      return [directReceiverTarget(accountId, query)]
    }

    if (query && isDirectFeishuReceiverId(query)) {
      return [directReceiverTarget(accountId, query)]
    }

    if (!contactApi.list) {
      throw new Error(
        'Feishu SDK client does not expose contact.user.list API for contact search'
      )
    }

    const targets: TransportTargetEntry[] = []
    let pageToken: string | undefined
    for (let page = 0; page < FEISHU_CONTACT_SEARCH_MAX_PAGES; page += 1) {
      const response = assertApiSuccess(
        'Feishu contact.user.list',
        await contactApi.list({
          params: {
            user_id_type: 'open_id',
            department_id_type: 'open_department_id',
            page_size: FEISHU_CONTACT_PAGE_SIZE,
            ...(pageToken ? { page_token: pageToken } : {})
          }
        })
      )

      for (const item of response.data?.items ?? []) {
        if (!contactMatchesQuery(item, normalizedQuery)) continue
        const target = contactItemToTarget(accountId, item)
        if (target) targets.push(target)
        if (targets.length >= limit) return targets
      }

      if (!response.data?.has_more || !response.data.page_token) break
      pageToken = response.data.page_token
    }

    return targets
  }

  private async batchResolveContactTargets(
    contactApi: FeishuContactUserApi,
    accountId: string,
    query: string
  ): Promise<TransportTargetEntry[]> {
    if (!contactApi.batchGetId) return []

    const response = assertApiSuccess(
      'Feishu contact.user.batchGetId',
      await contactApi.batchGetId({
        data: {
          ...(isEmailQuery(query) ? { emails: [query] } : {}),
          ...(isMobileQuery(query) ? { mobiles: [query] } : {}),
          include_resigned: false
        },
        params: {
          user_id_type: 'open_id'
        }
      })
    )

    return (response.data?.user_list ?? [])
      .map((item) => contactItemToTarget(accountId, item, query))
      .filter((item): item is TransportTargetEntry => Boolean(item))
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

          const event = data as FeishuMessageReceiveEvent
          const meta = inboundEventLogMeta(accountId, event)
          this.logger.debug('Feishu inbound event received', meta)

          let result: FeishuInboundEventResult
          try {
            result = buildFeishuInboundEventResult(event, {
              accountId,
              appId: connected.config.appId,
              allowedChatIds: connected.config.allowedChatIds,
              groupAtOnly: connected.config.groupAtOnly,
              includeBotMessages: connected.config.includeBotMessages
            })
          } catch (error) {
            this.logger.error('Feishu inbound event failed to parse', {
              ...meta,
              error: formatUnknown(error)
            })
            return
          }

          const inboundEvent = result.event
          if (!inboundEvent) {
            this.logger.debug('Feishu inbound event dropped', {
              ...meta,
              reason: result.dropReason ?? 'unknown'
            })
            return
          }

          const remembered = rememberInboundMessage(
            connected.recentInboundMessageIds,
            inboundEvent.message.id,
            this.now()
          )
          if (!remembered) {
            this.logger.debug('Feishu inbound event dropped', {
              ...meta,
              reason: 'duplicate_message'
            })
            return
          }

          this.logger.debug('Feishu inbound event queued', {
            ...meta,
            chatKind: inboundEvent.chat.kind,
            threadId: inboundEvent.thread?.id ?? ''
          })
          this.enqueueInbound(inboundEvent)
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

  async send(command: ImDeliveryCommand): Promise<ImDeliveryResult> {
    const outgoing = extractOutgoingText(command.payload)
    const text = outgoing.text
    if (!text) {
      return {
        status: 'failed',
        degradeMode: outgoing.degradeMode,
        error: 'Feishu transport requires a text-compatible payload'
      }
    }

    const client = this.getOrCreateApiClient(command.accountId)
    const messageApi = resolveMessageApi(client)
    const content = JSON.stringify({ text })
    const uuid = buildDeliveryUuid(command.deliveryId)
    const replyMessageId =
      String(command.replyContext?.rootMessageId ?? '').trim() ||
      String(command.audience.externalThreadId ?? '').trim()

    if (command.audience.kind === 'thread' && replyMessageId) {
      const response = assertApiSuccess(
        'Feishu message.reply',
        await messageApi.reply({
          path: {
            message_id: replyMessageId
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
        degradeMode: outgoing.degradeMode,
        raw: response
      }
    }

    const receiver = resolveMessageReceiver(command)
    if (!receiver.receiveId) {
      return {
        status: 'failed',
        error: 'Feishu transport requires an externalChatId or externalUserId receiver'
      }
    }

    const response = assertApiSuccess(
      'Feishu message.create',
      await messageApi.create({
        params: {
          receive_id_type: receiver.receiveIdType
        },
        data: {
          receive_id: receiver.receiveId,
          msg_type: 'text',
          content,
          uuid
        }
      })
    )

    return {
      status: 'sent',
      externalMessageId: response.data?.message_id ?? null,
      degradeMode: outgoing.degradeMode,
      raw: response
    }
  }

  onInbound(handler: (event: ImTransportInboundEvent) => Promise<void> | void): () => void {
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }

  onAccountStatusChange(
    handler: (status: TransportAccountStatusChange) => Promise<void> | void
  ): () => void {
    this.accountStatusHandlers.add(handler)
    return () => this.accountStatusHandlers.delete(handler)
  }

  private enqueueInbound(event: ImTransportInboundEvent): void {
    this.inboundQueue = this.inboundQueue
      .catch(() => undefined)
      .then(async () => {
        for (const handler of this.handlers) {
          await handler(event)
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
    'Feishu IM transport v2 plugin using long connection receive-message v2.0 events (SDK key im.message.receive_v1) and bot message APIs.',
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
          description:
            'Only handle group messages that mention the bot. Requires the Feishu group @ message receive permission.'
        },
        {
          key: 'includeBotMessages',
          type: 'boolean',
          label: 'Include Bot Messages',
          defaultValue: false,
          description:
            'Include messages sent by bots. For group @ messages this requires im:message.group_at_msg.include_bot:readonly.'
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
