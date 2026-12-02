import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { trimSqlQuery } from "./support/wrangler-trim.ts";

const wranglerSource = readFileSync(
  join(import.meta.dirname, "..", "node_modules", "wrangler", "wrangler-dist", "cli.js"),
  "utf8",
);

describe("tests/support/wrangler-trim.ts", () => {
  it("is still what the installed wrangler runs on a statement", () => {
    expect(wranglerSource).toContain(
      'const trimmedSql = sql.replace("BEGIN TRANSACTION;", "").replace("COMMIT;", "");',
    );
    expect(wranglerSource).toContain('return sql.includes("BEGIN TRANSACTION");');
    expect(wranglerSource).toContain("if (!mayContainTransaction(sql)) return sql;");
    expect(wranglerSource).toContain("if (mayContainTransaction(trimmedSql)) throw new UserError");
  });

  it("removes the first BEGIN TRANSACTION; and the first COMMIT; and nothing else", () => {
    expect(trimSqlQuery("a BEGIN TRANSACTION; b COMMIT; c")).toBe("a  b  c");
    expect(trimSqlQuery("COMMIT; COMMIT;")).toBe("COMMIT; COMMIT;");
    expect(trimSqlQuery("BEGIN TRANSACTION; COMMIT; COMMIT;")).toBe("  COMMIT;");
    expect(trimSqlQuery("plain")).toBe("plain");
  });

  it("refuses a statement with a second BEGIN TRANSACTION, as wrangler does", () => {
    expect(() => trimSqlQuery("BEGIN TRANSACTION; BEGIN TRANSACTION;")).toThrow(/several/u);
  });
});
