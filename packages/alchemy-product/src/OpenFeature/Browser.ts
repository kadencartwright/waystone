import {
  OpenFeatureEventEmitter,
  ProviderEvents,
  FlagNotFoundError,
  TypeMismatchError,
  type JsonValue,
  type Provider,
  type ResolutionDetails,
} from "@openfeature/web-sdk"
import { createBrowserClient, type BrowserOptions } from "../sdk/browser.ts"

/** The application authenticates the session factory. A context change discards all old assignments. */
export class FlagstoneWebProvider implements Provider {
  readonly metadata = { name: "Flagstone" }
  readonly runsOn = "client"
  readonly events = new OpenFeatureEventEmitter()
  readonly client
  constructor(options: BrowserOptions) {
    this.client = createBrowserClient(options)
    this.client.subscribe(() => this.events.emit(ProviderEvents.ConfigurationChanged, {}))
  }
  async initialize() {
    await this.client.start()
  }
  async onContextChange() {
    this.client.invalidate()
    await this.client.start()
  }
  async onClose() {
    this.client.close()
  }
  private resolve<T extends JsonValue>(key: string, type: string): ResolutionDetails<T> {
    const result = key.startsWith("variable:")
      ? this.client.variable(key.slice(9))
      : this.client.decision(key)
    if (!result) throw new FlagNotFoundError()
    if (typeof result.value !== type) throw new TypeMismatchError()
    return {
      value: result.value as T,
      variant: result.variant,
      reason: result.overridden ? "STATIC" : "TARGETING_MATCH",
      ...(result.overridden && { flagMetadata: { development: true, overridden: true } }),
    }
  }
  resolveBooleanEvaluation(key: string, _fallback: boolean) {
    return this.resolve<boolean>(key, "boolean")
  }
  resolveNumberEvaluation(key: string, _fallback: number) {
    return this.resolve<number>(key, "number")
  }
  resolveStringEvaluation(key: string, _fallback: string) {
    return this.resolve<string>(key, "string")
  }
  resolveObjectEvaluation<T extends JsonValue>(key: string, _fallback: T) {
    return this.resolve<T>(key, "object")
  }
}
