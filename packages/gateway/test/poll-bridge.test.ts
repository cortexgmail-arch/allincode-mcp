import { describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { MAX_QUEUED_PER_CHANNEL, OutboundPollBroker } from "../src/proxy/poll-bridge.js";
import { createTestGatewayHarness } from "./helpers/sqlite-fake.js";

describe("OutboundPollBroker & dedicated NODE_BRIDGE_TOKEN", () => {
  it("strips remote Mcp-Session-Id from forwarded headers, caps queuedByChannel depth, and handles 204/304/101 replies cleanly", async () => {
    const broker = new OutboundPollBroker();

    // 1. Strip Mcp-Session-Id and handle 204 null-body reply without throwing TypeError
    const p1 = broker.dispatch(
      "poll://local-node",
      {
        "Content-Type": "application/json",
        Accept: "application/json",
        "Mcp-Session-Id": "remote-client-session-should-not-leak",
        Authorization: "Bearer secret-should-not-leak"
      },
      '{"jsonrpc":"2.0","id":1,"method":"ping"}',
      5_000
    );

    const job = await broker.waitForNext(["local-node"], 1_000);
    expect(job).not.toBeNull();
    expect(job!.headers["Mcp-Session-Id"]).toBeUndefined();
    expect(job!.headers["Authorization"]).toBeUndefined();
    expect(job!.headers["Content-Type"]).toBe("application/json");

    expect(broker.submitReply(job!.req_id, 204, {}, "non-empty-body-ignored")).toBe(true);
    const resp = await p1;
    expect(resp.status).toBe(204);
    expect(await resp.text()).toBe("");

    // Also confirm 304 reply works cleanly
    const p304 = broker.dispatch("poll://local-node", {}, "{}", 5_000);
    const j304 = await broker.waitForNext(["local-node"], 1_000);
    expect(broker.submitReply(j304!.req_id, 304, {}, "ignored")).toBe(true);
    expect((await p304).status).toBe(304);

    // 2. Cap queuedByChannel at MAX_QUEUED_PER_CHANNEL (64)
    const pending: Array<Promise<Response>> = [];
    for (let i = 0; i < MAX_QUEUED_PER_CHANNEL; i++) {
      pending.push(broker.dispatch("poll://capped-node", {}, `{"i":${i}}`, 1_000));
    }
    await expect(
      broker.dispatch("poll://capped-node", {}, '{"overflow":true}', 1_000)
    ).rejects.toThrow(/queue full/i);

    // Drain & resolve cleanly so timers clear
    for (let i = 0; i < MAX_QUEUED_PER_CHANNEL; i++) {
      const next = await broker.waitForNext(["capped-node"], 1_000);
      expect(next).not.toBeNull();
      broker.submitReply(next!.req_id, 200, { "content-type": "application/json" }, "{}");
    }
    await Promise.all(pending);
  });

  it("authenticates /node-poll/* strictly with NODE_BRIDGE_TOKEN when configured, and falls back with deprecation warning when unset", async () => {
    // 1. Dedicated NODE_BRIDGE_TOKEN rejects MCP_CLIENT_TOKEN
    const strictHarness = createTestGatewayHarness({
      NODE_BRIDGE_TOKEN: "bridge-only-secret-token-xyz"
    });
    try {
      const denied = await worker.fetch(
        new Request("https://gw.example.test/node-poll/next", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${strictHarness.env.MCP_CLIENT_TOKEN}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ channels: ["local-node"], wait_ms: 1000 })
        }),
        strictHarness.env
      );
      expect(denied.status).toBe(401);

      const allowed = await worker.fetch(
        new Request("https://gw.example.test/node-poll/next", {
          method: "POST",
          headers: {
            Authorization: "Bearer bridge-only-secret-token-xyz",
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ channels: ["local-node"], wait_ms: 1000 })
        }),
        strictHarness.env
      );
      expect(allowed.status).toBe(204);
    } finally {
      strictHarness.close();
    }

    // 2. Unset NODE_BRIDGE_TOKEN falls back to MCP_CLIENT_TOKEN with deprecation warning
    const legacyHarness = createTestGatewayHarness();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fallbackResp = await worker.fetch(
        new Request("https://gw.example.test/node-poll/next", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${legacyHarness.env.MCP_CLIENT_TOKEN}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ channels: ["local-node"], wait_ms: 1000 })
        }),
        legacyHarness.env
      );
      expect(fallbackResp.status).toBe(204);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("DEPRECATION"));
    } finally {
      warnSpy.mockRestore();
      legacyHarness.close();
    }
  });

  it("auto-seeds all 3 default poll connectors (local-node, local-cbm, local-serena) without UNIQUE(prefix) collision", async () => {
    const harness = createTestGatewayHarness({
      NODE_BRIDGE_TOKEN: "bridge-autoseed-token"
    });
    try {
      const resp = await worker.fetch(
        new Request("https://gw.example.test/node-poll/next", {
          method: "POST",
          headers: {
            Authorization: "Bearer bridge-autoseed-token",
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            channels: ["local-node", "local-cbm", "local-serena"],
            wait_ms: 500
          })
        }),
        harness.env
      );
      expect(resp.status).toBe(204);
      const connectors = harness.doInstance.getStore().listConnectors();
      const ids = connectors.map((c) => c.id).sort();
      expect(ids).toEqual(["local-cbm", "local-node", "local-serena"]);
      expect(connectors.every((c) => c.enabled && !c.read_only)).toBe(true);
    } finally {
      harness.close();
    }
  });

  it("drains queued channels in fair round-robin order so a burst on local-node never starves local-cbm or local-serena", async () => {
    const broker = new OutboundPollBroker();
    const pending: Array<Promise<Response>> = [];
    // Queue 5 bursts on local-node, plus 1 on local-cbm and 1 on local-serena
    for (let i = 0; i < 5; i++) {
      pending.push(broker.dispatch("poll://local-node", {}, `{"i":${i}}`, 5_000));
    }
    pending.push(broker.dispatch("poll://local-cbm", {}, '{"tool":"list_projects"}', 5_000));
    pending.push(broker.dispatch("poll://local-serena", {}, '{"tool":"search_for_pattern"}', 5_000));

    const channels = ["local-node", "local-cbm", "local-serena"];
    const firstThree: string[] = [];
    for (let i = 0; i < 7; i++) {
      const next = await broker.waitForNext(channels, 1_000);
      expect(next).not.toBeNull();
      if (i < 3) firstThree.push(next!.channel);
      broker.submitReply(next!.req_id, 200, { "content-type": "application/json" }, "{}");
    }
    // All 3 channels must be served within the first 3 polls (no starvation)
    expect(firstThree).toEqual(["local-node", "local-cbm", "local-serena"]);
    await Promise.all(pending);
  });

  it("evicts aborted pollers immediately and prefers the freshest waiter (LIFO)", async () => {
    const broker = new OutboundPollBroker();
    const abortedCtrl = new AbortController();
    const oldWaiter = broker.waitForNext(["local-serena"], 5_000);
    const deadWaiter = broker.waitForNext(["local-serena"], 5_000, abortedCtrl.signal);
    const freshWaiter = broker.waitForNext(["local-serena"], 5_000);

    abortedCtrl.abort();
    expect(await deadWaiter).toBeNull();

    const dispatchPromise = broker.dispatch(
      "poll://local-serena",
      { "content-type": "application/json" },
      '{"method":"tools/list"}',
      5_000
    );

    const got = await freshWaiter;
    expect(got).not.toBeNull();
    expect(got!.channel).toBe("local-serena");
    broker.submitReply(got!.req_id, 200, { "content-type": "application/json" }, '{"ok":true}');
    const res = await dispatchPromise;
    expect(res.status).toBe(200);

    // Dispatch a second request to wake oldWaiter cleanly so no timers dangle
    const p2 = broker.dispatch("poll://local-serena", {}, '{"method":"ping"}', 5_000);
    const gotOld = await oldWaiter;
    expect(gotOld).not.toBeNull();
    broker.submitReply(gotOld!.req_id, 200, { "content-type": "application/json" }, "{}");
    await p2;
  });
});
