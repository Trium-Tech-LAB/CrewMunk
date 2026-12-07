import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const src = path.resolve(import.meta.dirname, "../src");
const attributes = new Set([
  "aria-label",
  "title",
  "placeholder",
  "alt",
  "label",
  "description",
  "aria-description",
  "aria-valuetext",
]);
// State setters whose value is rendered in a status or alert live region.
const liveSetters = new Set([
  "setError",
  "setNotice",
  "setStatus",
  "setFeedback",
  "setProblem",
  "setInputError",
]);
// Technical names shown unchanged in every locale. Never add prose here.
const allowed = /\b(?:GitHub|Git|PR|SHA|Crewmunk|crewmunk|Iris|EUR)\b/g;
// Constructors whose argument at this index is the user-visible message.
const errors = new Map([
  ["Error", 0],
  ["TypeError", 0],
  ["RangeError", 0],
  ["ApiError", 2],
]);
// Object properties and variables that carry a message to the screen.
const messageNames = new Set(["message", "notice", "evidence", "label", "description"]);
const logical = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

/** Counts hard-coded UI strings: JSX text and literal children, labelling attributes, error messages, message properties, label tables, concatenations and live-region setters. */
function countHardcoded(fileName: string, text: string) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  let found = 0;
  const words = (value: string) => /\p{L}/u.test(value.replace(allowed, ""));
  // Where codes and prose mix (tables, concatenation), only prose counts: a space, a non-ASCII
  // letter or a capitalized word; never a code such as "draft", "GET" or "forge.tracking.merge".
  const prose = (value: string) => {
    const text = value.replace(allowed, "").trim();
    if (/^[MLHVCSQTAZ\d\s.,-]+$/i.test(text)) return false; // SVG path data
    return /\p{L}{2}/u.test(text) && (/\s|\P{ASCII}/u.test(text) || /^[A-Z][a-z]/.test(text));
  };
  const literal = (node: ts.Node | undefined, test = words) => {
    if (!node) return;
    if (ts.isParenthesizedExpression(node)) literal(node.expression, test);
    else if (ts.isConditionalExpression(node)) {
      literal(node.whenTrue, test);
      literal(node.whenFalse, test);
    } else if (ts.isBinaryExpression(node) && logical.has(node.operatorToken.kind)) {
      literal(node.left, test);
      literal(node.right, test);
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (test(node.text)) found++;
    } else if (ts.isTemplateExpression(node)) {
      const parts = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
      if (test(parts.join(" "))) found++;
    }
  };
  // An untyped table read as labels: `{ … } as const` or an inline `{ … }[key]` lookup.
  const proseTable = (node: ts.ObjectLiteralExpression) =>
    (ts.isAsExpression(node.parent) && node.parent.type.getText(source) === "const") ||
    (ts.isParenthesizedExpression(node.parent) &&
      ts.isElementAccessExpression(node.parent.parent)) ||
    ts.isElementAccessExpression(node.parent);
  // A label table: an object literal typed or checked as Record<..., string>.
  const stringRecord = (node: ts.ObjectLiteralExpression) => {
    const { parent } = node;
    const type =
      ts.isVariableDeclaration(parent) || ts.isSatisfiesExpression(parent)
        ? parent.type
        : undefined;
    return (
      type !== undefined &&
      ts.isTypeReferenceNode(type) &&
      type.typeName.getText(source) === "Record" &&
      type.typeArguments?.[1]?.kind === ts.SyntaxKind.StringKeyword
    );
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) {
      if (words(node.text)) found++;
    } else if (ts.isJsxAttribute(node) && attributes.has(node.name.getText(source))) {
      const value = node.initializer;
      literal(value && ts.isJsxExpression(value) ? value.expression : value);
    } else if (ts.isJsxExpression(node) && !ts.isJsxAttribute(node.parent)) {
      literal(node.expression);
    } else if (ts.isNewExpression(node) && errors.has(node.expression.getText(source))) {
      // An error message reaches the UI through setError(error.message), thrown or not.
      literal(node.arguments?.[errors.get(node.expression.getText(source)) ?? 0]);
    } else if (ts.isObjectLiteralExpression(node) && stringRecord(node)) {
      for (const property of node.properties)
        if (ts.isPropertyAssignment(property)) literal(property.initializer);
    } else if (ts.isObjectLiteralExpression(node) && proseTable(node)) {
      for (const property of node.properties)
        if (ts.isPropertyAssignment(property) && !messageNames.has(property.name.getText(source)))
          literal(property.initializer, prose);
    } else if (ts.isPropertyAssignment(node) && messageNames.has(node.name.getText(source))) {
      literal(node.initializer, prose);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      messageNames.has(node.left.text)
    ) {
      literal(node.right, prose);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      literal(node.left, prose);
      literal(node.right, prose);
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      liveSetters.has(node.expression.text)
    ) {
      literal(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("the scanner finds each kind of hard-coded UI string", () => {
  const cases = {
    "<p>Bonjour</p>": 1,
    '<p>{busy ? "Envoi" : "Envoyer"}</p>': 2,
    '<p>{ok && "Prêt"}</p>': 1,
    '<img alt="Logo" title={`Projet ${name}`} placeholder={"Nom"} aria-label="Fermer" />': 4,
    '<b className="status" data-x="texte">{t("key")} · GitHub {" "}</b><a>crewmunk</a>': 0,
    'throw new Error("Lecture impossible.");': 1,
    'const e = new Error("Lecture impossible."); new Error(); new Error(code);': 1,
    'throw new ApiError(0, "UNAVAILABLE", "Retour invalide."); new ApiError(1, "X", msg);': 1,
    'const a: Record<K, string> = { x: "Annulée", y: ok ? "Prête" : "Échec", z: t("k") };': 3,
    'const b = { x: "Lecture" } satisfies Record<K, string>; const c = { x: "UI" };': 1,
    'setNotice("Enregistré"); setError(""); setValue("ignoré");': 1,
    '<C label="Revue" description={"Texte"} aria-description="Aide" aria-valuetext="Moitié" />': 4,
    'setView({ kind: "error", message: "Lecture impossible." }); return { evidence: "Indice" };': 2,
    'notice = "Opération incertaine."; status = "ready";': 1,
    'const s = "Dépôt " + name; const u = base + "/api";': 1,
    'throw new TypeError("Type inattendu.");': 1,
    'const m = { a: "Brouillon", b: "draft" } as const; const n = { a: "Ouverte" }[k];': 2,
    'const o = { method: "GET", label: "forge.tracking.merge", d: "M2 3.5h16v13H2zM2 7h16" } as const;': 0,
  };
  for (const [code, count] of Object.entries(cases))
    expect(countHardcoded("case.tsx", code), code).toBe(count);
});

test("no hard-coded UI string remains in apps/web/src", () => {
  const found: string[] = [];
  for (const entry of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    const file = entry.split(path.sep).join("/");
    // The catalogues are where UI strings belong.
    if (!/\.tsx?$/.test(file) || file.startsWith("i18n/")) continue;
    const count = countHardcoded(file, readFileSync(path.join(src, file), "utf8"));
    if (count > 0) found.push(`${file}: ${count}`);
  }
  expect(found, "hard-coded UI strings: move them to src/i18n").toEqual([]);
});

// Backstop for what the scanner above cannot see: no literal outside src/i18n may look French.
const french = /[À-ÖØ-öø-ÿŒœ’«»]/;
// Literals matched against user input, never shown as prose. Keep this list short.
const frenchAllowed: Record<string, string[]> = {
  // Triage keywords compared with the request text (workflow-triage.ts rules).
  "workflow-triage.ts": [
    "modifier l’application",
    "implémenter une fonctionnalité",
    "maquette d’interface",
    "prototype d’interface",
    "décision d’architecture",
    "contrat d’interface",
    "schéma d’architecture",
    "mode d’emploi",
    "rédiger la documentation",
    "étude comparative",
    "état de l’art",
    "revue de littérature",
    "procédure de sauvegarde",
    "procédure de restauration",
  ],
};

test("no French-looking literal remains outside src/i18n", () => {
  const found: string[] = [];
  for (const entry of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    const file = entry.split(path.sep).join("/");
    if (!/\.tsx?$/.test(file) || file.startsWith("i18n/")) continue;
    const text = readFileSync(path.join(src, file), "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (
        (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateLiteralToken(node)) &&
        french.test(node.text) &&
        !frenchAllowed[file]?.includes(node.text)
      ) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        found.push(`${file}:${line + 1} ${node.text.trim().slice(0, 60)}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(found, "French text outside src/i18n: move it to the catalogues").toEqual([]);
});

test("no comparison or format pins a locale outside src/i18n", () => {
  const found: string[] = [];
  for (const entry of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    const file = entry.split(path.sep).join("/");
    if (!/\.tsx?$/.test(file) || file.startsWith("i18n/")) continue;
    const text = readFileSync(path.join(src, file), "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      // compare() and fmt follow the document language; a literal locale argument never does.
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        /^(?:localeCompare|toLocale\w*String)$/.test(node.expression.name.text) &&
        node.arguments.some(ts.isStringLiteralLike)
      ) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        found.push(`${file}:${line + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(found, "use compare() or fmt from src/i18n").toEqual([]);
});
