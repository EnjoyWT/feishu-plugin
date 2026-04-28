# Feishu Transport Plugin

这是一个给 PiAgent 用的飞书 IM transport 插件仓库。它按 PiAgent 当前的 IM transport v2 插件协议实现两条链路：

- 入站：通过飞书官方 Node SDK 的长连接模式接收 `im.message.receive_v1`
- 出站：通过飞书官方消息 API 发送文本消息，并在有 thread 上下文时走回复接口

## 当前实现

- 支持 `text` 入站消息
- 对 `post` 等可解析文本内容做尽量提取
- 对图片、文件、卡片等非文本入站先降级成占位文本
- 入站事件导出为 PiAgent IM v2 contract，包含 `protocolVersion: 2`、平台、chat、sender、thread、message 和 routing hint
- 支持插件自检 `getDiagnostics(accountId)`，用于 PiAgent diagnostics 汇总账号配置、websocket 状态和能力声明
- 支持通过 `imTool list_targets` 查询机器人可见群聊
- 支持通过邮箱/手机号精确解析私聊联系人
- 支持在可见通讯录范围内按姓名、邮箱、手机号、用户 ID 搜索私聊联系人
- 支持按 `chat_id + thread_id` 进行会话路由
- 支持将 thread 消息回复到飞书话题内
- 支持按 `chat_id`、`open_id`、`user_id`、`union_id`、`email` 发送文本消息
- 支持在 PiAgent 插件设置页配置一套飞书应用凭证

## 仓库结构

```text
feishu-plugin/
  .piagent-plugin/plugin.json
  src/
  test/
  dist/
```

PiAgent 加载这个插件时，真正读取的是 `.piagent-plugin/plugin.json` 和其中声明的 `dist/index.mjs`。

## 配置

插件 manifest 已声明 PiAgent 插件设置页需要的账号配置字段：

- `appId`
- `appSecret`
- `allowedChatIds`
- `groupAtOnly`
- `includeBotMessages`
- `domain`

运行时只读取宿主通过 `ctx.getAccountConfig(accountId)` 提供的已保存账号配置，不再从环境变量读取凭证或默认 account。

插件不会自行启动。只有宿主侧明确启用插件，并且存在已保存、已启用、必填配置完整的账号时，宿主才会调用 `connect(accountId)`。

## 飞书开放平台侧要求

按 2026-04-23 的飞书官方文档，这个插件依赖以下能力：

- 应用类型：企业自建应用
- 开启机器人能力
- 开启事件订阅，在事件配置里添加「接收消息 v2.0」
  - 飞书控制台展示的是事件名称；Node SDK 注册 key 是 `im.message.receive_v1`
- 事件接收方式使用长连接
- 至少具备消息接收与发送相关权限

推荐最小集合：

- 单聊接收：`im:message.p2p_msg:readonly`
- 群聊 @ 机器人接收：`im:message.group_at_msg:readonly`
- 群聊 @ 机器人接收且包含机器人发送的消息：`im:message.group_at_msg.include_bot:readonly`
  - 只有需要处理其他机器人发出的群聊 @ 消息时才打开插件设置里的 `includeBotMessages`
- 发消息：`im:message` / `im:message:send_as_bot` 中任一可用权限
- 查询群聊与联系人需要额外开通对应的群聊/通讯录可见范围和 API 权限。若权限不足，PiAgent 会显示飞书 API 返回的错误，而不是静默返回空列表。

## 目标查询与发送

查询群聊：

```json
{
  "action": "list_targets",
  "transportId": "feishu",
  "accountId": "default",
  "channelKind": "group",
  "query": "群名关键字"
}
```

查询私聊联系人：

```json
{
  "action": "list_targets",
  "transportId": "feishu",
  "accountId": "default",
  "channelKind": "dm",
  "query": "alice@example.com"
}
```

发送群聊消息：

```json
{
  "action": "send_message",
  "transportId": "feishu",
  "accountId": "default",
  "externalChatId": "oc_xxx",
  "channelKind": "group",
  "text": "hello"
}
```

发送私聊消息：

```json
{
  "action": "send_message",
  "transportId": "feishu",
  "accountId": "default",
  "externalUserId": "ou_xxx",
  "channelKind": "dm",
  "text": "hello"
}
```

## 开发

```bash
pnpm install
pnpm run build
pnpm test
```

## 安装到 PiAgent

本地构建完成后，可直接让 PiAgent 安装这个目录：

```bash
piagent plugins install /Users/sh/Desktop/sidework/feishu-plugin --force
```

如果后续改成 npm 包发布，宿主侧同样可以通过包规格安装。

## 路由语义

飞书的 thread 有两个不同标识：

- `thread_id`：适合做会话路由
- `root_id` / 根消息 `message_id`：适合做回复目标

这个插件会把两者分开处理：

- `routingKey` 用 `chat_id + thread_id`
- `externalThreadId` 保存真正可用于 `message.reply` 的根消息 id

这样可以保证同一话题消息进入同一条 PiAgent conversation，同时出站还能正确回到飞书话题里。
