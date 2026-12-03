import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PriceAlertMonitor } from "../src/price-alerts.js";

test("notifies once for a threshold drop and persists the evaluated day", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "wrhse-price-alert-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const notifications: string[] = [];
  const monitor = new PriceAlertMonitor({
    filePath: join(directory, "alerts.json"),
    getTrends: async () => ({
      generatedAt: "2026-12-03T08:00:00.000Z",
      currency: "USDC",
      areas: [
        {
          id: 1,
          slug: "fashion",
          name: "Fashion",
          points: [
            { date: "2026-12-02", averagePrice: 100 },
            { date: "2026-12-03", averagePrice: 94 },
          ],
        },
      ],
    }),
    notify: async (_title, message) => {
      notifications.push(message);
    },
    now: () => new Date("2026-12-03T08:00:00.000Z"),
  });
  await monitor.load();
  await monitor.create({
    areaName: "Fashion",
    thresholdPercent: 5,
    localTime: "09:00",
    timeZone: "Africa/Nairobi",
  });

  await monitor.runDueChecks();
  await monitor.runDueChecks();

  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /fell 6\.0%/);
  assert.match(notifications[0], /No checkout was prepared/);
  const saved = JSON.parse(await readFile(join(directory, "alerts.json"), "utf8"));
  assert.equal(saved[0].lastEvaluatedDay, "2026-12-03");
});

test("does not compare non-consecutive or fabricated daily samples", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "wrhse-price-alert-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const notifications: string[] = [];
  const monitor = new PriceAlertMonitor({
    filePath: join(directory, "alerts.json"),
    getTrends: async () => ({
      generatedAt: "2026-12-03T08:00:00.000Z",
      currency: "USDC",
      areas: [
        {
          id: 1,
          slug: "fashion",
          name: "Fashion",
          points: [
            { date: "2026-12-01", averagePrice: 100 },
            { date: "2026-12-03", averagePrice: 90 },
          ],
        },
      ],
    }),
    notify: async (_title, message) => {
      notifications.push(message);
    },
    now: () => new Date("2026-12-03T08:00:00.000Z"),
  });
  await monitor.load();
  await monitor.create({
    areaName: "Fashion",
    thresholdPercent: 5,
    localTime: "09:00",
    timeZone: "Africa/Nairobi",
  });

  await monitor.runDueChecks();

  assert.equal(notifications.length, 0);
});
