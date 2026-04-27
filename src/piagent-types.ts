export type PluginKind = 'transport'

export type TransportPluginSettingsFieldType =
  | 'text'
  | 'secret'
  | 'select'
  | 'boolean'
  | 'number'

export type TransportPluginSettingsFieldOption = {
  value: string
  label: string
}

export type TransportPluginSettingsField = {
  key: string
  type: TransportPluginSettingsFieldType
  label: string
  description?: string
  required?: boolean
  placeholder?: string
  defaultValue?: string | number | boolean | null
  options?: TransportPluginSettingsFieldOption[]
}

export type TransportPluginSettingsSchema = {
  scope: 'transport_account'
  supportsMultipleAccounts?: boolean
  fields: TransportPluginSettingsField[]
}

export type TransportPluginAccountConfigValue = string | number | boolean | null

export type TransportPluginAccountRuntimeConfig = {
  config: Record<string, TransportPluginAccountConfigValue>
  secrets: Record<string, string>
  enabled: boolean
}

export type PluginManifest = {
  id: string
  kind: PluginKind
  apiVersion: string
  version: string
  entry?: string
  displayName: string
  description?: string
  permissions?: {
    network?: string[]
    fs?: string[]
  }
  contributes?: {
    transport?: Record<string, never>
    settings?: TransportPluginSettingsSchema
  }
}

export type PluginLogger = {
  debug(message: string, meta?: unknown): void
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

export type PluginRegisterContext = {
  logger: PluginLogger
  pluginId?: string
  manifest?: PluginManifest
  sourceKind?: 'builtin' | 'user' | 'workspace'
  pluginRootDir?: string
  pluginConfigDir?: string
  appConfigDir?: string
}

export type BuiltinPluginModule<
  TPlugin,
  TContext extends PluginRegisterContext = PluginRegisterContext
> = {
  manifest: PluginManifest
  register(ctx: TContext): TPlugin | Promise<TPlugin>
}

export type ConversationChannelKind = 'dm' | 'group' | 'thread'

export type AttachmentRef = {
  kind?: string
  url?: string
  fileName?: string
  mimeType?: string
}

export type InboundEnvelope = {
  envelopeId: string
  transportId: string
  transportAccountId: string
  externalMessageId: string
  externalChatId: string
  externalThreadId?: string | null
  externalUserId?: string | null
  externalUserDisplayName?: string
  channelKind: ConversationChannelKind
  receivedAt: string
  text?: string
  attachments?: AttachmentRef[]
  routingKey?: string
}

export type TransportCapabilityDegradeMode =
  | 'native'
  | 'text_fallback'
  | 'unsupported'

export type TransportCapabilities = {
  canEditMessage: boolean
  canStreamByEdit: boolean
  canRenderButtons: boolean
  canRenderRichCards: boolean
  canReplyInThread: boolean
  canUploadImage: boolean
  canUploadFile: boolean
  canCollectStructuredForm: boolean
  maxButtonsPerMessage?: number
  maxTextLength?: number
}

export type DeliveryMode = 'send' | 'edit' | 'append' | 'typing' | 'upload'

export type DeliveryCommand = {
  deliveryId: string
  conversationId: string
  bindingId: string
  transportId: string
  transportAccountId: string
  externalChatId: string
  externalThreadId?: string | null
  mode: DeliveryMode
  payload: unknown
}

export type DeliveryResult = {
  status: 'sent' | 'failed'
  externalMessageId?: string | null
  degradeMode?: TransportCapabilityDegradeMode
  error?: string | null
  raw?: unknown
}

export type TransportMetadata = {
  id: string
  displayName: string
  version: string
}

export type TransportInboundHandler = (
  envelope: InboundEnvelope
) => Promise<void> | void

export type TransportAccountRuntimeState =
  | 'connecting'
  | 'connected'
  | 'retrying'
  | 'fatal'
  | 'disconnected'

export type TransportAccountStatusChange = {
  accountId: string
  state: TransportAccountRuntimeState
  error?: string | null
  errorCode?: string | null
}

export type TransportConnectErrorOptions = {
  code?: string
  retryable?: boolean
  cause?: unknown
}

export class TransportConnectError extends Error {
  readonly code: string | null
  readonly retryable: boolean

  constructor(message: string, options: TransportConnectErrorOptions = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined)
    this.name = 'TransportConnectError'
    this.code = options.code ? String(options.code) : null
    this.retryable = options.retryable ?? true
  }
}

export type TransportPlugin = {
  metadata: TransportMetadata
  getCapabilities(
    accountId: string
  ): Promise<TransportCapabilities> | TransportCapabilities
  validateAccount?(accountId: string): Promise<void> | void
  connect(accountId: string): Promise<void> | void
  disconnect(accountId: string): Promise<void> | void
  send(command: DeliveryCommand): Promise<DeliveryResult> | DeliveryResult
  onInbound(handler: TransportInboundHandler): () => void
  onAccountStatusChange?(
    handler: (status: TransportAccountStatusChange) => Promise<void> | void
  ): () => void
}

export type TransportRegisterContext = PluginRegisterContext & {
  getAccountConfig?: (
    accountId: string
  ) => TransportPluginAccountRuntimeConfig | null
}
