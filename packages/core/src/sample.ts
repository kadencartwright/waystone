import type { Config, Context } from "./types.ts"

export const sampleContext: Context = {
  id: "visitor-42",
  attributes: { country: "CA", appVersion: "3.12.0", staff: false },
  groups: { workspace: { id: "studio-18", attributes: { plan: "pro", seats: 24 } } },
}

// The console offers this as an explicit draft. Production always starts empty.
export const sampleConfig: Config = {
  segments: {
    "pro-teams": {
      all: [
        { path: "groups.workspace.attributes.plan", op: "in", value: ["pro", "business"] },
        { path: "groups.workspace.attributes.seats", op: "gte", value: 5 },
      ],
    },
  },
  flags: [
    {
      key: "command-menu",
      description: "Workspace rollout of keyboard navigation",
      enabled: true,
      group: "workspace",
      fallback: "off",
      variants: [
        { key: "off", weight: 0, value: false },
        { key: "on", weight: 10000, value: true },
      ],
      rules: [
        { name: "Staff preview", when: { path: "attributes.staff", op: "eq", value: true }, variant: "on" },
        {
          name: "Pro teams on supported builds",
          when: {
            all: [
              { segment: "pro-teams" },
              { path: "attributes.appVersion", op: "semverGte", value: "3.9.0" },
            ],
          },
          rollout: 7500,
        },
      ],
    },
    {
      key: "search-layout",
      description: "Measure task completion with a compact results panel",
      enabled: true,
      fallback: "control",
      variants: [
        { key: "control", weight: 5000, value: { layout: "list", rows: 6 } },
        { key: "compact", weight: 5000, value: { layout: "grid", rows: 12 } },
      ],
      rules: [
        {
          name: "North America",
          when: {
            all: [
              { path: "attributes.country", op: "in", value: ["CA", "US", "MX"] },
              { not: { path: "attributes.staff", op: "eq", value: true } },
            ],
          },
        },
      ],
      experiment: {
        id: "search-layout-v1",
        control: "control",
        windowHours: 24,
        minPerArm: 500,
        primary: { key: "task-completed", direction: "increase", threshold: 0.01 },
        guardrails: [{ key: "search-error", direction: "decrease", threshold: 0.005 }],
        layer: { key: "discovery", start: 0, end: 10000 },
      },
    },
    {
      key: "menu-shortcuts",
      description: "Show shortcuts only when the command menu is available",
      enabled: true,
      fallback: "hidden",
      variants: [
        { key: "hidden", weight: 0, value: [] },
        { key: "visible", weight: 10000, value: ["find", "pin", "share"] },
      ],
      rules: [{ name: "Menu enabled", when: { flag: "command-menu", variant: "on" } }],
    },
    {
      key: "checkout-offer",
      description: "Serve the invitation, badge and trial length together",
      enabled: true,
      fallback: "standard",
      variables: [
        { key: "checkout-label", type: "string" },
        { key: "show-badge", type: "boolean" },
        { key: "trial-days", type: "number" },
        { key: "badge-style", type: "json" },
      ],
      variants: [
        {
          key: "standard",
          name: "Standard checkout",
          weight: 6000,
          value: {
            "checkout-label": "Subscribe",
            "show-badge": false,
            "trial-days": 0,
            "badge-style": {},
          },
        },
        {
          key: "week",
          name: "Weekly trial",
          weight: 2500,
          value: {
            "checkout-label": "Try a week",
            "show-badge": true,
            "trial-days": 7,
            "badge-style": { tone: "blue" },
          },
        },
        {
          key: "month",
          name: "Monthly trial",
          weight: 1500,
          value: {
            "checkout-label": "Try 30 days",
            "show-badge": true,
            "trial-days": 30,
            "badge-style": { tone: "green" },
          },
        },
      ],
      rules: [
        {
          name: "Staff preview",
          when: { path: "attributes.staff", op: "eq", value: true },
          variant: "month",
        },
        {
          name: "Pro teams",
          when: { segment: "pro-teams" },
          weights: { standard: 0, week: 5000, month: 5000 },
        },
        { name: "Everyone else", when: { all: [] } },
      ],
    },
  ],
}
