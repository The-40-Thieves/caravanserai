// The limits a board object adds to a policy that has none.

import { describe, expect, test } from "bun:test";
import { Admission, type AdmitRequest } from "@caravanserai/core/admission";
import type { Policy } from "@caravanserai/core/board";
import { standalonePolicy } from "../../standalone/src";
import { limited } from "../src/limits";

const request = (over: Partial<AdmitRequest> = {}): AdmitRequest => ({
  board: "B",
  sender: "alice",
  kind: "message",
  recipient: "bob",
  card: null,
  bytes: 10,
  lease_ms: null,
  waiting: 0,
  stored_bytes: 0,
  sender_stored_bytes: 0,
  renewed_at: null,
  held_lease_ms: null,
  finishing: false,
  ...over,
});

const bare = (admit: Policy["admit"] = () => undefined): Policy => ({
  now: () => 1_000,
  edge: () => true,
  admit,
  approve: () => ({ approval: "allow" }),
});

describe("limited", () => {
  test("a policy without admission gets the hosted defaults: writes, leases, reads and wake streams", () => {
    const p = limited(bare());
    expect(p.admit(request({ lease_ms: 1_800_001 }))).toMatchObject({ limit: "lease_ms" });
    let admitted = 0;
    while (p.admit(request()) === undefined) admitted++;
    expect(admitted).toBe(100);
    expect(p.admit(request())).toMatchObject({ limit: "writes_per_sender" });
    for (let i = 0; i < 50; i++) expect(p.admission!.read("B", "bob")).toBeUndefined();
    expect(p.admission!.read("B", "bob")).toMatchObject({ limit: "reads_per_agent" });
    expect(p.admission!.wake(4)).toMatchObject({ limit: "wake_connections" });
  });

  test("the policy's own admit still decides", () => {
    const p = limited(bare((r) => (r.sender === "mallory" ? 5_000 : undefined)));
    expect(p.admit(request({ sender: "mallory" }))).toBe(5_000);
    expect(p.admit(request())).toBeUndefined();
  });

  test("a policy with admission is used as it is, so nothing is counted twice", () => {
    const own = { ...bare(), admission: new Admission({ readsPerAgent: null }) };
    expect(limited(own)).toBe(own);
    const standalone = standalonePolicy({ edges: [] }, { hosted: true });
    expect(limited(standalone)).toBe(standalone);
    let admitted = 0;
    while (standalone.admit(request()) === undefined) admitted++;
    expect(admitted).toBeGreaterThanOrEqual(100);
  });

  test("the deployment can turn them off", () => {
    const p = bare();
    expect(limited(p, false)).toBe(p);
  });
});
