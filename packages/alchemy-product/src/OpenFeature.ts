import {
  FlagNotFoundError,
  GeneralError,
  InvalidContextError,
  TargetingKeyMissingError,
  TypeMismatchError,
  type EvaluationContext,
  type JsonValue,
  type Provider,
  type ResolutionDetails,
} from "@openfeature/server-sdk"
import { createClient, validateContext, type ClientOptions, type Context } from "./Server.ts"

function subject({ targetingKey, groups, ...attributes }: EvaluationContext): Context {
  if (typeof targetingKey !== "string" || !targetingKey.trim()) throw new TargetingKeyMissingError()
  try {
    // OpenFeature permits Dates. Use the same conversion as a JSON request.
    return validateContext(JSON.parse(JSON.stringify({ id: targetingKey, groups, attributes })))
  } catch {
    throw new InvalidContextError("Invalid targeting context")
  }
}

const variablePrefix = "variable:"

/** A server-side OpenFeature provider. Private snapshots are revalidated on demand with ETags. */
export class FlagstoneProvider implements Provider {
  readonly metadata = { name: "Flagstone" }
  readonly runsOn = "server"
  readonly #client: ReturnType<typeof createClient>
  #lastChecked = -Infinity
  #refreshing?: Promise<void>

  constructor(options: ClientOptions) {
    this.#client = createClient(options)
  }

  async initialize() {
    const now = Date.now()
    if (now >= this.#lastChecked && now - this.#lastChecked < 5_000) return
    this.#refreshing ??= this.#client
      .refresh()
      .then(() => {
        this.#lastChecked = now
      })
      .catch(() => {
        throw new GeneralError("Failed to refresh the Flagstone snapshot")
      })
      .finally(() => {
        this.#refreshing = undefined
      })
    await this.#refreshing
  }

  async #resolve<T extends JsonValue>(
    key: string,
    fallback: T,
    context: EvaluationContext,
    type: "string" | "number" | "boolean" | "object",
  ): Promise<ResolutionDetails<T>> {
    const input = subject(context)
    await this.initialize()
    const variable = key.startsWith(variablePrefix) ? key.slice(variablePrefix.length) : undefined
    const flag = variable === undefined ? key : this.#client.variableOwner(variable)
    if (!flag) throw new FlagNotFoundError()
    const { decisions, version, development } = this.#client.local(input, { keys: [flag] })
    if (!Object.hasOwn(decisions, flag)) throw new FlagNotFoundError()
    const decision = decisions[flag]
    const reason =
      decision.reason === "disabled"
        ? "DISABLED"
        : decision.reason === "rule"
          ? "TARGETING_MATCH"
          : decision.reason === "weighted"
            ? "SPLIT"
            : "DEFAULT"
    const flagMetadata = {
      version,
      flag,
      ...(development ? { development: true, overridden: decision.reason === "override" } : {}),
      ...(decision.experiment ? { experiment: decision.experiment } : {}),
    }
    let value = decision.value
    if (variable !== undefined) {
      if (!decision.variableKeys?.includes(variable)) return { value: fallback, reason, flagMetadata }
      value = (value as Record<string, JsonValue>)[variable]
    }
    if (typeof value !== type) throw new TypeMismatchError()
    return {
      value: value as T,
      variant: decision.variant,
      reason: decision.reason === "override" ? "STATIC" : reason,
      flagMetadata,
    }
  }

  resolveBooleanEvaluation(key: string, fallback: boolean, context: EvaluationContext) {
    return this.#resolve(key, fallback, context, "boolean")
  }
  resolveStringEvaluation(key: string, fallback: string, context: EvaluationContext) {
    return this.#resolve(key, fallback, context, "string")
  }
  resolveNumberEvaluation(key: string, fallback: number, context: EvaluationContext) {
    return this.#resolve(key, fallback, context, "number")
  }
  resolveObjectEvaluation<T extends JsonValue>(key: string, fallback: T, context: EvaluationContext) {
    return this.#resolve(key, fallback, context, "object")
  }
}
