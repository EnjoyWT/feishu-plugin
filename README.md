# Feishu Transport Plugin

这是一个给 PiAgent 用的飞书 IM transport 插件仓库。它按 PiAgent 当前的 external transport v1 规范实现了两条链路：

- 入站：通过飞书官方 Node SDK 的长连接模式接收 `im.message.receive_v1`
- 出站：通过飞书官方消息 API 发送文本消息，并在有 thread 上下文时走回复接口

## 当前实现

- 支持 `text` 入站消息
- 对 `post` 等可解析文本内容做尽量提取
- 对图片、文件、卡片等非文本入站先降级成占位文本
- 支持按 `chat_id + thread_id` 进行会话路由
- 支持将 thread 消息回复到飞书话题内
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
- 开启事件订阅，并订阅 `im.message.receive_v1`
- 事件接收方式使用长连接
- 至少具备消息接收与发送相关权限

推荐最小集合：

- 单聊接收：`im:message.p2p_msg:readonly`
- 群聊接收：`im:message.group_at_msg:readonly` 或更高权限
- 发消息：`im:message` / `im:message:send_as_bot` 中任一可用权限

## 开发

```bash
npm install
npm run build
npm test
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
