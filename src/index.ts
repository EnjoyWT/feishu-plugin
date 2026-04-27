import {
  FEISHU_TRANSPORT_MANIFEST,
  FeishuTransportPlugin,
  resolveFeishuAccountConfig
} from './feishu-transport.js'
import type {
  BuiltinPluginModule,
  TransportPlugin,
  TransportRegisterContext
} from './piagent-types.js'

export const register = (ctx: TransportRegisterContext): TransportPlugin =>
  new FeishuTransportPlugin({
    logger: ctx.logger,
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(
        accountId,
        ctx.getAccountConfig?.(accountId) ?? null
      )
  })

export const feishuTransportModule: BuiltinPluginModule<
  TransportPlugin,
  TransportRegisterContext
> = {
  manifest: FEISHU_TRANSPORT_MANIFEST,
  register
}

export default {
  register
}
