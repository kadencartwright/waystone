import { bindings, primary, type Environment } from "./Cloudflare/Bindings.ts";
import { mount, type Settings } from "./Cloudflare/Mount.ts";
import { ProductCoordinator } from "./Cloudflare/ProductCoordinator.ts";
import type { Scheduler } from "./Cloudflare/ProfileStore.ts";
import { stackProps, assets, providers } from "./Cloudflare/Stack.ts";
export { channels } from "./Cloudflare/Channels.ts";
export { assets, providers, stackProps };
export { type Environment };
export function define(settings: Settings) {
  return {
    settings,
    live: (
      env: Environment,
      alarm: { arm: (at: number) => Promise<void>; wake: Scheduler["wake"] },
    ) =>
      ProductCoordinator(
        primary(env),
        settings,
        bindings(env),
        alarm,
        env.MODE,
        Date.now,
        settings.batchLimit,
        settings,
      ),
    mount: mount.bind(null, settings),
  };
}
