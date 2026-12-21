/** What a form's Server Action returns to `useActionState` (client-safe). */
export type FormState = {
  ok?: boolean;
  /** Message for the whole form (conflict, not found, saved). */
  message?: string;
  /** First error per field, keyed by the input's `name`. */
  fieldErrors?: Record<string, string>;
  /** Someone else changed the record (version_conflict): reload before editing again. */
  conflict?: boolean;
  /** The submitted values, so React's form reset doesn't wipe them on error. */
  values?: Record<string, string>;
};

export const INITIAL_FORM_STATE: FormState = {};

/** String fields of a FormData, without React's `$ACTION_` entries. */
export function formValues(formData: FormData): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [name, value] of formData) {
    if (!name.startsWith("$ACTION_") && typeof value === "string") values[name] = value;
  }
  return values;
}
