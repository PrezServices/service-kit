import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { loadKitConfig } from "../src/lib/kit-config.ts";

const folders: string[] = [];

afterAll(async () => {
  await Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true })));
});

/** A service folder whose `kit.config.ts` holds `source`, as its path. */
const folderWith = async (source: string): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), "kit-config-"));
  folders.push(folder);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "kit.config.ts"), source);
  return folder;
};

/** A service folder whose `kit.config.ts` holds `source`, as the URL of the folder. */
const serviceWith = async (source: string): Promise<URL> =>
  pathToFileURL(`${await folderWith(source)}/`);

const message = "kit.config.ts must export `kitConfig`, a KitConfig: ";

describe("loading the kit config of a service", () => {
  it("returns the `kitConfig` the fixture service exports, from the URL of its folder", async () => {
    const loaded = await loadKitConfig(new URL("./fixtures/service/", import.meta.url));
    expect(new Set(Object.keys(loaded))).toEqual(new Set(["api", "events", "smoke"]));
  });

  it("returns the same config from the path of the folder as a string", async () => {
    const root = await folderWith(
      `export const kitConfig = { api: {}, events: { title: "T" }, smoke: {} };\n`,
    );
    const loaded = await loadKitConfig(root);
    expect(loaded.events).toEqual({ title: "T" });
  });

  it("returns a config that has an api, an events and a smoke", async () => {
    const root = await serviceWith(
      "export const kitConfig = { api: {}, events: {}, smoke: {} };\n",
    );
    expect(await loadKitConfig(root)).toEqual({ api: {}, events: {}, smoke: {} });
  });

  it("reads no other part, so a `registry` left over from 0.13 is neither checked nor refused", async () => {
    const root = await serviceWith(
      'export const kitConfig = { api: {}, events: {}, smoke: {}, registry: "anything" };\n',
    );
    await expect(loadKitConfig(root)).resolves.toBeDefined();
  });

  it.each([
    ["no export called kitConfig", "export const other = { api: {}, events: {}, smoke: {} };\n"],
    ["a kitConfig that is not an object", "export const kitConfig = 1;\n"],
    ["a kitConfig that is null", "export const kitConfig = null;\n"],
    ["a kitConfig with no api", "export const kitConfig = { events: {}, smoke: {} };\n"],
    ["a kitConfig with no events", "export const kitConfig = { api: {}, smoke: {} };\n"],
    ["a kitConfig with no smoke", "export const kitConfig = { api: {}, events: {} };\n"],
    [
      "an api that is not an object",
      "export const kitConfig = { api: 1, events: {}, smoke: {} };\n",
    ],
    [
      "an events that is not an object",
      "export const kitConfig = { api: {}, events: null, smoke: {} };\n",
    ],
    [
      "a smoke that is not an object",
      'export const kitConfig = { api: {}, events: {}, smoke: "no" };\n',
    ],
  ])("refuses %s, and says what a kit.config.ts is", async (_name, source) => {
    const root = await serviceWith(source);
    await expect(loadKitConfig(root)).rejects.toThrow(message);
  });

  it("says why when the config is not an object with the three parts", async () => {
    const root = await serviceWith("export const kitConfig = {};\n");
    await expect(loadKitConfig(root)).rejects.toThrow(
      `${message}kitConfig must be an object with an \`api\`, an \`events\` and a \`smoke\`.`,
    );
  });
});

/**
 * The text of a `kit.config.ts` whose route table has an open public route, `signIn`, and an
 * internal one, `sync`, and whose `smoke.answers` is `answers`, which is source text.
 */
const withAnswers = (answers: string): string => `
const route = (internal) => ({ method: "POST", path: "/x", auth: false, internal, request: {}, responses: {}, errors: [] });
export const kitConfig = {
  api: { routes: { health: route(false), contract: route(false), signIn: route(false), sync: route(true) } },
  events: {},
  smoke: { answers: ${answers} },
};
`;

const answersMessage = "kit.config.ts must export `kitConfig` with a valid `smoke.answers`: ";
const notAStatus = (name: string, entry: string): string =>
  `smoke.answers.${name}.${entry} must be an HTTP status.`;
const notARoute = (name: string): string =>
  `smoke.answers names ${name}, which is not a route of contract/api.ts.`;

describe("the answers a kit config states for the smoke", () => {
  it("hands back the answers it was given, for a public route and an internal one", async () => {
    const root = await serviceWith(
      withAnswers("{ signIn: { public: 400 }, sync: { public: 404, internal: 401 } }"),
    );
    expect((await loadKitConfig(root)).smoke.answers).toEqual({
      signIn: { public: 400 },
      sync: { public: 404, internal: 401 },
    });
  });

  it.each([
    ["no answers", "undefined"],
    ["an empty table of answers", "{}"],
    ["a route with no entry stated", "{ signIn: {} }"],
  ])("loads a config with %s", async (_what, answers) => {
    const root = await serviceWith(withAnswers(answers));
    await expect(loadKitConfig(root)).resolves.toBeDefined();
  });

  it.each([100, 200, 400, 401, 599])("accepts the status %i", async (status) => {
    const root = await serviceWith(withAnswers(`{ signIn: { public: ${status} } }`));
    await expect(loadKitConfig(root)).resolves.toBeDefined();
  });

  it("refuses a route that contract/api.ts does not have, and names it", async () => {
    const root = await serviceWith(withAnswers("{ signOn: { public: 400 } }"));
    await expect(loadKitConfig(root)).rejects.toThrow(`${answersMessage}${notARoute("signOn")}`);
  });

  it.each(["toString", "constructor", "hasOwnProperty", "__proto__"])(
    "refuses %s, which every object has and no route is",
    async (name) => {
      const root = await serviceWith(withAnswers(`{ ["${name}"]: { public: 400 } }`));
      await expect(loadKitConfig(root)).rejects.toThrow(`${answersMessage}${notARoute(name)}`);
    },
  );

  it.each([
    ["99", "99"],
    ["0", "0"],
    ["a negative status", "-200"],
    ["600", "600"],
    ["a status with a fraction", "200.5"],
    ["not a number", "NaN"],
    ["infinity", "Infinity"],
    ["a status written as text", '"200"'],
    ["null", "null"],
    ["true", "true"],
  ])("refuses %s as the status of a public answer", async (_what, status) => {
    const root = await serviceWith(withAnswers(`{ signIn: { public: ${status} } }`));
    await expect(loadKitConfig(root)).rejects.toThrow(
      `${answersMessage}${notAStatus("signIn", "public")}`,
    );
  });

  it("names the entry that has the wrong status, for an internal route", async () => {
    const root = await serviceWith(withAnswers("{ sync: { public: 404, internal: 700 } }"));
    await expect(loadKitConfig(root)).rejects.toThrow(
      `${answersMessage}${notAStatus("sync", "internal")}`,
    );
    await expect(loadKitConfig(root)).rejects.not.toThrow(notAStatus("sync", "public"));
  });

  it("refuses an internal answer for a route that no internal caller is sent to, and names it", async () => {
    const root = await serviceWith(withAnswers("{ signIn: { internal: 401 } }"));
    await expect(loadKitConfig(root)).rejects.toThrow(
      `${answersMessage}smoke.answers.signIn.internal is stated for a route that is not internal, so the smoke never calls it as an internal caller.`,
    );
  });

  it("names every problem, joined by a space, in the order of the answers", async () => {
    const root = await serviceWith(
      withAnswers("{ signIn: { public: 99 }, nowhere: { public: 400 }, sync: { internal: 1000 } }"),
    );
    await expect(loadKitConfig(root)).rejects.toThrow(
      `${answersMessage}${notAStatus("signIn", "public")} ${notARoute("nowhere")} ${notAStatus("sync", "internal")}`,
    );
  });
});
