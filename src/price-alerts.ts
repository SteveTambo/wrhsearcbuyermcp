import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import notifier from "node-notifier";

export interface PriceTrendPoint {
  date: string;
  averagePrice: number;
}

export interface PriceTrendArea {
  id: number;
  slug: string;
  name: string;
  points: PriceTrendPoint[];
}

export interface PriceTrendResponse {
  generatedAt: string;
  currency: "USDC";
  areas: PriceTrendArea[];
}

export interface RecurringPriceAlert {
  id: string;
  areaName: string;
  thresholdPercent: number;
  localTime: string;
  timeZone: string;
  createdAt: string;
  lastAttemptAt?: string;
  lastEvaluatedDay?: string;
  lastRunLocalDate?: string;
}

export interface PriceAlertInput {
  areaName: string;
  thresholdPercent: number;
  localTime: string;
  timeZone: string;
}

export interface PriceAlertTools {
  getAnalytics(days: number, areaName?: string): Promise<PriceTrendResponse>;
  create(input: PriceAlertInput): Promise<RecurringPriceAlert>;
  list(): RecurringPriceAlert[];
  cancel(id: string): Promise<void>;
}

interface PriceAlertMonitorOptions {
  filePath: string;
  getTrends: (days: number) => Promise<PriceTrendResponse>;
  notify?: (title: string, message: string) => Promise<void>;
  onError?: (error: unknown, alert: RecurringPriceAlert) => void;
  onSchedulerError?: (error: unknown) => void;
  now?: () => Date;
}

const RETRY_DELAY_MS = 15 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 1000;

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function validTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function validAlert(value: unknown): value is RecurringPriceAlert {
  if (!value || typeof value !== "object") return false;
  const alert = value as Partial<RecurringPriceAlert>;
  return (
    typeof alert.id === "string" &&
    alert.id.length > 0 &&
    typeof alert.areaName === "string" &&
    alert.areaName.length > 0 &&
    typeof alert.thresholdPercent === "number" &&
    Number.isFinite(alert.thresholdPercent) &&
    alert.thresholdPercent > 0 &&
    alert.thresholdPercent <= 100 &&
    typeof alert.localTime === "string" &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(alert.localTime) &&
    typeof alert.timeZone === "string" &&
    validTimeZone(alert.timeZone) &&
    typeof alert.createdAt === "string"
  );
}

function localDateTime(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: string) =>
    parts.find((value) => value.type === type)?.value ?? "";
  return {
    date: `${part("year")}-${part("month")}-${part("day")}`,
    time: `${part("hour")}:${part("minute")}`,
  };
}

function consecutiveDays(previous: string, current: string): boolean {
  const previousDate = new Date(`${previous}T00:00:00.000Z`);
  const currentDate = new Date(`${current}T00:00:00.000Z`);
  return (
    Number.isFinite(previousDate.getTime()) &&
    currentDate.getTime() - previousDate.getTime() === 24 * 60 * 60 * 1000
  );
}

function desktopNotification(title: string, message: string): Promise<void> {
  return new Promise((resolve, reject) => {
    notifier.notify(
      { title, message, sound: false, wait: false },
      (error) => (error ? reject(error) : resolve()),
    );
  });
}

export class PriceAlertMonitor {
  private readonly filePath: string;
  private readonly getTrends: PriceAlertMonitorOptions["getTrends"];
  private readonly notify: NonNullable<PriceAlertMonitorOptions["notify"]>;
  private readonly onError: NonNullable<PriceAlertMonitorOptions["onError"]>;
  private readonly onSchedulerError: NonNullable<
    PriceAlertMonitorOptions["onSchedulerError"]
  >;
  private readonly now: () => Date;
  private alerts = new Map<string, RecurringPriceAlert>();
  private writeQueue: Promise<void> = Promise.resolve();
  private runPromise: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor({
    filePath,
    getTrends,
    notify = desktopNotification,
    onError = (error) => console.error("WRHSE price alert check failed.", error),
    onSchedulerError = (error) =>
      console.error("WRHSE price alert scheduler failed.", error),
    now = () => new Date(),
  }: PriceAlertMonitorOptions) {
    this.filePath = filePath;
    this.getTrends = getTrends;
    this.notify = notify;
    this.onError = onError;
    this.onSchedulerError = onSchedulerError;
    this.now = now;
  }

  async load(): Promise<void> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filePath, "utf8"));
      if (!Array.isArray(parsed) || !parsed.every(validAlert))
        throw new Error("Invalid price-alert state.");
      this.alerts = new Map(parsed.map((alert) => [alert.id, alert]));
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return;
      throw new Error("Could not safely read local WRHSE price-alert state.");
    }
  }

  list(): RecurringPriceAlert[] {
    return [...this.alerts.values()].map((alert) => structuredClone(alert));
  }

  async create(input: PriceAlertInput): Promise<RecurringPriceAlert> {
    const areaName = input.areaName.trim();
    if (!areaName || areaName.length > 100)
      throw new Error("areaName must contain 1–100 characters.");
    if (
      !Number.isFinite(input.thresholdPercent) ||
      input.thresholdPercent <= 0 ||
      input.thresholdPercent > 100
    )
      throw new Error("thresholdPercent must be greater than 0 and at most 100.");
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.localTime))
      throw new Error("localTime must use 24-hour HH:mm format.");
    if (!validTimeZone(input.timeZone))
      throw new Error("timeZone must be a valid IANA timezone.");

    const alert: RecurringPriceAlert = {
      id: randomUUID(),
      areaName,
      thresholdPercent: input.thresholdPercent,
      localTime: input.localTime,
      timeZone: input.timeZone,
      createdAt: this.now().toISOString(),
    };
    await this.update((alerts) => alerts.set(alert.id, alert));
    return structuredClone(alert);
  }

  async cancel(id: string): Promise<void> {
    if (!this.alerts.has(id)) throw new Error("Price alert not found.");
    await this.update((alerts) => alerts.delete(id));
  }

  async getAnalytics(
    days: number,
    areaName?: string,
  ): Promise<PriceTrendResponse> {
    if (![7, 30, 90, 365].includes(days))
      throw new Error("days must be 7, 30, 90, or 365.");
    const response = await this.getTrends(days);
    if (
      !response ||
      response.currency !== "USDC" ||
      !Array.isArray(response.areas)
    )
      throw new Error("WRHSE returned an invalid price analytics response.");
    if (!areaName) return response;
    const normalized = areaName.trim().toLocaleLowerCase();
    const areas = response.areas.filter(
      (area) => area.name.toLocaleLowerCase() === normalized,
    );
    if (areas.length !== 1)
      throw new Error(`WRHSE area "${areaName}" was not found uniquely.`);
    return { ...response, areas };
  }

  start(): void {
    if (this.timer) return;
    const check = () => {
      void this.runDueChecks().catch(this.onSchedulerError);
    };
    check();
    this.timer = setInterval(() => {
      check();
    }, CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runDueChecks(): Promise<void> {
    if (this.runPromise) return this.runPromise;
    this.runPromise = this.checkDueAlerts().finally(() => {
      this.runPromise = null;
    });
    return this.runPromise;
  }

  private async checkDueAlerts(): Promise<void> {
    for (const alert of this.list()) {
      const now = this.now();
      const local = localDateTime(now, alert.timeZone);
      if (local.time < alert.localTime || alert.lastRunLocalDate === local.date)
        continue;
      const lastAttempt = Date.parse(alert.lastAttemptAt ?? "");
      if (
        Number.isFinite(lastAttempt) &&
        now.getTime() - lastAttempt < RETRY_DELAY_MS
      )
        continue;

      await this.updateAlert(alert.id, (current) => ({
        ...current,
        lastAttemptAt: now.toISOString(),
      }));

      try {
        const response = await this.getTrends(7);
        const area = response.areas?.find(
          (entry) =>
            entry.name.toLocaleLowerCase() ===
            alert.areaName.toLocaleLowerCase(),
        );
        if (!area) throw new Error(`WRHSE area "${alert.areaName}" was not found.`);
        const todayUtc = now.toISOString().slice(0, 10);
        const points = area.points
          .filter(
            (point) =>
              /^\d{4}-\d{2}-\d{2}$/.test(point.date) &&
              point.date <= todayUtc &&
              Number.isFinite(point.averagePrice) &&
              point.averagePrice >= 0,
          )
          .sort((left, right) => left.date.localeCompare(right.date));
        if (points.length < 2) continue;

        const previous = points[points.length - 2];
        const latest = points[points.length - 1];
        if (!consecutiveDays(previous.date, latest.date)) continue;
        if (alert.lastEvaluatedDay === latest.date) {
          await this.updateAlert(alert.id, (current) => ({
            ...current,
            lastRunLocalDate: local.date,
          }));
          continue;
        }

        const dropPercent =
          previous.averagePrice > 0
            ? ((previous.averagePrice - latest.averagePrice) /
                previous.averagePrice) *
              100
            : 0;
        if (dropPercent >= alert.thresholdPercent) {
          await this.notify(
            "WRHSE price alert",
            `${area.name}: average price fell ${dropPercent.toFixed(1)}% from ${previous.averagePrice.toFixed(2)} USDC on ${previous.date} to ${latest.averagePrice.toFixed(2)} USDC on ${latest.date}. No checkout was prepared.`,
          );
        }
        await this.updateAlert(alert.id, (current) => ({
          ...current,
          lastEvaluatedDay: latest.date,
          lastRunLocalDate: local.date,
        }));
      } catch (error) {
        this.onError(error, alert);
      }
    }
  }

  private async updateAlert(
    id: string,
    update: (alert: RecurringPriceAlert) => RecurringPriceAlert,
  ): Promise<void> {
    await this.update((alerts) => {
      const current = alerts.get(id);
      if (current) alerts.set(id, update(current));
    });
  }

  private async update(
    change: (alerts: Map<string, RecurringPriceAlert>) => unknown,
  ): Promise<void> {
    const operation = this.writeQueue.then(async () => {
      const next = new Map(this.alerts);
      change(next);
      const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
        await writeFile(
          tempPath,
          JSON.stringify([...next.values()], null, 2),
          { encoding: "utf8", mode: 0o600, flag: "wx" },
        );
        await rename(tempPath, this.filePath);
        this.alerts = next;
      } catch (error) {
        try {
          await unlink(tempPath);
        } catch (cleanupError) {
          if (!hasErrorCode(cleanupError, "ENOENT")) {
            throw new Error(
              "Could not safely persist or clean up local price-alert state.",
            );
          }
        }
        throw new Error("Could not safely persist local price-alert state.", {
          cause: error,
        });
      }
    });
    this.writeQueue = operation.catch(() => {});
    await operation;
  }
}
