import type { z } from "zod";

type Def = {
  type: string;
  innerType?: z.ZodType;
  in?: z.ZodType;
  element?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  options?: z.ZodType[];
};
const defOf = (schema: z.ZodType) => (schema as unknown as { _zod: { def: Def } })._zod.def;

/** The value without the object keys `schema` does not declare, at every depth. */
function prune(schema: z.ZodType, value: unknown): unknown {
  const def = defOf(schema);
  switch (def.type) {
    case "optional":
    case "nullable":
    case "default":
    case "readonly":
      return value == null || !def.innerType ? value : prune(def.innerType, value);
    case "pipe":
      return def.in ? prune(def.in, value) : value;
    case "array":
      return Array.isArray(value) && def.element
        ? value.map((item) => prune(def.element as z.ZodType, item))
        : value;
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value) || !def.shape) return value;
      const record = value as Record<string, unknown>;
      return Object.fromEntries(
        Object.entries(def.shape)
          .filter(([key]) => key in record)
          .map(([key, field]) => [key, prune(field, record[key])]),
      );
    }
    case "union":
      // The first option the pruned value satisfies, as the union itself would pick.
      for (const option of def.options ?? []) {
        const pruned = prune(option, value);
        if (option.safeParse(pruned).success) return pruned;
      }
      return value;
    default:
      return value;
  }
}

/**
 * A client-side reading of a strict response schema that drops fields a newer server added
 * (API-S5 review). The server keeps emitting through the strict schema; only readers relax.
 */
export function tolerant<T extends z.ZodType>(schema: T) {
  return { parse: (value: unknown): z.infer<T> => schema.parse(prune(schema, value)) };
}
