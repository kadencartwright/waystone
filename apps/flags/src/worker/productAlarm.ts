import { DurableObject } from "cloudflare:workers"
import { runtime } from "./product.js"
import type { Env } from "./common.js"

export class ProductAlarm extends DurableObject<Env> {
  async arm(name: string, at: number) {
    await this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.ctx.storage
      const next = await storage.getAlarm()
      if (next !== null && next <= at) return
      await storage.put("name", name)
      await storage.setAlarm(at)
    })
  }
  override async alarm() {
    const name = await this.ctx.storage.get<string>("name")
    if (name) await runtime(this.env, name, (at) => this.arm(name, at)).drain()
  }
}
