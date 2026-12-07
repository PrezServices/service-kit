import { describe, expect, it } from "vitest";
import { bookmarkHeader, parseBookmark, sessionStart } from "../../src/core/adapters/d1/session.ts";

const bookmark = "00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683";

describe("bookmarkHeader", () => {
  it("is the header a caller sends and every answer carries", () => {
    expect(bookmarkHeader).toBe("X-D1-Bookmark");
  });
});

describe("sessionStart, decision table over method and bookmark", () => {
  it.each([
    ["GET", undefined, "first-unconstrained"],
    ["HEAD", undefined, "first-unconstrained"],
    ["POST", undefined, "first-primary"],
    ["PUT", undefined, "first-primary"],
    ["PATCH", undefined, "first-primary"],
    ["DELETE", undefined, "first-primary"],
    ["OPTIONS", undefined, "first-primary"],
    ["PURGE", undefined, "first-primary"],
    ["GET", bookmark, bookmark],
    ["HEAD", bookmark, bookmark],
    ["POST", bookmark, bookmark],
    ["DELETE", bookmark, bookmark],
  ])("%s with bookmark %s starts from %s", (method, sent, expected) => {
    expect(sessionStart(method, sent, "any")).toBe(expected);
  });

  it("starts a method that is not a name it lists on the primary, even one named like a property", () => {
    for (const method of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(sessionStart(method, parseBookmark(null), "any")).toBe("first-primary");
    }
  });
});

describe("sessionStart for a route that reads the primary", () => {
  it.each([
    ["GET", undefined],
    ["HEAD", undefined],
    ["POST", undefined],
    ["GET", bookmark],
    ["HEAD", bookmark],
    ["POST", bookmark],
  ])("starts %s with bookmark %s on the primary, whatever the caller sent", (method, sent) => {
    expect(sessionStart(method, sent, "primary")).toBe("first-primary");
  });

  it("does not start any session from a bookmark, because a bookmark may name a replica that is behind", () => {
    expect(sessionStart("GET", bookmark, "primary")).not.toBe(bookmark);
  });
});

describe("parseBookmark, decision table over the header", () => {
  it.each([
    ["a bookmark of D1", bookmark],
    ["a bookmark of zeros", "00000000-00000000-00000000-00000000000000000000000000000000"],
    ["a bookmark of letters", `abcdefab-abcdefab-abcdefab-${"abcdefab".repeat(4)}`],
  ])("takes %s", (_name, header) => {
    expect(parseBookmark(header)).toBe(header);
  });

  it.each([
    ["no header", null],
    ["an empty header", ""],
    ["a word", "zzz"],
    ["hex that is not in the form of a bookmark", "abc-def"],
    ["digits only", "0123456789"],
    ["one character", "a"],
    ["a bookmark in upper case", bookmark.toUpperCase()],
    ["a bookmark with one upper case hex digit", `${bookmark.slice(0, -1)}F`],
    ["a bookmark with a letter that is not hex", `${bookmark.slice(0, -1)}g`],
    ["a bookmark with its first part one digit long", `0${bookmark}`],
    ["a bookmark with its first part one digit short", bookmark.slice(1)],
    [
      "a bookmark with its second part one digit short",
      bookmark.replace("-0000024c-", "-000024c-"),
    ],
    ["a bookmark with its third part one digit short", bookmark.replace("-00004c6d-", "-0004c6d-")],
    ["a bookmark with its last part one digit short", bookmark.slice(0, -1)],
    ["a bookmark with its last part one digit long", `${bookmark}0`],
    ["a bookmark with a part missing", bookmark.replace("0000024c-", "")],
    ["a bookmark with a part added", `${bookmark}-00000000`],
    ["a bookmark with underscores for dashes", bookmark.replaceAll("-", "_")],
    ["a bookmark with no dashes", bookmark.replaceAll("-", "")],
    ["a very long header", "a".repeat(10_000)],
    ["a leading space", ` ${bookmark}`],
    ["a trailing space", `${bookmark} `],
    ["a trailing newline", `${bookmark}\n`],
    ["a semicolon", `${bookmark};drop`],
    ["a comma", `${bookmark},${bookmark}`],
    ["a slash", `../${bookmark}`],
    ["a non-ASCII letter", `${bookmark.slice(0, -1)}é`],
    ["the constraint first-primary", "first-primary"],
    ["the constraint first-unconstrained", "first-unconstrained"],
    ["a constraint name with a digit after it", "first-primary0"],
  ])("ignores %s", (_name, header) => {
    expect(parseBookmark(header)).toBeUndefined();
  });
});
