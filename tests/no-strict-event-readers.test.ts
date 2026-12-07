import { describe, expect, it } from "vitest";
import { lintInCopy as lint } from "./support/lint-in-copy.ts";

const strictObject =
  'import { z } from "zod";\n\nexport const Reader = z.strictObject({ id: z.string() });\n';
const strictMethod =
  'import { z } from "zod";\n\nexport const Reader = z.object({ id: z.string() }).strict();\n';
const lenient =
  'import { z } from "zod";\n\nexport const Reader = z.object({ id: z.string() });\nexport const Loose = z.looseObject({ id: z.string() });\n';

describe("no-strict-event-readers (requirement 11)", () => {
  it.each(["tests/fixtures/subscriber/projections.ts", "tests/fixtures/subscriber/compose.ts"])(
    "refuses z.strictObject( in %s, and names the rule",
    (path) => {
      const result = lint(path, strictObject);
      expect(result.refused).toBe(true);
      expect(result.output).toContain("no-strict-event-readers");
    },
  );

  it.each(["tests/fixtures/subscriber/projections.ts", "tests/fixtures/subscriber/compose.ts"])(
    "refuses .strict() in %s, and names the rule",
    (path) => {
      const result = lint(path, strictMethod);
      expect(result.refused).toBe(true);
      expect(result.output).toContain("no-strict-event-readers");
    },
  );

  it.each([
    "src/adapters/rest/create-item/schema.ts",
    "src/domain/item.ts",
    "src/core/schemas/subscriptions.ts",
    "contract/item.ts",
    "tests/shared/x.test.ts",
    "tests/fixtures/producer.ts",
  ])("leaves %s alone, where a strict schema is a choice of its own", (path) => {
    const result = lint(path, strictObject);
    expect(result.output).not.toContain("no-strict-event-readers");
  });

  it.each(["tests/fixtures/subscriber/projections.ts", "tests/fixtures/subscriber/compose.ts"])(
    "lets z.object( and z.looseObject( through in %s",
    (path) => {
      const result = lint(path, lenient);
      expect(result.output).not.toContain("no-strict-event-readers");
      expect(result.refused).toBe(false);
    },
  );
});
