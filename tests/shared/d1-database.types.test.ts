import { describe, expect, expectTypeOf, it } from "vitest";
import {
  type D1Binding,
  type D1Session,
  openDatabase,
} from "../../src/core/adapters/d1/database.ts";

/**
 * These checks run in `pnpm typecheck`: a type that drifts fails the compile, and the run below
 * shows that the values the types describe are accepted as they are, with no cast.
 */
const queries = { prepare: () => ({}), batch: () => Promise.resolve([]) };
const session = { ...queries, getBookmark: (): string | null => null };
const binding = { ...queries, withSession: () => session };

describe("the D1 binding and session types", () => {
  it("give a session a bookmark that is a string, or null before a query has run", () => {
    expectTypeOf<D1Session["getBookmark"]>().toEqualTypeOf<() => string | null>();
  });

  it("start a session from nothing, a constraint or a bookmark, and give a session back", () => {
    expectTypeOf<D1Binding["withSession"]>().toEqualTypeOf<
      (constraintOrBookmark?: string) => D1Session
    >();
    expectTypeOf<Parameters<D1Binding["withSession"]>[0]>().toEqualTypeOf<string | undefined>();
  });

  it("make a session something a binding's statements can be asked of, as the binding is", () => {
    expectTypeOf<D1Session>().toExtend<Pick<D1Binding, "prepare" | "batch">>();
  });

  it("let openDatabase take a binding or a session, written as plain objects", () => {
    expectTypeOf(binding).toExtend<D1Binding>();
    expectTypeOf(session).toExtend<D1Session>();
    expectTypeOf(openDatabase).parameter(0).toEqualTypeOf<D1Binding | D1Session>();
    expect(openDatabase(binding)).toBeDefined();
    expect(openDatabase(session)).toBeDefined();
  });

  it("does not take a binding that cannot start a session, as a binding", () => {
    expectTypeOf(queries).not.toExtend<D1Binding>();
    expectTypeOf(queries).not.toExtend<D1Session>();
  });

  it("does not take a session whose bookmark is a number", () => {
    const wrong = { ...queries, getBookmark: () => 7 };
    expectTypeOf(wrong).not.toExtend<D1Session>();
  });
});
