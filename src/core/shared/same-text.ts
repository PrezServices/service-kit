/**
 * Whether two texts are equal, in a time that depends on their length and not on where they first
 * differ, so a caller cannot learn a secret one character at a time by timing the answers. It
 * answers at once when the lengths differ, so a secret whose length is private goes through
 * `sha256Hex` first, which makes both texts 64 digits long.
 */
export const sameText = (left: string, right: string): boolean => {
  if (left.length !== right.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= (left.codePointAt(index) ?? 0) ^ (right.codePointAt(index) ?? 0);
  }
  return difference === 0;
};

const encoder = new TextEncoder();

/** The SHA-256 of a text as 64 lower-case hex digits, whatever the length of the text. */
export const sha256Hex = async (text: string): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};
