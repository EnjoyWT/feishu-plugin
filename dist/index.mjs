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
var resolveChatKind = (chatType) => {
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
var contentLooksMentioned = (rawContent, mentionCount) => mentionCount > 0 || rawContent.includes("@_user_");
var resolveInboundMessageType = (messageType) => {
  if (messageType === "text") return "text";
  if (messageType === "post") return "rich_text";
  if (messageType === "image") return "image";
  if (messageType === "file") return "file";
  if (messageType === "interactive") return "card_callback";
  return "system";
};
var resolveDefaultSessionScope = (chatKind, threadId) => {
  if (threadId) return "thread_shared";
  if (chatKind === "dm") return "dm";
  return "group_per_member";
};
var normalizeMentionId = (mention) => String(
  mention.id?.open_id ?? mention.id?.user_id ?? mention.id?.union_id ?? mention.key ?? ""
).trim();
var normalizeMentions = (mentions) => {
  const normalized = (mentions ?? []).map((mention) => {
    const id = normalizeMentionId(mention);
    if (!id) return null;
    const name = String(mention.name ?? "").trim();
    return {
      id,
      ...name ? { name } : {}
    };
  }).filter((mention) => Boolean(mention));
  return normalized.length > 0 ? normalized : void 0;
};
var inboundEventLogMeta = (accountId, event) => ({
  accountId,
  messageId: String(event.message?.message_id ?? "").trim() || "-",
  chatId: String(event.message?.chat_id ?? "").trim() || "-",
  chatType: String(event.message?.chat_type ?? "").trim() || "-",
  messageType: String(event.message?.message_type ?? "").trim() || "-",
  senderType: String(event.sender?.sender_type ?? "").trim() || "-"
});
var buildFeishuInboundEventResult = (event, context) => {
  const messageId = String(event.message?.message_id ?? "").trim();
  const chatId = String(event.message?.chat_id ?? "").trim();
  if (!messageId || !chatId) {
    return { event: null, dropReason: "missing_message_or_chat" };
  }
  if (context.allowedChatIds && !context.allowedChatIds.has(chatId)) {
    return { event: null, dropReason: "chat_not_allowed" };
  }
  const senderType = String(event.sender?.sender_type ?? "").trim().toLowerCase();
  if (!context.includeBotMessages && senderType === "bot") {
    return { event: null, dropReason: "bot_message_ignored" };
  }
  const threadRoutingId = String(event.message.thread_id ?? "").trim() || null;
  const chatKind = resolveChatKind(event.message.chat_type);
  if (!chatKind) {
    return { event: null, dropReason: "unsupported_channel_kind" };
  }
  if (chatKind === "group" && !threadRoutingId && context.groupAtOnly && !contentLooksMentioned(
    event.message.content,
    event.message.mentions?.length ?? 0
  )) {
    return { event: null, dropReason: "group_at_required" };
  }
  const text = extractInboundText(
    event.message.message_type,
    event.message.content
  );
  if (!text) {
    return { event: null, dropReason: "empty_or_unsupported_content" };
  }
  const replyTargetMessageId = String(event.message.root_id ?? "").trim() || (threadRoutingId ? messageId : null);
  const replyToMessageId = String(event.message.parent_id ?? "").trim() || String(event.message.root_id ?? "").trim() || null;
  const tenantId = String(event.tenant_key ?? "").trim() || String(event.sender.tenant_key ?? "").trim() || null;
  const senderId = extractSenderId(event);
  if (!senderId) {
    return { event: null, dropReason: "missing_message_or_chat" };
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
        isBot: senderType === "bot"
      },
      thread: threadRoutingId ? {
        id: threadRoutingId,
        rootMessageId: replyTargetMessageId,
        replyToMessageId
      } : null,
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
  };
};
var extractOutgoingText = (payload) => {
  if (payload.kind === "text") {
    return { text: normalizeText(payload.text), degradeMode: "native" };
  }
  if (payload.kind === "markdown") {
    return {
      text: normalizeText(payload.fallbackText || payload.markdown),
      degradeMode: "text_fallback"
    };
  }
  if (payload.kind === "rich_card") {
    return {
      text: normalizeText(payload.fallbackText),
      degradeMode: "text_fallback"
    };
  }
  if (payload.kind === "interaction") {
    return {
      text: normalizeText(payload.prompt),
      degradeMode: "text_fallback"
    };
  }
  if (payload.kind === "file") {
    return {
      text: normalizeText(payload.fallbackText ?? "[feishu:file]"),
      degradeMode: "text_fallback"
    };
  }
  return { text: "", degradeMode: "unsupported" };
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
var resolveChatApi = (client) => {
  const chatApi = client.im?.v1?.chat ?? client.im?.chat;
  return {
    list: typeof chatApi?.list === "function" ? chatApi.list.bind(chatApi) : void 0,
    search: typeof chatApi?.search === "function" ? chatApi.search.bind(chatApi) : void 0
  };
};
var resolveContactUserApi = (client) => {
  const userApi = client.contact?.v3?.user ?? client.contact?.user;
  return {
    batchGetId: typeof userApi?.batchGetId === "function" ? userApi.batchGetId.bind(userApi) : void 0,
    list: typeof userApi?.list === "function" ? userApi.list.bind(userApi) : void 0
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
var normalizeListTargetLimit = (value) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return 50;
  return Math.max(1, Math.min(Math.trunc(value), 100));
};
var FEISHU_CONTACT_PAGE_SIZE = 100;
var FEISHU_CONTACT_SEARCH_MAX_PAGES = 5;
var EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
var MOBILE_PATTERN = /^\+?\d[\d\s().-]{5,}$/;
var isEmailQuery = (value) => EMAIL_PATTERN.test(value);
var isMobileQuery = (value) => MOBILE_PATTERN.test(value) && !value.includes("@");
var isDirectFeishuReceiverId = (value) => /^(?:ou|on|oc|u)_/.test(value);
var normalizeSearchable = (value) => String(value ?? "").trim().toLowerCase();
var hasInactiveUserStatus = (status) => Boolean(
  status?.is_resigned || status?.is_exited || status?.is_unjoin || status?.is_frozen
);
var contactUserId = (item) => {
  const record = item;
  return String(record.open_id ?? "").trim() || String(record.user_id ?? "").trim() || String(record.union_id ?? "").trim();
};
var normalizeContactDescription = (item) => {
  const record = item;
  const parts = [
    record.email ? `email: ${String(record.email).trim()}` : "",
    record.mobile ? `mobile: ${String(record.mobile).trim()}` : "",
    record.job_title ? `title: ${String(record.job_title).trim()}` : "",
    record.description ? String(record.description).trim() : ""
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" \xB7 ") : void 0;
};
var contactItemToTarget = (accountId, item, fallbackTitle) => {
  if (hasInactiveUserStatus(item.status)) return null;
  const userId = contactUserId(item);
  if (!userId) return null;
  const record = item;
  const title = String(record.name ?? "").trim() || String(record.nickname ?? "").trim() || String(record.en_name ?? "").trim() || String(record.email ?? "").trim() || String(record.mobile ?? "").trim() || fallbackTitle?.trim() || userId;
  const description = normalizeContactDescription(item);
  return {
    transportId: FEISHU_TRANSPORT_ID,
    transportAccountId: accountId,
    externalChatId: userId,
    externalUserId: userId,
    channelKind: "dm",
    title,
    ...description ? { description } : {},
    source: "plugin",
    targetKind: "contact"
  };
};
var inferReceiveIdType = (receiveId, chatKind) => {
  if (/^oc_/.test(receiveId)) return "chat_id";
  if (/^ou_/.test(receiveId)) return "open_id";
  if (/^on_/.test(receiveId)) return "union_id";
  if (isEmailQuery(receiveId)) return "email";
  if (chatKind === "dm") return "user_id";
  return "chat_id";
};
var directReceiverTarget = (accountId, receiveId) => ({
  transportId: FEISHU_TRANSPORT_ID,
  transportAccountId: accountId,
  externalChatId: receiveId,
  externalUserId: receiveId,
  channelKind: "dm",
  title: receiveId,
  description: `direct ${inferReceiveIdType(receiveId, "dm")} receiver`,
  source: "plugin",
  targetKind: "contact"
});
var contactMatchesQuery = (item, normalizedQuery) => {
  if (!normalizedQuery) return true;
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
  ].some((value) => normalizeSearchable(value).includes(normalizedQuery));
};
var dedupeTargets = (targets) => {
  const deduped = /* @__PURE__ */ new Map();
  for (const target of targets) {
    deduped.set(
      [
        target.transportId,
        target.transportAccountId,
        target.externalChatId,
        target.externalThreadId || "-",
        target.channelKind
      ].join(":"),
      target
    );
  }
  return [...deduped.values()];
};
var resolveMessageReceiver = (command) => {
  const externalUserId = String(command.audience.externalUserId ?? "").trim();
  const externalChatId = String(command.audience.externalChatId ?? "").trim();
  const receiveId = (command.audience.kind === "user" || command.audience.chatKind === "dm") && externalUserId ? externalUserId : externalChatId;
  return {
    receiveId,
    receiveIdType: inferReceiveIdType(receiveId, command.audience.chatKind)
  };
};
var normalizeChatDescription = (item) => {
  const parts = [
    typeof item.description === "string" ? item.description.trim() : "",
    item.external ? "External chat" : "",
    typeof item.tenant_key === "string" && item.tenant_key.trim() ? `Tenant ${item.tenant_key.trim()}` : ""
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" \xB7 ") : void 0;
};
var chatItemToTarget = (accountId, item) => {
  const chatId = String(item.chat_id ?? "").trim();
  if (!chatId) return null;
  const status = String(item.chat_status ?? "normal").trim().toLowerCase();
  if (status === "dissolved" || status === "dissolved_save") return null;
  const title = String(item.name ?? "").trim() || chatId;
  const description = normalizeChatDescription(item);
  return {
    transportId: FEISHU_TRANSPORT_ID,
    transportAccountId: accountId,
    externalChatId: chatId,
    channelKind: "group",
    title,
    ...description ? { description } : {},
    source: "plugin",
    targetKind: "group"
  };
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
    version: "0.1.0",
    protocolVersion: 2,
    platformKind: "feishu"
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
  getCapabilities(_accountId) {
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
        "text",
        "rich_text",
        "image",
        "file",
        "card_callback"
      ],
      supportedOutboundPayloadTypes: ["text"]
    };
  }
  getDiagnostics(accountId) {
    const observedAt = new Date(this.now()).toISOString();
    const checks = [];
    let config = null;
    try {
      config = this.resolveAccountConfig(accountId);
      checks.push({
        id: "account_config",
        status: "pass",
        message: "Feishu account credentials are configured.",
        observedAt,
        detail: {
          domain: config.domain ?? "feishu",
          allowedChatCount: config.allowedChatIds?.size ?? null,
          groupAtOnly: config.groupAtOnly,
          includeBotMessages: config.includeBotMessages
        }
      });
    } catch (error) {
      checks.push({
        id: "account_config",
        status: "fail",
        message: error instanceof Error ? error.message : String(error),
        observedAt
      });
    }
    const state = this.accountRuntimeStates.get(accountId) ?? "disconnected";
    checks.push({
      id: "websocket_state",
      status: state === "connected" ? "pass" : state === "fatal" ? "fail" : "warn",
      message: state === "connected" ? "Feishu websocket is connected." : `Feishu websocket state is ${state}.`,
      observedAt,
      detail: { state }
    });
    checks.push({
      id: "capabilities",
      status: "pass",
      message: "Feishu IM v2 capabilities are available.",
      observedAt,
      detail: this.getCapabilities(accountId)
    });
    const hasFailure = checks.some((check) => check.status === "fail");
    const hasWarning = checks.some((check) => check.status === "warn");
    return {
      accountId,
      status: hasFailure ? "unavailable" : hasWarning ? "degraded" : "healthy",
      checks
    };
  }
  async listTargets(input) {
    const accountId = String(input.accountId ?? "").trim();
    if (!accountId) throw new Error("accountId is required");
    if (input.channelKind === "thread") return [];
    const client = this.getOrCreateApiClient(accountId);
    const query = String(input.query ?? "").trim();
    const limit = normalizeListTargetLimit(input.limit);
    const includeGroups = !input.channelKind || input.channelKind === "group";
    const includeContacts = input.channelKind === "dm" || !input.channelKind && Boolean(query) && (isEmailQuery(query) || isMobileQuery(query) || isDirectFeishuReceiverId(query));
    const targets = [];
    if (includeGroups) {
      targets.push(...await this.listGroupTargets(client, accountId, query, limit));
    }
    if (includeContacts) {
      targets.push(...await this.listContactTargets(client, accountId, query, limit));
    }
    return dedupeTargets(targets).slice(0, limit);
  }
  async listGroupTargets(client, accountId, query, limit) {
    const chatApi = resolveChatApi(client);
    const response = query && chatApi.search ? assertApiSuccess(
      "Feishu chat.search",
      await chatApi.search({
        params: {
          query,
          page_size: limit,
          user_id_type: "open_id"
        }
      })
    ) : chatApi.list ? assertApiSuccess(
      "Feishu chat.list",
      await chatApi.list({
        params: {
          page_size: limit,
          sort_type: "ByActiveTimeDesc",
          user_id_type: "open_id"
        }
      })
    ) : null;
    return (response?.data?.items ?? []).map((item) => chatItemToTarget(accountId, item)).filter((item) => Boolean(item));
  }
  async listContactTargets(client, accountId, query, limit) {
    const contactApi = resolveContactUserApi(client);
    const normalizedQuery = normalizeSearchable(query);
    if (query && (isEmailQuery(query) || isMobileQuery(query))) {
      if (contactApi.batchGetId) {
        const directTargets = await this.batchResolveContactTargets(
          contactApi,
          accountId,
          query
        );
        if (directTargets.length > 0) return directTargets.slice(0, limit);
      }
      return [directReceiverTarget(accountId, query)];
    }
    if (query && isDirectFeishuReceiverId(query)) {
      return [directReceiverTarget(accountId, query)];
    }
    if (!contactApi.list) {
      throw new Error(
        "Feishu SDK client does not expose contact.user.list API for contact search"
      );
    }
    const targets = [];
    let pageToken;
    for (let page = 0; page < FEISHU_CONTACT_SEARCH_MAX_PAGES; page += 1) {
      const response = assertApiSuccess(
        "Feishu contact.user.list",
        await contactApi.list({
          params: {
            user_id_type: "open_id",
            department_id_type: "open_department_id",
            page_size: FEISHU_CONTACT_PAGE_SIZE,
            ...pageToken ? { page_token: pageToken } : {}
          }
        })
      );
      for (const item of response.data?.items ?? []) {
        if (!contactMatchesQuery(item, normalizedQuery)) continue;
        const target = contactItemToTarget(accountId, item);
        if (target) targets.push(target);
        if (targets.length >= limit) return targets;
      }
      if (!response.data?.has_more || !response.data.page_token) break;
      pageToken = response.data.page_token;
    }
    return targets;
  }
  async batchResolveContactTargets(contactApi, accountId, query) {
    if (!contactApi.batchGetId) return [];
    const response = assertApiSuccess(
      "Feishu contact.user.batchGetId",
      await contactApi.batchGetId({
        data: {
          ...isEmailQuery(query) ? { emails: [query] } : {},
          ...isMobileQuery(query) ? { mobiles: [query] } : {},
          include_resigned: false
        },
        params: {
          user_id_type: "open_id"
        }
      })
    );
    return (response.data?.user_list ?? []).map((item) => contactItemToTarget(accountId, item, query)).filter((item) => Boolean(item));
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
          const event = data;
          const meta = inboundEventLogMeta(accountId, event);
          this.logger.debug("Feishu inbound event received", meta);
          let result;
          try {
            result = buildFeishuInboundEventResult(event, {
              accountId,
              appId: connected.config.appId,
              allowedChatIds: connected.config.allowedChatIds,
              groupAtOnly: connected.config.groupAtOnly,
              includeBotMessages: connected.config.includeBotMessages
            });
          } catch (error) {
            this.logger.error("Feishu inbound event failed to parse", {
              ...meta,
              error: formatUnknown(error)
            });
            return;
          }
          const inboundEvent = result.event;
          if (!inboundEvent) {
            this.logger.debug("Feishu inbound event dropped", {
              ...meta,
              reason: result.dropReason ?? "unknown"
            });
            return;
          }
          const remembered = rememberInboundMessage(
            connected.recentInboundMessageIds,
            inboundEvent.message.id,
            this.now()
          );
          if (!remembered) {
            this.logger.debug("Feishu inbound event dropped", {
              ...meta,
              reason: "duplicate_message"
            });
            return;
          }
          this.logger.debug("Feishu inbound event queued", {
            ...meta,
            chatKind: inboundEvent.chat.kind,
            threadId: inboundEvent.thread?.id ?? ""
          });
          this.enqueueInbound(inboundEvent);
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
    const outgoing = extractOutgoingText(command.payload);
    const text = outgoing.text;
    if (!text) {
      return {
        status: "failed",
        degradeMode: outgoing.degradeMode,
        error: "Feishu transport requires a text-compatible payload"
      };
    }
    const client = this.getOrCreateApiClient(command.accountId);
    const messageApi = resolveMessageApi(client);
    const content = JSON.stringify({ text });
    const uuid = buildDeliveryUuid(command.deliveryId);
    const replyMessageId = String(command.replyContext?.rootMessageId ?? "").trim() || String(command.audience.externalThreadId ?? "").trim();
    if (command.audience.kind === "thread" && replyMessageId) {
      const response2 = assertApiSuccess(
        "Feishu message.reply",
        await messageApi.reply({
          path: {
            message_id: replyMessageId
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
        degradeMode: outgoing.degradeMode,
        raw: response2
      };
    }
    const receiver = resolveMessageReceiver(command);
    if (!receiver.receiveId) {
      return {
        status: "failed",
        error: "Feishu transport requires an externalChatId or externalUserId receiver"
      };
    }
    const response = assertApiSuccess(
      "Feishu message.create",
      await messageApi.create({
        params: {
          receive_id_type: receiver.receiveIdType
        },
        data: {
          receive_id: receiver.receiveId,
          msg_type: "text",
          content,
          uuid
        }
      })
    );
    return {
      status: "sent",
      externalMessageId: response.data?.message_id ?? null,
      degradeMode: outgoing.degradeMode,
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
  enqueueInbound(event) {
    this.inboundQueue = this.inboundQueue.catch(() => void 0).then(async () => {
      for (const handler of this.handlers) {
        await handler(event);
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
  description: "Feishu IM transport v2 plugin using long connection receive-message v2.0 events (SDK key im.message.receive_v1) and bot message APIs.",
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
          description: "Only handle group messages that mention the bot. Requires the Feishu group @ message receive permission."
        },
        {
          key: "includeBotMessages",
          type: "boolean",
          label: "Include Bot Messages",
          defaultValue: false,
          description: "Include messages sent by bots. For group @ messages this requires im:message.group_at_msg.include_bot:readonly."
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