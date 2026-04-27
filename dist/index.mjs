// src/feishu-transport.ts
import * as Lark from "@larksuiteoapi/node-sdk";

// src/piagent-types.ts
var TransportConnectError = class extends Error {
  code;
  retryable;
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : void 0);
    this.name = "TransportConnectError";
    this.code = options.code ? String(options.code) : null;
    this.retryable = options.retryable ?? true;
  }
};

// src/feishu-transport.ts
var FEISHU_TRANSPORT_ID = "feishu";
var FEISHU_MAX_TEXT_LENGTH = 150 * 1024;
var INBOUND_DEDUPE_TTL_MS = 10 * 60 * 1e3;
var INBOUND_DEDUPE_MAX_SIZE = 2048;
var noopLogger = {
  debug: () => void 0,
  info: () => void 0,
  warn: () => void 0,
  error: () => void 0
};
var FEISHU_OPEN_BASE_URLS = {
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com"
};
var readRuntimeString = (runtimeConfig, key) => {
  const configValue = runtimeConfig?.config[key];
  if (typeof configValue === "string" && configValue.trim())
    return configValue.trim();
  const secretValue = runtimeConfig?.secrets[key];
  if (typeof secretValue === "string" && secretValue.trim())
    return secretValue.trim();
  return null;
};
var parseBooleanString = (value, fallback) => {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!normalized) return fallback;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
};
var parseBooleanConfig = (value, fallback) => {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  return parseBooleanString(typeof value === "string" ? value : null, fallback);
};
var parseCsvSet = (value) => {
  const items = String(value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  return items.length > 0 ? new Set(items) : null;
};
var resolveFeishuAccountConfig = (accountId, runtimeConfig) => {
  const appId = readRuntimeString(runtimeConfig, "appId");
  const appSecret = readRuntimeString(runtimeConfig, "appSecret");
  if (!appId || !appSecret) {
    throw new TransportConnectError(
      `Feishu app credentials are not configured for account "${accountId}". Save App ID/App Secret in plugin settings.`,
      {
        code: "missing_credentials",
        retryable: false
      }
    );
  }
  const domainValue = readRuntimeString(runtimeConfig, "domain");
  const normalizedDomain = domainValue?.trim().toLowerCase() === "lark" ? "lark" : domainValue?.trim().toLowerCase() === "feishu" ? "feishu" : void 0;
  const allowedChatIdsValue = readRuntimeString(runtimeConfig, "allowedChatIds");
  return {
    accountId,
    appId,
    appSecret,
    allowedChatIds: parseCsvSet(allowedChatIdsValue),
    groupAtOnly: parseBooleanConfig(runtimeConfig?.config.groupAtOnly, false),
    includeBotMessages: parseBooleanConfig(runtimeConfig?.config.includeBotMessages, false),
    domain: normalizedDomain
  };
};
var safeJsonParse = (value) => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};
var normalizeText = (value) => value.replace(/\r\n/g, "\n").trim();
var stripLeadingMentionPlaceholders = (value) => {
  const stripped = normalizeText(value).replace(/^(?:@_user_\d+\s*)+/i, "").trim();
  return stripped || normalizeText(value);
};
var collectTextNodes = (value, results = [], depth = 0) => {
  if (depth > 8 || value == null) return results;
  if (typeof value === "string") {
    const normalized = normalizeText(value);
    if (normalized) results.push(normalized);
    return results;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTextNodes(item, results, depth + 1);
    return results;
  }
  if (typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      if (key === "text" || key === "content" || key === "title") {
        collectTextNodes(nested, results, depth + 1);
      } else if (depth < 4) {
        collectTextNodes(nested, results, depth + 1);
      }
    }
  }
  return results;
};
var extractInboundText = (messageType, rawContent) => {
  const parsed = safeJsonParse(rawContent);
  if (messageType === "text") {
    const text = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.text : null;
    if (typeof text === "string") return stripLeadingMentionPlaceholders(text);
  }
  const collected = parsed ? [...new Set(collectTextNodes(parsed))] : [];
  const synthesized = normalizeText(collected.join("\n"));
  if (synthesized) return stripLeadingMentionPlaceholders(synthesized);
  if (messageType === "image" || messageType === "file" || messageType === "audio" || messageType === "media" || messageType === "sticker" || messageType === "interactive") {
    return `[feishu:${messageType}]`;
  }
  return null;
};
var resolveChannelKind = (chatType, threadRoutingId) => {
  if (threadRoutingId) return "thread";
  if (chatType === "p2p") return "dm";
  if (chatType === "group") return "group";
  return null;
};
var extractSenderId = (event) => event.sender.sender_id?.open_id?.trim() || event.sender.sender_id?.user_id?.trim() || event.sender.sender_id?.union_id?.trim() || null;
var normalizeReceivedAt = (value) => {
  const timestamp = Number(value ?? 0);
  if (Number.isFinite(timestamp) && timestamp > 0) {
    return new Date(timestamp).toISOString();
  }
  return (/* @__PURE__ */ new Date()).toISOString();
};
var buildRoutingKey = (accountId, tenantKey, chatId, threadRoutingId, channelKind) => [
  "feishu",
  accountId,
  tenantKey?.trim() || "-",
  chatId,
  threadRoutingId || "-",
  channelKind
].join(":");
var contentLooksMentioned = (rawContent, mentionCount) => mentionCount > 0 || rawContent.includes("@_user_");
var feishuEventToInboundEnvelope = (event, context) => {
  const messageId = String(event.message?.message_id ?? "").trim();
  const chatId = String(event.message?.chat_id ?? "").trim();
  if (!messageId || !chatId) return null;
  if (context.allowedChatIds && !context.allowedChatIds.has(chatId)) return null;
  const senderType = String(event.sender?.sender_type ?? "").trim().toLowerCase();
  if (!context.includeBotMessages && senderType === "bot") return null;
  const threadRoutingId = String(event.message.thread_id ?? "").trim() || null;
  const channelKind = resolveChannelKind(
    event.message.chat_type,
    threadRoutingId
  );
  if (!channelKind) return null;
  if (channelKind === "group" && context.groupAtOnly && !contentLooksMentioned(
    event.message.content,
    event.message.mentions?.length ?? 0
  )) {
    return null;
  }
  const text = extractInboundText(
    event.message.message_type,
    event.message.content
  );
  if (!text) return null;
  const replyTargetMessageId = String(event.message.root_id ?? "").trim() || (threadRoutingId ? messageId : null);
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
  };
};
var extractOutgoingText = (payload) => {
  if (typeof payload === "string") return normalizeText(payload);
  if (!payload || typeof payload !== "object") return "";
  const record = payload;
  if (typeof record.text === "string") return normalizeText(record.text);
  if (typeof record.content === "string") return normalizeText(record.content);
  return "";
};
var formatUnknown = (value) => {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack || value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};
var resolveMessageApi = (client) => {
  const messageApi = client.im?.v1?.message ?? client.im?.message;
  if (typeof messageApi?.create !== "function" || typeof messageApi.reply !== "function") {
    throw new Error(
      "Feishu SDK client does not expose message.create/message.reply APIs"
    );
  }
  return {
    create: messageApi.create.bind(messageApi),
    reply: messageApi.reply.bind(messageApi)
  };
};
var assertApiSuccess = (action, response) => {
  if ((response.code ?? 0) !== 0) {
    throw new Error(
      `${action} failed (${response.code ?? "unknown"}): ${response.msg || "Unknown error"}`
    );
  }
  return response;
};
var buildDeliveryUuid = (deliveryId) => {
  const normalized = deliveryId.trim().replace(/[^a-zA-Z0-9._-]+/g, "-");
  return normalized.slice(0, 50) || "piagent-feishu-delivery";
};
var pruneRecentInboundIds = (seen, now) => {
  for (const [messageId, timestamp] of seen.entries()) {
    if (now - timestamp > INBOUND_DEDUPE_TTL_MS) seen.delete(messageId);
  }
  while (seen.size > INBOUND_DEDUPE_MAX_SIZE) {
    const oldest = seen.keys().next().value;
    if (!oldest) break;
    seen.delete(oldest);
  }
};
var rememberInboundMessage = (seen, messageId, now) => {
  pruneRecentInboundIds(seen, now);
  if (seen.has(messageId)) return false;
  seen.set(messageId, now);
  return true;
};
var FeishuTransportPlugin = class {
  metadata = {
    id: FEISHU_TRANSPORT_ID,
    displayName: "Feishu",
    version: "0.1.0"
  };
  handlers = /* @__PURE__ */ new Set();
  accountStatusHandlers = /* @__PURE__ */ new Set();
  accounts = /* @__PURE__ */ new Map();
  accountRuntimeStates = /* @__PURE__ */ new Map();
  sdk;
  logger;
  now;
  fetchImpl;
  resolveAccountConfig;
  inboundQueue = Promise.resolve();
  constructor(options = {}) {
    this.sdk = options.sdk ?? Lark;
    this.logger = options.logger ?? noopLogger;
    this.now = options.now ?? (() => Date.now());
    if (typeof options.fetchImpl === "function") this.fetchImpl = options.fetchImpl;
    else if (typeof globalThis.fetch === "function") this.fetchImpl = globalThis.fetch.bind(globalThis);
    else throw new Error("Fetch API is not available for Feishu transport validation");
    this.resolveAccountConfig = options.resolveAccountConfig ?? resolveFeishuAccountConfig;
  }
  getCapabilities() {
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
    };
  }
  async validateAccount(accountId) {
    const config = this.resolveAccountConfig(accountId);
    const accessToken = await this.fetchTenantAccessToken(config);
    await this.fetchBotInfo(config, accessToken);
  }
  async connect(accountId) {
    if (this.accounts.has(accountId)) return;
    this.emitAccountStatus({
      accountId,
      state: "connecting",
      error: null,
      errorCode: null
    });
    let wsClient = null;
    try {
      const config = this.resolveAccountConfig(accountId);
      const client = this.createApiClient(accountId, config);
      wsClient = this.createWsClient(accountId, config);
      const account = {
        config,
        client,
        wsClient,
        recentInboundMessageIds: /* @__PURE__ */ new Map()
      };
      this.accounts.set(accountId, account);
      const eventDispatcher = new this.sdk.EventDispatcher({}).register({
        "im.message.receive_v1": async (data) => {
          const connected = this.accounts.get(accountId);
          if (!connected) return;
          const envelope = feishuEventToInboundEnvelope(
            data,
            {
              accountId,
              allowedChatIds: connected.config.allowedChatIds,
              groupAtOnly: connected.config.groupAtOnly,
              includeBotMessages: connected.config.includeBotMessages
            }
          );
          if (!envelope) return;
          const remembered = rememberInboundMessage(
            connected.recentInboundMessageIds,
            envelope.externalMessageId,
            this.now()
          );
          if (!remembered) return;
          this.enqueueInbound(envelope);
        }
      });
      await wsClient.start({ eventDispatcher });
      this.logger.info(`Feishu transport started for account ${accountId}`, {
        domain: config.domain ?? "feishu"
      });
    } catch (error) {
      this.accounts.delete(accountId);
      try {
        wsClient?.close({ force: true });
      } catch {
      }
      const failure = this.resolveConnectFailure(error);
      this.emitAccountStatus({
        accountId,
        state: failure.state,
        error: failure.message,
        errorCode: failure.errorCode
      });
      throw this.toConnectError(error, failure);
    }
  }
  async fetchTenantAccessToken(config) {
    const response = await this.fetchImpl(
      `${this.resolveOpenBaseUrl(config.domain)}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify({
          app_id: config.appId,
          app_secret: config.appSecret
        })
      }
    );
    const payload = await response.json().catch(() => null);
    const token = payload?.tenant_access_token?.trim();
    if (response.ok && payload?.code === 0 && token) return token;
    const message = payload?.msg?.trim() || response.statusText || "Failed to fetch tenant access token";
    throw new TransportConnectError(`Feishu credential validation failed: ${message}`, {
      code: "invalid_credentials",
      retryable: false
    });
  }
  async fetchBotInfo(config, accessToken) {
    const response = await this.fetchImpl(
      `${this.resolveOpenBaseUrl(config.domain)}/open-apis/bot/v3/info`,
      {
        method: "GET",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json"
        }
      }
    );
    const payload = await response.json().catch(() => null);
    if (response.ok && payload?.code === 0) return;
    const message = payload?.msg?.trim() || response.statusText || "Failed to fetch bot info";
    throw new TransportConnectError(`Feishu bot probe failed: ${message}`, {
      code: "bot_probe_failed",
      retryable: false
    });
  }
  async disconnect(accountId) {
    const account = this.accounts.get(accountId);
    if (!account) return;
    this.accounts.delete(accountId);
    try {
      account.wsClient.close({ force: true });
    } catch (error) {
      this.logger.warn(
        `Feishu transport close failed for account ${accountId}`,
        error
      );
    }
    this.emitAccountStatus({
      accountId,
      state: "disconnected",
      error: null,
      errorCode: null
    });
  }
  async send(command) {
    const text = extractOutgoingText(command.payload);
    if (!text) {
      return {
        status: "failed",
        error: "Feishu transport requires a text payload"
      };
    }
    const client = this.getOrCreateApiClient(command.transportAccountId);
    const messageApi = resolveMessageApi(client);
    const content = JSON.stringify({ text });
    const uuid = buildDeliveryUuid(command.deliveryId);
    const degradeMode = command.mode === "send" ? "native" : "text_fallback";
    if (command.externalThreadId) {
      const response2 = assertApiSuccess(
        "Feishu message.reply",
        await messageApi.reply({
          path: {
            message_id: command.externalThreadId
          },
          data: {
            content,
            msg_type: "text",
            reply_in_thread: true,
            uuid
          }
        })
      );
      return {
        status: "sent",
        externalMessageId: response2.data?.message_id ?? null,
        degradeMode,
        raw: response2
      };
    }
    const response = assertApiSuccess(
      "Feishu message.create",
      await messageApi.create({
        params: {
          receive_id_type: "chat_id"
        },
        data: {
          receive_id: command.externalChatId,
          msg_type: "text",
          content,
          uuid
        }
      })
    );
    return {
      status: "sent",
      externalMessageId: response.data?.message_id ?? null,
      degradeMode,
      raw: response
    };
  }
  onInbound(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  onAccountStatusChange(handler) {
    this.accountStatusHandlers.add(handler);
    return () => this.accountStatusHandlers.delete(handler);
  }
  enqueueInbound(envelope) {
    this.inboundQueue = this.inboundQueue.catch(() => void 0).then(async () => {
      for (const handler of this.handlers) {
        await handler(envelope);
      }
    }).catch((error) => {
      this.logger.error("Feishu inbound dispatch failed", error);
    });
  }
  getOrCreateApiClient(accountId) {
    return this.accounts.get(accountId)?.client ?? this.createApiClient(accountId, this.resolveAccountConfig(accountId));
  }
  createApiClient(accountId, config) {
    return new this.sdk.Client(this.buildSdkConfig(accountId, config));
  }
  createWsClient(accountId, config) {
    return new this.sdk.WSClient({
      ...this.buildSdkConfig(accountId, config),
      autoReconnect: true
    });
  }
  buildSdkConfig(accountId, config) {
    return {
      appId: config.appId,
      appSecret: config.appSecret,
      domain: this.resolveSdkDomain(config.domain),
      logger: this.createSdkLogger(accountId),
      loggerLevel: this.sdk.LoggerLevel?.info
    };
  }
  createSdkLogger(accountId) {
    const emit = (level, parts) => {
      const message = parts.map(formatUnknown).join(" ");
      this.handleSdkLog(accountId, message);
      this.logger[level](message);
    };
    return {
      error: (...parts) => emit("error", parts),
      warn: (...parts) => emit("warn", parts),
      info: (...parts) => emit("info", parts),
      debug: (...parts) => emit("debug", parts),
      trace: (...parts) => emit("debug", parts)
    };
  }
  handleSdkLog(accountId, message) {
    const normalized = message.trim().toLowerCase();
    if (!normalized) return;
    if (normalized.includes("invalid url")) {
      this.emitAccountStatus({
        accountId,
        state: "fatal",
        error: message,
        errorCode: "invalid_url"
      });
      return;
    }
    if (!normalized.includes("[ws]")) return;
    if (normalized.includes("ws client ready")) {
      this.emitAccountStatus({
        accountId,
        state: "connected",
        error: null,
        errorCode: null
      });
      return;
    }
    if (normalized.includes("ws client closed manually")) {
      this.emitAccountStatus({
        accountId,
        state: "disconnected",
        error: null,
        errorCode: null
      });
      return;
    }
    if (normalized.includes("connect failed")) {
      if (this.accountRuntimeStates.get(accountId) === "fatal") return;
      this.emitAccountStatus({
        accountId,
        state: "retrying",
        error: message,
        errorCode: null
      });
    }
  }
  emitAccountStatus(status) {
    const previousState = this.accountRuntimeStates.get(status.accountId);
    if (previousState === status.state && (status.state === "connecting" || status.state === "connected" || status.state === "disconnected")) {
      return;
    }
    this.accountRuntimeStates.set(status.accountId, status.state);
    for (const handler of this.accountStatusHandlers) {
      void handler(status);
    }
  }
  resolveConnectFailure(error) {
    const message = error instanceof Error ? error.message : String(error ?? "Unknown error");
    if (error instanceof Error && "retryable" in error && typeof error.retryable === "boolean") {
      const connectError = error;
      return {
        state: connectError.retryable ? "retrying" : "fatal",
        errorCode: connectError.code,
        retryable: connectError.retryable,
        message: connectError.message
      };
    }
    const normalized = message.toLowerCase();
    if (normalized.includes("not configured") || normalized.includes("missing credentials") || normalized.includes("invalid url")) {
      return {
        state: "fatal",
        errorCode: normalized.includes("invalid url") ? "invalid_url" : "missing_credentials",
        retryable: false,
        message
      };
    }
    return {
      state: "retrying",
      errorCode: null,
      retryable: true,
      message
    };
  }
  toConnectError(error, failure) {
    if (error instanceof Error && "retryable" in error) return error;
    return new TransportConnectError(failure.message, {
      code: failure.errorCode ?? void 0,
      retryable: failure.retryable,
      cause: error
    });
  }
  resolveSdkDomain(domain) {
    if (domain === "lark") {
      return this.sdk.Domain?.Lark ?? "https://open.larksuite.com";
    }
    return this.sdk.Domain?.Feishu ?? "https://open.feishu.cn";
  }
  resolveOpenBaseUrl(domain) {
    return FEISHU_OPEN_BASE_URLS[domain === "lark" ? "lark" : "feishu"];
  }
};
var FEISHU_TRANSPORT_MANIFEST = {
  id: FEISHU_TRANSPORT_ID,
  kind: "transport",
  apiVersion: "1",
  version: "0.1.0",
  entry: "./dist/index.mjs",
  displayName: "Feishu",
  description: "Feishu IM transport plugin using long connection event delivery and bot message APIs.",
  permissions: {
    network: ["open.feishu.cn", "open.larksuite.com"]
  },
  contributes: {
    transport: {},
    settings: {
      scope: "transport_account",
      supportsMultipleAccounts: false,
      fields: [
        {
          key: "appId",
          type: "text",
          label: "App ID",
          required: true,
          placeholder: "cli_xxx",
          description: "Feishu/Lark app ID from the developer console."
        },
        {
          key: "appSecret",
          type: "secret",
          label: "App Secret",
          required: true,
          description: "Feishu/Lark app secret from the developer console."
        },
        {
          key: "allowedChatIds",
          type: "text",
          label: "Allowed Chat IDs",
          placeholder: "oc_xxx,oc_yyy",
          description: "Optional comma-separated chat IDs. Leave empty to accept all chats."
        },
        {
          key: "groupAtOnly",
          type: "boolean",
          label: "Group @ Only",
          defaultValue: false,
          description: "Only handle group messages that mention the bot."
        },
        {
          key: "includeBotMessages",
          type: "boolean",
          label: "Include Bot Messages",
          defaultValue: false,
          description: "Include messages sent by bots. Usually keep this disabled."
        },
        {
          key: "domain",
          type: "select",
          label: "Domain",
          defaultValue: "feishu",
          options: [
            { value: "feishu", label: "Feishu" },
            { value: "lark", label: "Lark" }
          ],
          description: "Use Feishu for China mainland tenants, Lark for global tenants."
        }
      ]
    }
  }
};

// src/index.ts
var register = (ctx) => new FeishuTransportPlugin({
  logger: ctx.logger,
  resolveAccountConfig: (accountId) => resolveFeishuAccountConfig(
    accountId,
    ctx.getAccountConfig?.(accountId) ?? null
  )
});
var feishuTransportModule = {
  manifest: FEISHU_TRANSPORT_MANIFEST,
  register
};
var index_default = {
  register
};
export {
  index_default as default,
  feishuTransportModule,
  register
};
//# sourceMappingURL=index.mjs.map