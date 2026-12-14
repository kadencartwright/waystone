import { screen } from "./screen"
import { RefreshCw } from "./icons"
import { request, getResource, type Session } from "./api"
import { Heading, Alert, errorText } from "./ui"

type Delivery = { version: number; attempt: number; due: number | null; status: number | null }
type Hooks = { url: string; hosts: string[]; deliveries: Delivery[] }
const status = (d: Delivery) =>
  d.status === -1
    ? "Cancelled"
    : d.status === null
      ? "Queued"
      : d.status === 0
        ? "Connection failed"
        : "HTTP " + d.status
export const Integrations = screen(
  "Integrations",
  (_: { session: Session }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: Hooks; error?: string } = {}
    const url = undefined as string | undefined
    const secret = ""
    const error = ""
    const busy = false
    return { resourceAttempt, resourceResult, url, secret, error, busy }
  },
  (ui, { session }) => {
    const hooks = getResource<Hooks>(ui, session, "hooks")
    const [url, setUrl] = ui.bind("url")
    const [secret, setSecret] = ui.bind("secret")
    const [error, setError] = ui.bind("error")
    const [busy, setBusy] = ui.bind("busy")
    const save = async (next: string, version?: number) => {
      if (
        !version &&
        hooks.data?.url &&
        !confirm(
          "Changing the webhook cancels pending deliveries and invalidates the old signing secret. Continue?",
        )
      )
        return
      setBusy(true)
      setError("")
      try {
        const saved = await request<{ secret?: string }>(
          session,
          version ? "hooks/" + version : "hooks",
          version ? { retry: true } : { url: next },
        )
        if (!version) {
          setSecret(saved.secret ?? "")
          setUrl(undefined)
        }
        hooks.retry()
      } catch (e) {
        setError(errorText(e))
      } finally {
        setBusy(false)
      }
    }
    const data = hooks.data
    return (
      <>
        <Heading title="Integrations" subtitle="Deliver signed release notifications to your backend.">
          <button onClick={hooks.retry}>
            <RefreshCw />
            Refresh
          </button>
        </Heading>
        <div className="stack">
          {(error || hooks.error) && <Alert>{error || hooks.error}</Alert>}
          {secret && (
            <div className="card pad stack">
              <h3>Save this signing secret now</h3>
              <p>It will only be shown once. Store it on the receiving server.</p>
              <pre>{secret}</pre>
              <button className="start" onClick={() => setSecret("")}>
                Hide secret
              </button>
            </div>
          )}
          {data && (
            <>
              <section className="card pad stack">
                <div className="between">
                  <h2>Release webhook</h2>
                  <span className="badge">{data.url ? "Configured" : "Off"}</span>
                </div>
                <p>
                  Send a signed POST after each publication. The message includes the environment, version and
                  publication time. Rules, values and credentials stay private.
                </p>
                <label>
                  Endpoint URL
                  <input
                    type="url"
                    placeholder="https://hooks.example.com/releases"
                    value={url ?? data.url}
                    onChange={(e) => setUrl(e.target.value)}
                  />
                </label>
                <small>
                  {data.hosts.length
                    ? "Allowed hosts include " + data.hosts.join(", ")
                    : "Set WEBHOOK_HOSTS to the allowed HTTPS hostnames in your Alchemy deployment to enable delivery."}
                </small>
                <div className="inline">
                  <button
                    className="primary"
                    disabled={busy || !data.hosts.length || !(url ?? data.url)}
                    onClick={() => save(url ?? data.url)}
                  >
                    {data.url ? "Save and rotate secret" : "Create webhook"}
                  </button>
                  {data.url && (
                    <button disabled={busy} onClick={() => save("")}>
                      Remove webhook
                    </button>
                  )}
                </div>
                <details>
                  <summary>Verify incoming requests</summary>
                  <p>
                    Compute HMAC-SHA256 over the Flagstone-Timestamp header, a dot and the exact request body
                    with the signing secret. Compare the lowercase hex digest with Flagstone-Signature after
                    removing its v1= prefix. Check timestamp freshness and deduplicate by Flagstone-Id.
                  </p>
                </details>
              </section>
              <section className="card pad stack">
                <h2>Recent deliveries</h2>
                {!data.deliveries.length ? (
                  <p>
                    Publish after configuring the endpoint to see deliveries. The production Worker processes
                    the queue every minute.
                  </p>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Release</th>
                          <th>Status</th>
                          <th>Attempts</th>
                          <th>Next attempt</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.deliveries.map((d) => (
                          <tr key={d.version}>
                            <td>v{d.version}</td>
                            <td>{status(d)}</td>
                            <td>{d.attempt}</td>
                            <td>
                              {d.due ? (
                                new Date(d.due * 1000).toLocaleString()
                              ) : d.attempt >= 6 && d.status !== -1 && (!d.status || d.status >= 300) ? (
                                <button disabled={busy} onClick={() => save("", d.version)}>
                                  Retry
                                </button>
                              ) : (
                                "—"
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}
          <section className="card pad stack">
            <h2>Application SDKs</h2>
            <p>
              Use the server key for Effect, Node.js and .NET applications. Give browsers a scoped session
              issued by your server.
            </p>
            <pre>{`@waystone/server/effect
@waystone/server/openfeature
@waystone/browser
@waystone/browser/openfeature
Waystone.Server (.NET)`}</pre>
          </section>
        </div>
      </>
    )
  },
)
