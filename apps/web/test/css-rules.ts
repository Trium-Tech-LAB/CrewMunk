// Declarations of a static stylesheet, each with the at-rule chain that holds it (no nesting).
export type Rule = { at: string; selector: string; body: string };

export function rules(css: string): Rule[] {
  const out: Rule[] = [];
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const walk = (text: string, at: string) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open < 0) break;
      let depth = 1;
      let j = open + 1;
      while (depth > 0 && j < text.length) {
        if (text[j] === "{") depth++;
        else if (text[j] === "}") depth--;
        j++;
      }
      const head = text.slice(i, open).trim().replace(/\s+/g, " ");
      const inner = text.slice(open + 1, j - 1);
      if (head.startsWith("@media") || head.startsWith("@container")) walk(inner, head);
      else out.push({ at, selector: head, body: inner });
      i = j;
    }
  };
  walk(clean, "");
  return out;
}

/** The rules under `at` whose selector list contains `selector` exactly. */
export function find(sheet: Rule[], at: string, selector: string) {
  return sheet.filter(
    (rule) =>
      rule.at === at &&
      rule.selector
        .split(",")
        .map((part) => part.trim())
        .includes(selector),
  );
}

/** The value of one property across the rules found (last one wins, as in the cascade). */
export function value(found: Rule[], property: string) {
  let result: string | undefined;
  for (const rule of found) {
    const match = new RegExp(`(?:^|;|\\s)${property}:\\s*([^;]+)`).exec(rule.body);
    if (match) result = match[1]?.trim();
  }
  return result;
}
