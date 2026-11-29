import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface ArcCheckoutEntry {
  intentId: string;
  checkoutToken: string;
  [key: string]: any;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

export class CheckoutStore {
  private path: string;
  private entries = new Map<string, ArcCheckoutEntry>();

  constructor(path: string) {
    this.path = path;
    this.entries = new Map();
  }
  async load() {
    try {
      const rows: unknown = JSON.parse(await readFile(this.path, "utf8"));
      if (!Array.isArray(rows)) throw new Error("invalid state");
      for (const row of rows as ArcCheckoutEntry[])
        if (
          row &&
          typeof row.intentId === "string" &&
          typeof row.checkoutToken === "string"
        )
          this.entries.set(row.intentId, row);
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT"))
        throw new Error("Could not safely read Arc checkout recovery state.");
    }
  }
  get(id: string): ArcCheckoutEntry | undefined {
    return this.entries.get(id);
  }
  list(): ArcCheckoutEntry[] {
    return [...this.entries.values()];
  }
  async save(entry: ArcCheckoutEntry): Promise<void> {
    this.entries.set(entry.intentId, entry);
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.tmp`;
    await writeFile(temp, JSON.stringify(this.list(), null, 2), {
      mode: 0o600,
    });
    await rename(temp, this.path);
  }
}
