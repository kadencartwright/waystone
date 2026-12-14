/** Waymark browser client. Load once via <script src="…/waymark.js" data-key="…">. */
(() => {
  "use strict";
  const script = document.currentScript;
  const key = script?.dataset.key;
  if (!key || key.length > 512 || window.waymark) return;

  const endpoint = new URL(
    "/i/v0/e/",
    script.dataset.host || script.src || location.href,
  );
  const project = script.dataset.project;
  if (project !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(project)) return;
  const legacy = "waymark:" + key + ":";
  const prefix = project ? "waystone:" + project + ":" : legacy;
  const pageviews = script.dataset.pageviews === "true";
  const bytes = (value) => new TextEncoder().encode(value).byteLength;
  const object = (value) =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const valid = (value, length) =>
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= length &&
    value === value.trim() &&
    !/[\x00-\x1f\x7f]|[\ud800-\udfff]/u.test(value);
  const validId = (id) =>
    valid(id, 400) &&
    !/^(guest|anonymous|distinct_id|true|false|\[object Object\]|null|undefined|nan|-1)$/i.test(
      id,
    );
  const uuid = () => crypto.randomUUID();

  // Some browsers throw even when accessing the Storage object.
  function read(store, name) {
    try {
      return JSON.parse(window[store].getItem(prefix + name));
    } catch {
      return null;
    }
  }

  function write(store, name, value) {
    try {
      if (value == null) window[store].removeItem(prefix + name);
      else window[store].setItem(prefix + name, JSON.stringify(value));
    } catch {
      // Continue in memory in private browsing or if the origin is out of space.
    }
  }

  // Adopt the old key-scoped data once, while the original write key is
  // still active. Never restore a stale identity after logout or rotation.
  function migrate(store, names) {
    if (!project) return;
    try {
      const storage = window[store];
      if (storage.getItem(prefix + "migrated")) return;
      for (const name of names) {
        const value = storage.getItem(legacy + name);
        if (value !== null && storage.getItem(prefix + name) === null)
          storage.setItem(prefix + name, value);
      }
      storage.setItem(prefix + "migrated", "1");
      for (const name of names) storage.removeItem(legacy + name);
    } catch {
      // Honor a saved opt-out even when quota prevents copying its value.
      return false;
    }
  }
  const migrated = migrate("localStorage", ["consent", "actor"]);
  migrate("sessionStorage", ["session", "pending"]);
  const consent =
    read("localStorage", "consent") ?? (migrated === false ? false : null);
  let disabled =
    consent === false || (consent !== true && script.dataset.optOut === "true");
  let actor,
    session,
    registered = {};
  let queue = [],
    queuedBytes = 0;
  let timer,
    sending,
    controller,
    failures = 0;
  const header = '{"api_key":' + JSON.stringify(key) + ',"batch":[';
  const headerSize = bytes(header) + 2;
  const listeners = new Set();
  function identityChanged() {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A subscriber must never interrupt logout or consent revocation.
        console.warn("Waymark identity listener failed");
      }
    }
  }

  function restoreIdentity() {
    const saved = read("localStorage", "actor");
    actor =
      validId(saved?.id) &&
      valid(saved.device, 64) &&
      typeof saved.known === "boolean"
        ? saved
        : null;
    session = read("sessionStorage", "session");
    registered = {};
  }

  function currentActor() {
    if (!actor) {
      const id = uuid();
      actor = { id, device: id, known: false };
      write("localStorage", "actor", actor);
    }
    return actor;
  }

  function sessionId() {
    const now = Date.now();
    if (!valid(session?.id, 64) || !(now - session.last < 30 * 60 * 1000)) {
      session = { id: uuid() };
    }
    session.last = now;
    write("sessionStorage", "session", session);
    return session.id;
  }

  function saveQueue() {
    write(
      "sessionStorage",
      "pending",
      queue.length ? queue.map((item) => item.json) : null,
    );
  }

  function append(json) {
    const size = bytes(json);
    if (size > 16384 || queue.length >= 500 || queuedBytes + size > 1048576)
      return false;
    queue.push({ json, size });
    queuedBytes += size;
    return true;
  }

  function schedule(ms) {
    clearTimeout(timer);
    if (!disabled && queue.length) timer = setTimeout(flush, ms);
  }

  function enqueue(event, properties, person, identity) {
    if (disabled || !valid(event, 200) || !object(properties)) return false;
    const props = { ...registered, ...properties };
    // Only identify() may create a link between two distinct IDs.
    for (const name of [
      "distinct_id",
      "$distinct_id",
      "$user_id",
      "anon_distinct_id",
      "$anon_distinct_id",
      "$set",
      "$set_once",
      "$unset",
      "$process_person_profile",
      "$alias",
      "alias",
      "api_key",
      "project_token",
      "token",
      "toJSON",
    ]) {
      delete props[name];
    }
    const id = uuid();
    try {
      if (
        !append(
          JSON.stringify({
            uuid: id,
            event,
            distinct_id: person.id,
            timestamp: new Date().toISOString(),
            properties: {
              ...props,
              ...identity,
              $is_identified: person.known,
              $device_id: person.device,
              $session_id: sessionId(),
            },
          }),
        )
      )
        return false;
    } catch {
      return false;
    }
    saveQueue();
    if (!sending && !failures && (queue.length === 1 || queue.length === 50)) {
      schedule(queue.length === 1 ? 2000 : 0);
    }
    return id;
  }

  function capture(event, properties = {}) {
    if (
      disabled ||
      ["$identify", "$create_alias", "$merge_dangerously"].includes(event)
    )
      return false;
    return enqueue(event, properties, currentActor());
  }

  function changeAccount(id, identity) {
    if (disabled || !validId(id)) return false;
    const prev = currentActor();
    const switching = prev.known && prev.id !== id;
    if (switching) {
      registered = {};
      session = null;
    }
    const next = { id, known: true, device: switching ? uuid() : prev.device };
    if (identity && !prev.known && prev.id !== id)
      identity.$anon_distinct_id = prev.id;
    const result = identity ? enqueue("$identify", {}, next, identity) : true;
    if (result) {
      actor = next;
      write("localStorage", "actor", actor);
      if (!prev.known || switching) identityChanged();
    } else if (switching) {
      reset();
    }
    return result;
  }

  function identify(id, set = {}, setOnce = {}) {
    if (!object(set) || !object(setOnce)) return false;
    return changeAccount(id, { $set: set, $set_once: setOnce });
  }

  function reset() {
    actor = session = null;
    registered = {};
    write("localStorage", "actor", null);
    write("sessionStorage", "session", null);
    identityChanged();
  }

  function optOut() {
    disabled = true;
    clearTimeout(timer);
    controller?.abort();
    queue = [];
    queuedBytes = failures = 0;
    saveQueue();
    reset();
    write("localStorage", "consent", false);
  }

  function optIn() {
    const changed = disabled;
    disabled = false;
    write("localStorage", "consent", true);
    if (changed) identityChanged();
  }

  // Bound keepalive requests below the browser's 64 KiB outstanding-body budget.
  // A retry reuses the same serialized events, including timestamps and UUIDs.
  async function drain() {
    let maxBatch = 50;
    let delivered = true;
    const pending = queue;
    while (!disabled && pending === queue && queue.length) {
      const batch = [];
      let size = headerSize;
      for (const item of queue) {
        if (batch.length >= maxBatch || size + item.size + 1 > 49152) break;
        batch.push(item.json);
        size += item.size + 1;
      }
      controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), 15000);
      let response, receipt;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          body: header + batch.join(",") + "]}",
          headers: { "Content-Type": "text/plain;charset=UTF-8" },
          credentials: "omit",
          referrerPolicy: "no-referrer",
          redirect: "error",
          keepalive: true,
          signal: controller.signal,
        });
        if (response.ok) receipt = await response.json();
      } catch {
        // A failed request or unreadable receipt leaves the batch pending.
      } finally {
        clearTimeout(deadline);
      }
      if (pending !== queue) return false;
      if (
        receipt?.status === 1 &&
        receipt.accepted + receipt.duplicates === batch.length
      ) {
        if (receipt.conflicts) {
          delivered = false;
          console.warn("Waymark received an identity conflict");
        }
      } else {
        if ([400, 413, 422].includes(response?.status)) {
          // Isolate a rejected event without losing its valid neighbors.
          if (batch.length > 1) {
            maxBatch = Math.ceil(batch.length / 2);
            continue;
          }
          delivered = false;
          console.warn(
            "Waymark dropped an invalid event (HTTP " + response.status + ")",
          );
        } else {
          const retry = response?.headers.get("Retry-After");
          const after =
            Number(retry) * 1000 || Date.parse(retry) - Date.now() || 0;
          const delay = Math.min(60000, 1000 * 2 ** Math.min(failures++, 6));
          schedule(
            Math.max(delay + Math.random() * 500, Math.min(after, 3600000)),
          );
          return false;
        }
      }
      for (const item of queue.splice(0, batch.length))
        queuedBytes -= item.size;
      failures = 0;
      maxBatch = 50;
      saveQueue();
    }
    return delivered;
  }

  function flush() {
    if (disabled) return Promise.resolve(false);
    if (sending) return sending;
    clearTimeout(timer);
    sending = drain().finally(() => {
      sending = null;
      if (queue.length && !failures) schedule(0);
    });
    return sending;
  }

  window.waymark = {
    capture,
    identify,
    reset,
    flush,
    // Use only after the application server has sent a signed $identify.
    adopt: (id) => changeAccount(id, null),
    get_anonymous_id: () =>
      disabled || currentActor().known ? null : actor.id,
    register(properties) {
      if (!disabled && object(properties))
        registered = { ...registered, ...properties };
    },
    get_distinct_id: () => (disabled ? null : currentActor().id),
    get_session_id: () => (disabled ? null : sessionId()),
    opt_out_capturing: optOut,
    opt_in_capturing: optIn,
    has_opted_out_capturing: () => disabled,
    onIdentityChange(listener) {
      if (typeof listener !== "function")
        throw new TypeError("Expected a listener");
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  if (consent === false) optOut();
  if (!disabled) {
    restoreIdentity();
    const backlog = read("sessionStorage", "pending");
    if (Array.isArray(backlog)) {
      for (const json of backlog) {
        try {
          if (typeof json === "string" && object(JSON.parse(json)))
            append(json);
        } catch {
          // Ignore malformed entries from an interrupted or incompatible client.
        }
      }
      schedule(0);
    }
  }

  window.addEventListener("storage", ({ key, newValue }) => {
    if (key === prefix + "consent") {
      if (newValue === "false") optOut();
      else if (newValue === "true") optIn();
    }
    if (!disabled && key === prefix + "actor") {
      restoreIdentity();
      session = null;
      identityChanged();
    }
  });
  window.addEventListener("online", flush);
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });

  if (pageviews) {
    let last;
    const visit = () => {
      if (location.pathname === last || disabled) return;
      last = location.pathname;
      capture("$pageview", { $pathname: last, $host: location.host });
    };
    for (const method of ["pushState", "replaceState"]) {
      const original = history[method];
      history[method] = function (...args) {
        const result = original.apply(this, args);
        visit();
        return result;
      };
    }
    window.addEventListener("popstate", visit);
    visit();
  }
})();
