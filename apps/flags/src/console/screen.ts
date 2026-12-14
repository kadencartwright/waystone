import { Command, Subscription, UiSchema, type View } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
import { Effect, Layer, Queue, Redacted, Scheduler, Schema, Stream } from "effect"
import { render, type Markup, type UI } from "./view"

type Fields = Record<string, unknown>
type Update = (current: unknown) => unknown
type Task = Effect.Effect<void, Error>
// Effects can close over input values and credentials. Keep them opaque to
// the UI inspector and let Command own the entire request fiber.
const action = Schema.Redacted(
  Schema.declare<Task>((x): x is Task => Effect.isEffect(x)),
  { disallowJsonEncode: true },
)
const Messages = UiSchema.TaggedEnum({
  ChangedField: {
    name: Schema.String,
    update: Schema.declare<Update>((x): x is Update => typeof x === "function"),
  },
  RequestedAction: { name: Schema.String, task: action },
  FinishedAction: { name: Schema.String, error: Schema.String },
  ClearedError: { name: Schema.String },
})
export type Message = typeof Messages.Type
const RunAction = Command.make(
  "RunAction",
  { args: { name: Schema.String, task: action } },
  ({ name, task }) =>
    Redacted.value(task).pipe(
      Effect.match({
        onSuccess: () => Messages.FinishedAction({ name, error: "" }),
        onFailure: ({ message }) => Messages.FinishedAction({ name, error: message }),
      }),
    ),
)
type Actions = Record<string, { busy: boolean; error: string }>
type Model = { fields: Fields; actions: Actions; lifetime: Lifetime }
const Model = Schema.declare<Model>(
  (x): x is Model => !!x && typeof x === "object" && "fields" in x && "lifetime" in x,
)

// One inbox for each mounted component. Event callbacks can cross a component
// boundary, but always deliver messages to the instance that owns the field.
class Lifetime {
  send: (msg: Message) => void = (msg) => {
    this.pending.push(msg)
  }
  private pending: Message[] = []
  readonly inbox = Subscription.make(
    "events",
    Stream.callback<Message>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          this.send = (msg) => {
            Queue.offerUnsafe(queue, msg)
          }
          this.pending.splice(0).forEach(this.send)
        }),
        () =>
          Effect.sync(() => {
            this.send = () => {}
          }),
      ),
    ),
  )
  readonly memo = new Map<string, { deps: readonly unknown[]; value: unknown }>()
  memoize<T>(name: string, make: () => T, deps: readonly unknown[]): T {
    const entry = this.memo.get(name)
    if (entry && entry.deps.length === deps.length && deps.every((dep, i) => Object.is(dep, entry.deps[i])))
      return entry.value as T
    const value = make()
    this.memo.set(name, { deps, value })
    return value
  }
}

// Synchronous form parsers and validators report expected input failures by throwing.
export const validateInput = <A>(parse: () => A) =>
  Effect.try({ try: parse, catch: (cause) => (cause instanceof Error ? cause : new Error("Invalid input")) })

export const copyText = (text: string, fallback: string) =>
  Effect.tryPromise({ try: () => navigator.clipboard.writeText(text), catch: () => new Error(fallback) })

type Setter<T> = (next: T | ((prior: T) => T)) => void
export class Screen<M extends Fields> {
  readonly subscriptions: Subscription.Subscription<Message>[] = []
  constructor(private readonly current: Model) {}
  bind<K extends keyof M & string>(name: K): [M[K], Setter<M[K]>] {
    const lifetime = this.current.lifetime
    return [
      this.current.fields[name] as M[K],
      this.memo<Setter<M[K]>>(
        "setter:" + name,
        () => (next) =>
          lifetime.send(
            Messages.ChangedField({
              name,
              update: typeof next === "function" ? (next as Update) : () => next,
            }),
          ),
        [],
      ),
    ]
  }
  action(name = "submit") {
    const { lifetime, actions } = this.current
    return {
      ...(actions[name] ?? { busy: false, error: "" }),
      run: (task: Task) => lifetime.send(Messages.RequestedAction({ name, task: Redacted.make(task) })),
      clearError: () => lifetime.send(Messages.ClearedError({ name })),
    }
  }
  memo<T>(name: string, make: () => T, deps: readonly unknown[]) {
    return this.current.lifetime.memoize(name, make, deps)
  }
  ref<T>(name: string, initial: T | null) {
    return this.memo(name, () => ({ current: initial }), [])
  }
  // Reads live in the same scope as the component that started them. Effect
  // interrupts the previous request when its inputs change or it unmounts.
  effect(name: string, task: Effect.Effect<void>, deps: readonly unknown[]) {
    const revision = this.memo(name, () => ++generation, deps)
    this.subscriptions.push(Subscription.make(name, revision, () => Stream.fromEffectDrain(task)))
  }
  // Closing a Subscription interrupts its Effect and synchronously disposes
  // listeners, timers and in-flight reads before the next dependency starts.
  observe(name: string, start: () => void | (() => void), deps: readonly unknown[]) {
    const revision = this.memo(name, () => ++generation, deps)
    this.subscriptions.push(
      Subscription.make(name, revision, () =>
        Stream.callback<never>(() =>
          Effect.acquireRelease(Effect.sync(start), (cleanup) => Effect.sync(() => cleanup?.())),
        ),
      ),
    )
  }
}
let generation = 0

// Each declaration creates an independent Html.component. The initializer
// defines the field types used by bind. Repeated field updates reduce against
// the latest Model, including when one handler changes several fields.
export function screen<P extends object, M extends Fields>(
  name: string,
  init: (props: P) => M,
  view: (ui: Screen<M>, props: P) => Markup | null,
) {
  const projections = new WeakMap<Model, { props: P; ui: Screen<M>; body: Markup | null }>()
  function project(model: Model, props: P) {
    const prior = projections.get(model)
    if (prior && prior.props === props) return prior
    const ui = new Screen<M>(model)
    const projection = { props, ui, body: view(ui, props) }
    projections.set(model, projection)
    return projection
  }
  // Mount records can be inspected in Effect UI. Screens may receive session
  // credentials or one-time keys, which must stay out of serialized logs.
  const propsSchema = Schema.Redacted(
    Schema.declare<P>((p): p is P => !!p && typeof p === "object"),
    { disallowJsonEncode: true },
  )
  const Panel = Html.component({
    name,
    props: propsSchema,
    model: Model,
    message: Messages,
    restore: false,
  }).make({
    init: ({ props }) => ({ fields: init(Redacted.value(props)), actions: {}, lifetime: new Lifetime() }),
    update: {
      ChangedField: ({ model }, { name, update }) => {
        const value = update(model.fields[name])
        return Object.is(model.fields[name], value)
          ? model
          : { ...model, fields: { ...model.fields, [name]: value } }
      },
      RequestedAction: ($, { name, task }) => {
        if ($.model.actions[name]?.busy) return $.model
        return $.set({ ...$.model, actions: { ...$.model.actions, [name]: { busy: true, error: "" } } }).run(
          RunAction.make({ name, task }),
        )
      },
      ClearedError: ({ model }, { name }) =>
        !model.actions[name]?.error
          ? model
          : {
              ...model,
              actions: { ...model.actions, [name]: { ...model.actions[name], error: "" } },
            },
      FinishedAction: ({ model }, { name, error }) => ({
        ...model,
        actions: { ...model.actions, [name]: { busy: false, error } },
      }),
    },
    subscriptions: ({ model, props }) => [
      model.lifetime.inbox,
      ...project(model, Redacted.value(props)).ui.subscriptions,
    ],
    view: (h, model) => render(h, project(model, Redacted.value(h.props)).body),
  })
  return Object.assign((h: UI, props: P, key = name) => Panel(h, { props: Redacted.make(props), key }), {
    component: Panel,
  })
}

export const Root = Html.component({
  name: "Waystone",
  props: Schema.declare<Markup>((v): v is Markup => typeof v === "function"),
  model: Schema.Null,
  message: Messages,
}).make({ init: () => null, update: () => null, view: (h) => render(h, h.props) })
export function viewChild<Msg>(h: View.Helper<Msg, unknown>, key: string, render: Markup) {
  return Root(h, { key, props: render })
}
export function start(app: Layer.Layer<never>) {
  // Commit input changes before the next browser event, including a form submission.
  const scheduler = new Scheduler.MixedScheduler("async", (flush) => {
    let pending = true
    queueMicrotask(() => {
      if (pending) flush()
    })
    return () => {
      pending = false
    }
  })
  return Effect.runFork(Layer.launch(app).pipe(Effect.provideService(Scheduler.Scheduler, scheduler)))
}

export function mount(view: Markup) {
  return start(BrowserHost.mount(Root, view, document.getElementById("root")!, { head: false }))
}
