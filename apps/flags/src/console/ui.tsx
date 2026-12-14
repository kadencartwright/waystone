import type { Content } from "./jsx-runtime"
import { AlertCircle, Check, X } from "./icons"

export const pretty = (value: unknown) => JSON.stringify(value, null, 2)
export const percent = (rate: number) =>
  rate.toLocaleString(undefined, { style: "percent", maximumFractionDigits: 2 })
export const count = (n: number) => n.toLocaleString()
export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

export function Brand() {
  return (
    <div className="brand">
      <span className="stones" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      Waystone
    </div>
  )
}

export function Modal({
  title,
  label,
  children,
  close,
  wide,
}: {
  title: string
  label?: string
  children: Content
  close: () => void
  wide?: boolean
}) {
  return (
    <dialog
      aria-label={title}
      className={wide ? "wide" : ""}
      modal
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
    >
      <div className="modal-head">
        <div>
          {label && <div className="eyebrow">{label}</div>}
          <h2>{title}</h2>
        </div>
        <button type="button" className="icon ghost" aria-label="Close" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  )
}

export function Alert({ children, success }: { children: Content; success?: boolean }) {
  return (
    <div role={success ? "status" : "alert"} className={`alert ${success ? "success" : ""}`}>
      {success ? <Check /> : <AlertCircle />}
      <div>{children}</div>
    </div>
  )
}

export function Toggle({ on, label, change }: { on: boolean; label: string; change: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      className="toggle"
      onClick={change}
    >
      <span />
    </button>
  )
}

export function Heading({
  title,
  subtitle,
  children,
}: {
  title: string
  subtitle: string
  children?: Content
}) {
  return (
    <div className="heading">
      <div>
        <h1>{title}</h1>
        <p>{subtitle}</p>
      </div>
      {children}
    </div>
  )
}

export function ResourceState({ error, retry }: { error?: string; retry: () => void }) {
  return error ? (
    <div className="stack">
      <Alert>{error}</Alert>
      <button className="start" onClick={retry}>
        Try again
      </button>
    </div>
  ) : (
    <p role="status">Loading…</p>
  )
}
