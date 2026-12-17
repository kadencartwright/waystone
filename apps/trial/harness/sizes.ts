// Two sizes of the same trial. The local one checks the harness in minutes.
// Only the live one answers questions about Cloudflare.
export type Stage = {
  name: string
  // Requests per second.
  rate: number
  seconds: number
  events: number
  // How many people the events belong to. Each stage uses its own.
  users: number
  // Whether every request changes a trait, which costs a write and a fact.
  changing?: boolean
}
export type Sizes = {
  pollMs: number
  commitMinutes: number
  foldMinutes: number
  // How long capture may keep accepting someone who opted out.
  consentSeconds: number
  commit: { batches: number; everyMs: number; events: number }
  latency: {
    perBucket: number
    // Seconds an object is left alone before it is read once.
    idle: number[]
    later: number[]
    regions: DurableObjectLocationHint[]
    concurrency: number
  }
  fold: { users: number; waves: number }
  faults: { requests: number }
  replicas: {
    people: number
    regions: DurableObjectLocationHint[]
    // How many times a change, and an erasure, is followed to every region.
    rounds: number
    // How long the database is left alone before one person is checked.
    quietSeconds: number
    // New people arriving faster than one D1 database takes comfortably.
    burst: { rate: number; seconds: number; events: number }
  }
  load: { stages: Stage[]; deploySeconds: number }
  // Running totals after each step.
  scale: {
    steps: { events: number; identities: number }[]
    eventBytes: number
    perCall: number
    width: number
  }
}

const HOUR = 3_600

export const local: Sizes = {
  pollMs: 1_000,
  commitMinutes: 2,
  foldMinutes: 5,
  consentSeconds: 65,
  commit: { batches: 6, everyMs: 500, events: 5 },
  latency: { perBucket: 20, idle: [0, 5, 12], later: [20], regions: [], concurrency: 5 },
  fold: { users: 20, waves: 2 },
  faults: { requests: 8 },
  replicas: {
    people: 20,
    regions: ["enam", "weur"],
    rounds: 2,
    quietSeconds: 3,
    burst: { rate: 5, seconds: 4, events: 10 },
  },
  load: {
    stages: [
      { name: "steady", rate: 5, seconds: 6, events: 10, users: 50 },
      { name: "ramp-1", rate: 15, seconds: 4, events: 10, users: 50 },
      { name: "new-people", rate: 5, seconds: 4, events: 5, users: 100, changing: true },
      { name: "one-person", rate: 10, seconds: 4, events: 1, users: 1, changing: true },
    ],
    deploySeconds: 0,
  },
  scale: {
    steps: [
      { events: 2_000, identities: 1_000 },
      { events: 6_000, identities: 3_000 },
    ],
    eventBytes: 600,
    perCall: 1_000,
    width: 2,
  },
}

export const live: Sizes = {
  pollMs: 10_000,
  commitMinutes: 25,
  foldMinutes: 60,
  consentSeconds: 65,
  commit: { batches: 180, everyMs: 5_000, events: 10 },
  latency: {
    perBucket: 300,
    idle: [0, 15, 60, 15 * 60],
    later: [HOUR, 24 * HOUR],
    regions: ["weur", "apac"],
    concurrency: 10,
  },
  fold: { users: 400, waves: 3 },
  faults: { requests: 100 },
  replicas: {
    people: 100,
    regions: ["wnam", "enam", "weur", "apac", "oc", "sam"],
    rounds: 10,
    quietSeconds: 900,
    burst: { rate: 60, seconds: 40, events: 10 },
  },
  load: {
    // 60 million events a month is 23 a second on average. Steady is 20 times
    // that, and the last ramp is 170 times.
    stages: [
      { name: "steady", rate: 25, seconds: 600, events: 20, users: 5_000 },
      { name: "ramp-1", rate: 50, seconds: 60, events: 20, users: 5_000 },
      { name: "ramp-2", rate: 100, seconds: 60, events: 20, users: 5_000 },
      { name: "ramp-3", rate: 200, seconds: 60, events: 20, users: 5_000 },
      { name: "new-people", rate: 50, seconds: 60, events: 10, users: 30_000, changing: true },
      { name: "one-person", rate: 50, seconds: 60, events: 1, users: 1, changing: true },
    ],
    deploySeconds: 180,
  },
  scale: {
    // The last step is about a fifth of a month of events and a month of
    // profile changes.
    steps: [
      { events: 250_000, identities: 100_000 },
      { events: 1_000_000, identities: 500_000 },
      { events: 4_000_000, identities: 2_000_000 },
      { events: 12_000_000, identities: 2_000_000 },
    ],
    eventBytes: 1_500,
    perCall: 10_000,
    width: 4,
  },
}
