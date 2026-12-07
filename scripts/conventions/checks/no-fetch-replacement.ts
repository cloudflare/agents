/**
 * Tests fake an HTTP server with msw instead of replacing the global
 * `fetch`: no `globalThis.fetch = …`, `vi.spyOn(globalThis, "fetch")`,
 * `vi.stubGlobal("fetch", …)`, `Object.defineProperty(globalThis, "fetch", …)`
 * or `Object.assign(globalThis, { fetch })` in a test file (see
 * `test-files.ts`), whether the global is spelled `globalThis`, `global`,
 * `window` or `self`, in parentheses or cast (`(globalThis as any).fetch`),
 * and whether the assignment is `=`, `??=`, `||=` or `&&=`. A global held in
 * a variable first (`const g = globalThis; g.fetch = …`) is not followed.
 *
 * Existing replacements are baselined per file and kind, numbered in file
 * order (`spyOn-1`, `spyOn-2`), so a file with a baselined one still fails
 * when it gains another.
 */
import ts from "typescript";
import { isTestFile, SCRIPT_GLOBS } from "../test-files.ts";
import type { Check, Context, Violation } from "../types.ts";

const GLOBALS = new Set(["globalThis", "global", "window", "self"]);
const HINT = /\bfetch\b/;
const MESSAGE =
  'Do not replace or spy on the global fetch in a test; fake the server with msw instead (add it as a dev dependency if the package has none; setupServer from "msw/node", started with listen({ onUnhandledRequest: "error" }); src/tests/mcp/integration/ in packages/agents shows the pattern).';
const ASSIGNMENTS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken
]);

/** The expression inside parentheses, casts, `satisfies` and `!`. */
function unwrap(node: ts.Node | undefined): ts.Node | undefined {
  while (
    node !== undefined &&
    (ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node))
  ) {
    node = node.expression;
  }
  return node;
}

function isGlobal(node: ts.Node | undefined): boolean {
  const inner = unwrap(node);
  return (
    inner !== undefined && ts.isIdentifier(inner) && GLOBALS.has(inner.text)
  );
}

/** `{ fetch }`, `{ fetch: … }`, `{ "fetch": … }` or `{ fetch() {} }`. */
function hasFetchProperty(node: ts.Node | undefined): boolean {
  const inner = unwrap(node);
  return (
    inner !== undefined &&
    ts.isObjectLiteralExpression(inner) &&
    inner.properties.some(
      (property) =>
        property.name !== undefined &&
        (ts.isIdentifier(property.name) ||
          ts.isStringLiteralLike(property.name)) &&
        property.name.text === "fetch"
    )
  );
}

function isFetchName(node: ts.Node | undefined): boolean {
  return (
    node !== undefined && ts.isStringLiteralLike(node) && node.text === "fetch"
  );
}

/** `globalThis.fetch` or `globalThis["fetch"]`. */
function isGlobalFetch(outer: ts.Node): boolean {
  const node = unwrap(outer);
  if (node === undefined) return false;
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text === "fetch" && isGlobal(node.expression);
  }
  if (ts.isElementAccessExpression(node)) {
    return isFetchName(node.argumentExpression) && isGlobal(node.expression);
  }
  return false;
}

/** The method name a call ends in: `spyOn` for `vi.spyOn(...)` or `spyOn(...)`. */
function calledName(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

function replacementKind(node: ts.Node): string | undefined {
  if (
    ts.isBinaryExpression(node) &&
    ASSIGNMENTS.has(node.operatorToken.kind) &&
    isGlobalFetch(node.left)
  ) {
    return "assign";
  }
  if (!ts.isCallExpression(node)) return undefined;
  const [first, second, ...rest] = node.arguments;
  switch (calledName(node)) {
    case "spyOn":
      return isGlobal(first) && isFetchName(second) ? "spyOn" : undefined;
    case "stubGlobal":
      return isFetchName(first) ? "stubGlobal" : undefined;
    case "defineProperty":
      return isGlobal(first) && isFetchName(second)
        ? "defineProperty"
        : undefined;
    case "assign":
      return isGlobal(first) && [second, ...rest].some(hasFetchProperty)
        ? "objectAssign"
        : undefined;
    default:
      return undefined;
  }
}

function run(ctx: Context): Violation[] {
  const violations: Violation[] = [];
  for (const file of ctx.files(...SCRIPT_GLOBS).filter(isTestFile)) {
    const text = ctx.read(file);
    if (!HINT.test(text)) continue;
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true
    );
    const counts = new Map<string, number>();
    const visit = (node: ts.Node) => {
      const kind = replacementKind(node);
      if (kind) {
        const count = (counts.get(kind) ?? 0) + 1;
        counts.set(kind, count);
        const { line } = source.getLineAndCharacterOfPosition(
          node.getStart(source)
        );
        violations.push({
          file,
          line: line + 1,
          key: `${kind}-${count}`,
          message: MESSAGE
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

export default {
  name: "no-fetch-replacement",
  rule: 'Don\'t assign globalThis.fetch, vi.spyOn(globalThis, "fetch") or vi.stubGlobal("fetch", ...) in tests.',
  run,
  selfTest: {
    bad: {
      "packages/a/src/tests/assign.test.ts":
        "const original = globalThis.fetch;\nglobalThis.fetch = async () => new Response();\n",
      "packages/a/src/tests/spy.test.ts":
        'vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());\n',
      "packages/a/tests/stub.test.ts":
        'vi.stubGlobal("fetch", vi.fn());\nwindow["fetch"] = vi.fn();\n',
      "packages/a/src/tests/models/fetch-stub.ts":
        'export function stub() { vi.spyOn(globalThis, "fetch"); }\n',
      "packages/a/src/tests/cast.test.ts":
        '(globalThis as any).fetch = vi.fn();\nvi.spyOn(globalThis as never, "fetch");\n',
      "packages/a/src/tests/compound.test.ts":
        "globalThis.fetch ??= vi.fn();\nglobalThis.fetch ||= vi.fn();\n",
      "packages/a/src/tests/object-assign.test.ts":
        "Object.assign(globalThis, { fetch: vi.fn() });\n"
    },
    good: {
      "packages/a/src/tests/typed.test.ts":
        "const recorded: typeof globalThis.fetch = async (input, init) => fetch(input, init);\nconst same = globalThis.fetch === recorded;\n",
      "packages/a/src/tests/comment.test.ts":
        "// Never write globalThis.fetch = ... here.\nconst s = 'vi.stubGlobal(\"fetch\")';\n",
      "packages/a/src/gateway.ts":
        "globalThis.fetch = wrap(globalThis.fetch);\n",
      "packages/a/src/tests/other.test.ts":
        'vi.spyOn(console, "log");\nvi.stubGlobal("WebSocket", Fake);\n',
      "packages/a/src/tests/assign-other.test.ts":
        "Object.assign(globalThis, { WebSocket: Fake });\nObject.assign(init, { fetch });\nconst f = (globalThis as any).fetch ?? fallback;\n"
    }
  }
} satisfies Check;
