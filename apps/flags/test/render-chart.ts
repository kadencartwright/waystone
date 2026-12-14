import { Html, HtmlServer } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { expect } from "vitest"
import type { View } from "@effect/ui"

export type Markup = (h: Html.H<string>) => View.Content<string>
export async function renderToHtml(view: Markup) {
  const Fixture = Html.component({ name: "ChartFixture", model: Schema.Null, message: Schema.String }).make({
    init: () => null,
    update: () => null,
    view,
  })
  const { html, failures } = await Effect.runPromise(HtmlServer.renderToHtml(Fixture, {}))
  expect(failures).toHaveLength(0)
  return html
}
