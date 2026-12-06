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

/** The text of a `kit.config.ts` whose `registry` is `registry`, which is source text. */
const withRegistry = (registry: string): string =>
  `export const kitConfig = { api: {}, events: {}, smoke: {}, registry: ${registry} };\n`;

const message = "kit.config.ts must export `kitConfig`, a KitConfig: ";
const registryMessage = "kit.config.ts must export `kitConfig` with a valid `registry`: ";
const repositoryProblem = "registry.repository must be `owner/name`";
const ownerProblem = "registry.owner must be a GitHub user or organisation name";

describe("loading the kit config of a service", () => {
  it("returns the `kitConfig` the fixture service exports, from the URL of its folder", async () => {
    const loaded = await loadKitConfig(new URL("./fixtures/service/", import.meta.url));
    expect(new Set(Object.keys(loaded))).toEqual(new Set(["api", "events", "smoke", "registry"]));
    expect(loaded.registry).toEqual({ repository: "acme/registry", owner: "acme" });
  });

  it("returns the same config from the path of the folder as a string", async () => {
    const root = await folderWith(
      `export const kitConfig = { api: {}, events: { title: "T" }, smoke: {}, registry: { repository: "acme/registry", owner: "acme" } };\n`,
    );
    const loaded = await loadKitConfig(root);
    expect(loaded.events).toEqual({ title: "T" });
    expect(loaded.registry).toEqual({ repository: "acme/registry", owner: "acme" });
  });

  it("returns a config that has an api, an events, a smoke and a registry", async () => {
    const root = await serviceWith(withRegistry('{ repository: "acme/registry", owner: "acme" }'));
    expect(await loadKitConfig(root)).toEqual({
      api: {},
      events: {},
      smoke: {},
      registry: { repository: "acme/registry", owner: "acme" },
    });
  });

  it.each([
    [
      "no export called kitConfig",
      "export const other = { api: {}, events: {}, smoke: {}, registry: {} };\n",
    ],
    ["a kitConfig that is not an object", "export const kitConfig = 1;\n"],
    ["a kitConfig that is null", "export const kitConfig = null;\n"],
    [
      "a kitConfig with no api",
      "export const kitConfig = { events: {}, smoke: {}, registry: {} };\n",
    ],
    [
      "a kitConfig with no events",
      "export const kitConfig = { api: {}, smoke: {}, registry: {} };\n",
    ],
    [
      "a kitConfig with no smoke",
      "export const kitConfig = { api: {}, events: {}, registry: {} };\n",
    ],
    [
      "a kitConfig with no registry",
      "export const kitConfig = { api: {}, events: {}, smoke: {} };\n",
    ],
    [
      "an api that is not an object",
      "export const kitConfig = { api: 1, events: {}, smoke: {}, registry: {} };\n",
    ],
    [
      "an events that is not an object",
      "export const kitConfig = { api: {}, events: null, smoke: {}, registry: {} };\n",
    ],
    [
      "a smoke that is not an object",
      'export const kitConfig = { api: {}, events: {}, smoke: "no", registry: {} };\n',
    ],
    [
      "a registry that is not an object",
      'export const kitConfig = { api: {}, events: {}, smoke: {}, registry: "acme/registry" };\n',
    ],
    [
      "a registry that is null",
      "export const kitConfig = { api: {}, events: {}, smoke: {}, registry: null };\n",
    ],
  ])("refuses %s, and says what a kit.config.ts is", async (_name, source) => {
    const root = await serviceWith(source);
    await expect(loadKitConfig(root)).rejects.toThrow(message);
  });

  it("says why when the config is not an object with the four parts", async () => {
    const root = await serviceWith("export const kitConfig = {};\n");
    await expect(loadKitConfig(root)).rejects.toThrow(
      `${message}kitConfig must be an object with an \`api\`, an \`events\`, a \`smoke\` and a \`registry\`.`,
    );
  });
});

describe("the registry of a kit config, which has no default", () => {
  it.each([
    ["a name with a dot, a dash and an underscore", "my-org/reg.istry_1", "my_org.x-y"],
    ["a short name", "a/b", "a"],
    ["a name of digits", "123/456", "789"],
  ])("accepts %s", async (_name, repository, owner) => {
    const root = await serviceWith(
      withRegistry(
        `{ repository: ${JSON.stringify(repository)}, owner: ${JSON.stringify(owner)} }`,
      ),
    );
    expect((await loadKitConfig(root)).registry).toEqual({ repository, owner });
  });

  it.each([
    ["repository", '{ owner: "acme" }'],
    ["owner", '{ repository: "acme/registry" }'],
    ["both", "{}"],
  ])("refuses a registry that lacks its %s", async (_which, registry) => {
    const root = await serviceWith(withRegistry(registry));
    await expect(loadKitConfig(root)).rejects.toThrow(registryMessage);
  });

  it.each([
    ["a name with no owner", "registry"],
    ["an owner with no name", "acme/"],
    ["a name with no owner before the slash", "/registry"],
    ["a name with a second slash", "acme/registry/extra"],
    ["a name with a space in it", "acme/regis try"],
    ["a name with a leading space", " acme/registry"],
    ["a name with a trailing space", "acme/registry "],
    ["a name with a character a GitHub name has not", "acme!/registry"],
    ["an empty name", ""],
    ["a URL", "https://example.test/acme/registry"],
  ])("refuses a repository that is %s, and says it must be `owner/name`", async (_what, value) => {
    const root = await serviceWith(
      withRegistry(`{ repository: ${JSON.stringify(value)}, owner: "acme" }`),
    );
    await expect(loadKitConfig(root)).rejects.toThrow(`${registryMessage}${repositoryProblem}`);
  });

  it.each([
    ["a number", "1"],
    ["null", "null"],
  ])("refuses a repository that is %s", async (_what, value) => {
    const root = await serviceWith(withRegistry(`{ repository: ${value}, owner: "acme" }`));
    await expect(loadKitConfig(root)).rejects.toThrow(registryMessage);
  });

  it.each([
    ["an empty owner", ""],
    ["an owner with a slash", "acme/inc"],
    ["an owner with a space", "acme inc"],
    ["an owner with a leading space", " acme"],
    ["an owner with a trailing space", "acme "],
    ["an owner with a character a GitHub name has not", "acme!"],
  ])("refuses %s, and says it must be a GitHub user or organisation name", async (_what, value) => {
    const root = await serviceWith(
      withRegistry(`{ repository: "acme/registry", owner: ${JSON.stringify(value)} }`),
    );
    await expect(loadKitConfig(root)).rejects.toThrow(`${registryMessage}${ownerProblem}`);
  });

  it("names every field that is wrong, and joins the reasons with a space", async () => {
    const root = await serviceWith(withRegistry('{ repository: "registry", owner: "ac/me" }'));
    await expect(loadKitConfig(root)).rejects.toThrow(
      `${registryMessage}${repositoryProblem} ${ownerProblem}`,
    );
  });

  it("checks the registry after the four parts are there, so a missing part is the first thing said", async () => {
    const root = await serviceWith(
      "export const kitConfig = { api: {}, events: {}, smoke: {} };\n",
    );
    await expect(loadKitConfig(root)).rejects.toThrow(message);
    await expect(loadKitConfig(root)).rejects.not.toThrow(registryMessage);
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
  registry: { repository: "acme/registry", owner: "acme" },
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

  it("checks the answers after the registry, so a wrong registry is the first thing said", async () => {
    const root = await serviceWith(
      withAnswers("{ nowhere: { public: 400 } }").replace('"acme/registry"', '"registry"'),
    );
    await expect(loadKitConfig(root)).rejects.toThrow(registryMessage);
    await expect(loadKitConfig(root)).rejects.not.toThrow(answersMessage);
  });
});
