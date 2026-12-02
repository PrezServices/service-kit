#!/usr/bin/env node
import { dispatch } from "./dispatch.ts";

process.exitCode = await dispatch(process.argv.slice(2), process.cwd(), {
  out: (text) => {
    process.stdout.write(text);
  },
  err: (text) => {
    process.stderr.write(text);
  },
});
