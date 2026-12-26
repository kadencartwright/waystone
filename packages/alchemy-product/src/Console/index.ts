import type * as Api from "@alchemy.run/domain/Api"
import * as UI from "@alchemy.run/domain/EffectUI"

/** Only query services are mounted. Remount the returned layer on a session change.
 * A new service namespace prevents even late previous responses from being reused. */
export const ProductConsole = {
  from<A extends Api.Any>(api: A & ("layer" extends keyof Api.ClientOf<A> ? never : unknown)) {
    let key: string | undefined,
      generation = 0
    const instance = crypto.randomUUID()
    function make() {
      const scoped = Object.create(api, {
        apiName: { value: api.apiName + "/console/" + instance + "/" + generation },
        serves: { value: api.serves.filter((s) => s.kind === "Query") },
      }) as typeof api
      return UI.make<A>(scoped) as Pick<
        UI.ClientOf<A>,
        Extract<keyof UI.ClientOf<A>, "layer" | Api.QueriesOf<A>["queryName"]>
      >
    }
    let ui = make()
    return {
      get ui() {
        return ui
      },
      session(tenant: string, user: string) {
        const next = JSON.stringify([tenant, user])
        if (next !== key) {
          key = next
          generation++
          ui = make()
        }
        return ui
      },
    }
  },
}
