import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export class CheckoutStore {
  constructor(path) {
    this.path = path;
    this.entries = new Map();
  }
  async load() {
    try {
      const rows = JSON.parse(await readFile(this.path, "utf8"));
      if (!Array.isArray(rows)) throw new Error("invalid state");
      for (const row of rows)
        if (
          row &&
          typeof row.intentId === "string" &&
          typeof row.checkoutToken === "string"
        )
          this.entries.set(row.intentId, row);
    } catch (error) {
      if (error.code !== "ENOENT")
        throw new Error("Could not safely read Arc checkout recovery state.");
    }
  }
  get(id) {
    return this.entries.get(id);
  }
  list() {
    return [...this.entries.values()];
  }
  async save(entry) {
    this.entries.set(entry.intentId, entry);
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.tmp`;
    await writeFile(temp, JSON.stringify(this.list(), null, 2), {
      mode: 0o600,
    });
    await rename(temp, this.path);
  }
}
