import {
  FEISHU_TRANSPORT_MANIFEST,
  FeishuTransportPlugin,
  resolveFeishuAccountConfig
} from './feishu-transport.js'
import type {
  BuiltinPluginModule,
  ImTransportPlugin,
  TransportRegisterContext
} from './piagent-types.js'

export const register = (ctx: TransportRegisterContext): ImTransportPlugin =>
  new FeishuTransportPlugin({
    logger: ctx.logger,
    resolveAccountConfig: (accountId) =>
      resolveFeishuAccountConfig(
        accountId,
        ctx.getAccountConfig?.(accountId) ?? null
      )
  })

export const feishuTransportModule: BuiltinPluginModule<
  ImTransportPlugin,
  TransportRegisterContext
> = {
  manifest: FEISHU_TRANSPORT_MANIFEST,
  register
}

export default {
  register
}
