import assert from "node:assert/strict";
import { local, demo, eventually } from "../tests/local.ts";

const worker = await local([demo]);
try {
  const events = [
    {
      uuid: "first",
      event: "visit",
      distinct_id: "device-a",
      properties: { $process_person_profile: false },
    },
    {
      uuid: "login",
      event: "$identify",
      distinct_id: "member",
      properties: { $anon_distinct_id: "device-a", $set: { plan: "free" } },
    },
    {
      uuid: "second",
      event: "$identify",
      distinct_id: "member",
      properties: { $anon_distinct_id: "device-b", $set: { plan: "paid" } },
    },
    {
      uuid: "late",
      event: "listen",
      distinct_id: "device-a",
      properties: { duration: 30 },
    },
  ];
  for (const run of ["capture", "retry"]) {
    const res = await worker.send(events);
    assert.equal(res.status, 200);
    console.log(run, await res.json());
  }
  await eventually(() => worker.sink.events.length === events.length);
  for (const id of ["device-a", "device-b", "member"]) {
    const profile = await worker.admin("resolve", demo, id);
    assert.equal(profile.person_id, "member");
    console.log(id, profile);
  }
  console.log("Local pipeline records (simulated Basin)");
  console.log(
    JSON.stringify(
      { events: worker.sink.events, identities: worker.sink.identities },
      null,
      2,
    ),
  );
} finally {
  await worker.dispose();
}
