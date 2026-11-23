// Drizzle wraps database errors; the original pg error lives in `.cause`.
export function isUniqueViolation(err: unknown): boolean {
  const e = ((err as { cause?: unknown })?.cause ?? err) as { code?: string };
  return e?.code === "23505"; // Postgres code for "unique constraint violated"
}

export function validationError(issues: { path: PropertyKey[]; message: string }[]) {
  return {
    error: "Invalid input",
    issues: issues.map((i) => ({ field: i.path.join("."), message: i.message })),
  };
}
