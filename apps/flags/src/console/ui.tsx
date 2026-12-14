import { AlertCircle, Check, X } from "lucide-react"
import { useEffect, useRef, type ReactNode } from "react"

export const pretty = (value: unknown) => JSON.stringify(value, null, 2)
export const percent = (rate: number) =>
  rate.toLocaleString(undefined, { style: "percent", maximumFractionDigits: 2 })
export const count = (n: number) => n.toLocaleString()
export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

export function Brand() {
  return (
    <div className="brand">
      <svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true">
        <rect width="30" height="30" rx="8" fill="var(--accent)" />
        <path d="M7 8.5 23 6v6.5L7 15z" fill="white" />
        <path d="M7 17.5 19 15v6.5L7 24z" fill="#bcbaff" />
      </svg>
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
  children: ReactNode
  close: () => void
  wide?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  return (
    <dialog
      aria-label={title}
      className={wide ? "wide" : ""}
      ref={dialog}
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

export function Alert({ children, success }: { children: ReactNode; success?: boolean }) {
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
  children?: ReactNode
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
