import { z } from "zod";
import type { Job } from "../jobs/job.ts";

const cronFields = /^\S+(?: \S+){4}$/u;

/** What a job module's `job` export must be, checked where the app loads it. */
export const JobSchema = z.custom<Job>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof value.name === "string" &&
    value.name !== "" &&
    "cron" in value &&
    typeof value.cron === "string" &&
    cronFields.test(value.cron) &&
    "run" in value &&
    typeof value.run === "function",
  "A job module must export `job`, made with defineJob, with a name and a five-field cron.",
);
