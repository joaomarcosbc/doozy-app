import type { z } from "zod";

import { validationFailed } from "./errors";

/** Parses service input; a failure becomes `validation_failed` with zod's issues. */
export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) throw validationFailed(result.error.issues);
  return result.data;
}
