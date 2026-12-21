import { z } from "zod";

/** `dueDate` → `due_date`. The API speaks snake_case (PRD 5.6); services, camelCase. */
export const toSnake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/**
 * The API's version of a service input schema: the same fields and rules, snake_case names.
 * `toService` turns a parsed body back into the service's (camelCase) input.
 */
export function snakeInput<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>) {
  const names = Object.keys(schema.shape);
  const wire = z
    .object(Object.fromEntries(names.map((name) => [toSnake(name), schema.shape[name]])))
    .strict();
  const toService = (body: Record<string, unknown>) =>
    Object.fromEntries(
      names.filter((name) => toSnake(name) in body).map((name) => [name, body[toSnake(name)]]),
    ) as z.input<z.ZodObject<Shape>>;
  return { wire, toService };
}
