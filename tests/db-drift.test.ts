import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { serviceKit, writeStubConfig } from "./support/cli.ts";

const project = join(import.meta.dirname, "..");
const fixtureService = join(import.meta.dirname, "fixtures", "service");

/**
 * Where the kit's tables sit in a service made from the template: under `node_modules`, in the
 * installed package. The fixture stands in with copies of the kit's own schema files under `src/`,
 * which the gate copies into its own temp folder, and the drizzle configs name them there.
 */
const kitFolder = join("src", "kit-tables");
const kitSchema = join(kitFolder, "schema.ts");
const kitMirror = join(kitFolder, "schema.pg.ts");

/** The fixture service's own table and its Postgres mirror, which sit beside the kit's. */
const itemsSchema = join("src", "adapters", "d1", "schema.ts");
const itemsMirror = join("src", "adapters", "d1", "schema.pg.ts");

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

const named = (text: string, from: string, to: string): string => {
  expect(text, `the fixture config does not name ${from}`).toContain(from);
  return text.replace(from, to);
};

/**
 * A service folder holding the fixture's drizzle configs and migrations and copies of the kit's
 * schemas, with `edits` made to the schema files. Its `node_modules` is the project's, where
 * drizzle-kit and drizzle-orm are installed.
 */
const fixture = (edits: Record<string, (text: string) => string>): string => {
  const root = mkdtempSync(join(tmpdir(), "db-drift-test-"));
  roots.push(root);
  writeStubConfig(root);
  symlinkSync(join(project, "node_modules"), join(root, "node_modules"));
  for (const name of ["drizzle.config.ts", "drizzle.pg.config.ts", "migrations", "src/adapters"]) {
    cpSync(join(fixtureService, name), join(root, name), { recursive: true });
  }
  mkdirSync(join(root, kitFolder), { recursive: true });
  for (const name of ["schema.ts", "schema.pg.ts"]) {
    cpSync(join(project, "src", "core", "adapters", "d1", name), join(root, kitFolder, name));
  }
  for (const [config, schema] of [
    ["drizzle.config.ts", "schema.ts"],
    ["drizzle.pg.config.ts", "schema.pg.ts"],
  ] as const) {
    const text = readFileSync(join(root, config), "utf8");
    writeFileSync(
      join(root, config),
      named(text, `../../../src/core/adapters/d1/${schema}`, `./${join(kitFolder, schema)}`),
    );
  }
  for (const [file, edit] of Object.entries(edits)) {
    const before = readFileSync(join(root, file), "utf8");
    const after = edit(before);
    expect(after, `the edit to ${file} changed nothing`).not.toBe(before);
    writeFileSync(join(root, file), after);
  }
  return root;
};

const gate = (root: string): { readonly status: number | null; readonly output: string } => {
  const run = serviceKit("db-drift", [], { cwd: root });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
};

const migrationFiles = (root: string, folder = "d1"): string[] =>
  readdirSync(join(root, "migrations", folder)).toSorted((left, right) =>
    left.localeCompare(right, "en"),
  );

const shipped = ["0000_fixture.sql", "0001_effects.sql", "0002_read_versions.sql", "meta"];

/** The number drizzle-kit gives the next migration: one after the last file of `shipped`. */
const nextNumber = String(shipped.length - 1).padStart(4, "0");

const addNote = (text: string): string =>
  text.replace(
    'name: text("name").notNull(),',
    'name: text("name").notNull(),\n  note: text("note"),',
  );

const addTag = (text: string): string =>
  text.replace(
    'state: text("state").notNull(),',
    'state: text("state").notNull(),\n  tag: text("tag"),',
  );

describe("the schema drift gate", () => {
  it("passes when migrations/d1/ and migrations/pg/ hold what the schemas say", () => {
    const run = gate(fixture({}));
    expect(run.output).toContain("migrations/d1/ matches the schemas");
    expect(run.output).toContain("migrations/pg/ matches the Postgres mirrors");
    expect(run.status).toBe(0);
  });

  it("passes with the folder it was started in below the service's root, and the root it is given", () => {
    const root = fixture({});
    const below = join(root, "src");
    const run = serviceKit("db-drift", ["--root", root], { cwd: below });
    expect(`${run.stdout}${run.stderr}`).toContain("migrations/d1/ matches the schemas");
    expect(run.status).toBe(0);
  });

  it("refuses a column added to a schema with no migration, and says what it would write", () => {
    const root = fixture({ [kitSchema]: addNote });
    const run = gate(root);
    expect(run.status).toBe(1);
    expect(run.output).toContain("has no migration for it");
    expect(run.output).toContain(`${nextNumber}_drift_check.sql`);
    expect(run.output).toContain("ALTER TABLE `api_keys` ADD `note` text;");
    expect(migrationFiles(root)).toEqual(shipped);
  });

  it("refuses a column added to the service's own schema with no migration, and says what it would write", () => {
    const root = fixture({ [itemsSchema]: addTag });
    const run = gate(root);
    expect(run.status).toBe(1);
    expect(run.output).toContain("has no migration for it");
    expect(run.output).toContain(`${nextNumber}_drift_check.sql`);
    expect(run.output).toContain("ALTER TABLE `items` ADD `tag` text;");
    expect(migrationFiles(root)).toEqual(shipped);
  });

  it("refuses a column rename in the service's own schema, which drizzle-kit would ask about", () => {
    const run = gate(
      fixture({
        [itemsSchema]: (text) => text.replace('state: text("state")', 'status: text("status")'),
      }),
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain("has to ask a question");
    expect(run.output).toContain("renamed");
  });

  it("refuses a rename of the service's own table", () => {
    const run = gate(
      fixture({
        [itemsSchema]: (text) => text.replace('sqliteTable("items"', 'sqliteTable("things"'),
      }),
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain("has to ask a question");
  });

  it("refuses a table added to the kit's schema with no migration", () => {
    const run = gate(
      fixture({
        [kitSchema]: (text) =>
          `${text}\nexport const sessions = sqliteTable("sessions", { id: text("id").primaryKey() });\n`,
      }),
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain("CREATE TABLE `sessions`");
  });

  it("refuses a column rename, which drizzle-kit would ask about, rather than let it through", () => {
    const run = gate(
      fixture({
        [kitSchema]: (text) => text.replace('name: text("name")', 'label: text("label")'),
      }),
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain("has to ask a question");
    expect(run.output).toContain("renamed");
  });

  it("refuses a table rename for the same reason", () => {
    const run = gate(
      fixture({
        [kitSchema]: (text) => text.replace('sqliteTable("api_keys"', 'sqliteTable("keys"'),
      }),
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain("has to ask a question");
  });

  it("leaves nothing behind in the folder it checks", () => {
    const root = fixture({
      [kitSchema]: (text) => text.replace('name: text("name")', 'label: text("label")'),
    });
    const before = readFileSync(join(root, "migrations", "d1", "meta", "_journal.json"), "utf8");
    gate(root);
    expect(readFileSync(join(root, "migrations", "d1", "meta", "_journal.json"), "utf8")).toBe(
      before,
    );
    expect(migrationFiles(root)).toEqual(shipped);
  });

  it("refuses a column added to a Postgres mirror with no migration in migrations/pg/, and says what it would write", () => {
    const root = fixture({ [kitMirror]: addNote });
    const run = gate(root);
    expect(run.status).toBe(1);
    expect(run.output).toContain("migrations/pg/");
    expect(run.output).toContain("has no migration for it");
    expect(run.output).toContain("pnpm run db:generate:pg");
    expect(run.output).toContain('ALTER TABLE "api_keys" ADD COLUMN "note" text;');
    expect(migrationFiles(root, "pg")).toEqual(shipped);
  });

  it("refuses a column added to the mirror of the service's own table, and says what it would write", () => {
    const root = fixture({ [itemsMirror]: addTag });
    const run = gate(root);
    expect(run.status).toBe(1);
    expect(run.output).toContain("migrations/pg/");
    expect(run.output).toContain('ALTER TABLE "items" ADD COLUMN "tag" text;');
    expect(migrationFiles(root, "pg")).toEqual(shipped);
  });

  it("refuses a partial index of the mirror that lost its where, which only the SQL of migrations/pg/ shows", () => {
    const run = gate(
      fixture({
        [kitMirror]: (text) => text.replace(/\s+\.where\(sql`[^`]*`\)/u, ""),
      }),
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain("migrations/pg/");
    expect(run.output).toContain('DROP INDEX "deliveries_pending"');
  });

  it("says of migrations/d1/ that it matches when only migrations/pg/ drifted, and asks about a rename in the mirror", () => {
    const run = gate(
      fixture({
        [kitMirror]: (text) => text.replace('name: text("name")', 'label: text("label")'),
      }),
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain("db-drift: migrations/d1/ matches the schemas");
    expect(run.output).toContain("has to ask a question");
  });

  it("refuses a project that has no Postgres config, so nothing is compared silently", () => {
    const root = fixture({});
    rmSync(join(root, "drizzle.pg.config.ts"));
    const run = gate(root);
    expect(run.status).toBe(1);
    expect(run.output).toContain("drizzle.pg.config.ts is missing");
  });

  it("refuses a project that has no migrations/pg/ for the same reason", () => {
    const root = fixture({});
    rmSync(join(root, "migrations", "pg"), { recursive: true });
    const run = gate(root);
    expect(run.status).toBe(1);
    expect(run.output).toContain("migrations/pg is missing");
  });

  it("says drizzle-kit is missing, and exits 1, when no node_modules at or above the service has it", () => {
    const root = fixture({});
    rmSync(join(root, "node_modules"));
    const run = gate(root);
    expect(run.status).toBe(1);
    expect(run.output).toContain("drizzle-kit is not installed at or above the service");
    expect(run.output).toContain("@prez.services/service-kit");
  });
});
