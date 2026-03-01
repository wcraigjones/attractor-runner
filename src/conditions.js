function stripOptionalQuotes(value) {
  const raw = String(value ?? "").trim();
  if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function resolveKey(key, outcome, context) {
  const k = String(key ?? "").trim();
  if (k === "outcome") {
    return String(outcome?.status ?? "");
  }
  if (k === "preferred_label") {
    return String(outcome?.preferred_label ?? "");
  }

  if (k.startsWith("context.")) {
    const direct = context?.[k];
    if (direct !== undefined) return String(direct);

    const unprefixed = k.slice("context.".length);
    const fallback = context?.[unprefixed];
    if (fallback !== undefined) return String(fallback);
    return "";
  }

  const value = context?.[k];
  if (value !== undefined) return String(value);
  return "";
}

export function evaluateClause(clause, outcome, context) {
  const raw = String(clause ?? "").trim();
  if (!raw) return true;

  if (raw.includes("!=")) {
    const [key, value] = raw.split("!=", 2);
    return resolveKey(key, outcome, context) !== stripOptionalQuotes(value);
  }

  if (raw.includes("=")) {
    const [key, value] = raw.split("=", 2);
    return resolveKey(key, outcome, context) === stripOptionalQuotes(value);
  }

  return Boolean(resolveKey(raw, outcome, context));
}

export function evaluateCondition(condition, outcome, context) {
  const raw = String(condition ?? "").trim();
  if (!raw) return true;

  const clauses = raw.split("&&").map((part) => part.trim()).filter((part) => part.length > 0);
  for (const clause of clauses) {
    if (!evaluateClause(clause, outcome, context)) {
      return false;
    }
  }
  return true;
}

export function validateConditionSyntax(condition) {
  const raw = String(condition ?? "").trim();
  if (!raw) {
    return { ok: true };
  }

  const clauses = raw.split("&&");
  for (const clauseRaw of clauses) {
    const clause = clauseRaw.trim();
    if (!clause) {
      continue;
    }

    if (clause.includes("!=")) {
      const parts = clause.split("!=", 2);
      if (parts.length !== 2 || !parts[0].trim()) {
        return { ok: false, error: `Invalid clause '${clause}'` };
      }
      continue;
    }

    if (clause.includes("=")) {
      const parts = clause.split("=", 2);
      if (parts.length !== 2 || !parts[0].trim()) {
        return { ok: false, error: `Invalid clause '${clause}'` };
      }
      continue;
    }

    if (!/^([A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*)$/.test(clause)) {
      return { ok: false, error: `Invalid bare key clause '${clause}'` };
    }
  }

  return { ok: true };
}
