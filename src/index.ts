import { createApp, defaultDeps } from './app'
import type { AppEnv } from './env'
import { runScheduled } from './jobs/scheduled'

const app = createApp()

export default {
  fetch: app.fetch,
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduled(controller.cron, env, defaultDeps, new Date()))
  },
} satisfies ExportedHandler<AppEnv>
