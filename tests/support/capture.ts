import { vi } from "vitest";

/** What a command did: its exit code and everything it wrote to the two standard streams. */
export interface Captured {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** `process.stdout.write` and `process.stderr.write` caught, until `restore` puts them back. */
const catchStreams = () => {
  const written = { stdout: "", stderr: "" };
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.stdout += String(chunk);
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    written.stderr += String(chunk);
    return true;
  });
  return {
    written,
    restore: (): void => {
      out.mockRestore();
      err.mockRestore();
    },
  };
};

/**
 * Runs a command that answers with its exit code when it returns, with both standard streams caught, so
 * the `run(argv, root)` of a command can be called in this process, as the CLI calls it. The streams
 * are put back whatever the command does.
 */
export const capturedSync = (command: () => number): Captured => {
  const { written, restore } = catchStreams();
  try {
    return { code: command(), ...written };
  } finally {
    restore();
  }
};

/** `capturedSync` for a command that answers with a promise of its exit code. */
export const captured = async (command: () => Promise<number>): Promise<Captured> => {
  const { written, restore } = catchStreams();
  try {
    const code = await command();
    return { code, ...written };
  } finally {
    restore();
  }
};
