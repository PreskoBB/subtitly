import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** What was spent through Subtitly this calendar month (USD, as OpenRouter reports it). Feeds the monthly spending cap. */
export class SpendLedger {
  private month = "";
  private usd = 0;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly home: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private get file(): string {
    return join(this.home, "spend.json");
  }

  private monthOf(t: number): string {
    return new Date(t).toISOString().slice(0, 7);
  }

  async load(): Promise<void> {
    try {
      const j = JSON.parse(await readFile(this.file, "utf8")) as { month?: string; usd?: number };
      this.month = typeof j.month === "string" ? j.month : "";
      this.usd = typeof j.usd === "number" && j.usd >= 0 ? j.usd : 0;
    } catch {
      /* first run */
    }
  }

  /** Resolves when every write started so far has finished (tests, shutdown). */
  flush(): Promise<void> {
    return this.writing;
  }

  /** Spent so far this month. */
  monthUsd(): number {
    return this.month === this.monthOf(this.now()) ? this.usd : 0;
  }

  add(usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    const m = this.monthOf(this.now());
    if (this.month !== m) {
      this.month = m;
      this.usd = 0;
    }
    this.usd += usd;
    const snapshot = JSON.stringify({ month: this.month, usd: this.usd });
    this.writing = this.writing
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true });
        await writeFile(`${this.file}.tmp`, snapshot, "utf8");
        await rename(`${this.file}.tmp`, this.file);
      })
      .catch(() => undefined);
  }
}
