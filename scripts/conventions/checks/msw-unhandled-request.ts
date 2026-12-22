/**
 * Every msw server (`setupServer()` from `msw/node`) starts with
 * `listen({ onUnhandledRequest: "error" })`, so a request that no handler
 * serves fails the test instead of reaching the network or passing quietly.
 *
 * Finds the servers: variables initialised with `setupServer(...)` (also
 * when imported under another name, `import { setupServer as s }`, or
 * through a namespace, `import * as msw from "msw/node"; msw.setupServer()`),
 * used in the same file or imported by name from it through a relative path
 * (a shared `server.ts` with a `setup.ts` that starts it), and calls of
 * `.listen()` on them. The options must be written inline (`"error" as
 * const` counts), so that they can be read.
 */
import { dirname, join, normalize } from "node:path";
import ts from "typescript";
import { SCRIPT_GLOBS } from "../test-files.ts";
import type { Check, Context, Violation } from "../types.ts";

const EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"];

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
}

/** The names `setupServer` goes by in a file: its own and any namespaces of `msw/node`. */
interface SetupServerNames {
  functions: Set<string>;
  namespaces: Set<string>;
}

function setupServerNames(source: ts.SourceFile): SetupServerNames {
  const functions = new Set(["setupServer"]);
  const namespaces = new Set<string>();
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !/^msw(\/|$)/.test(statement.moduleSpecifier.text)
    ) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
    } else if (bindings) {
      for (const element of bindings.elements) {
        if ((element.propertyName ?? element.name).text === "setupServer") {
          functions.add(element.name.text);
        }
      }
    }
  }
  return { functions, namespaces };
}

function isSetupServerCall(
  node: ts.Node | undefined,
  names: SetupServerNames
): boolean {
  if (node === undefined || !ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return names.functions.has(callee.text);
  return (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === "setupServer" &&
    ts.isIdentifier(callee.expression) &&
    names.namespaces.has(callee.expression.text)
  );
}

/** Names bound to `setupServer(...)` in a file, and which of them it exports. */
function serversIn(source: ts.SourceFile): {
  names: Set<string>;
  exported: Set<string>;
} {
  const names = new Set<string>();
  const exported = new Set<string>();
  // `export { local as name }`: other files import `name`.
  const specifiers: { local: string; name: string }[] = [];
  const setup = setupServerNames(source);
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      isSetupServerCall(node.initializer, setup)
    ) {
      names.add(node.name.text);
      const statement = node.parent?.parent;
      if (
        statement &&
        ts.isVariableStatement(statement) &&
        statement.modifiers?.some(
          (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
        )
      ) {
        exported.add(node.name.text);
      }
    }
    if (ts.isExportSpecifier(node) && !node.parent.parent.moduleSpecifier) {
      specifiers.push({
        local: (node.propertyName ?? node.name).text,
        name: node.name.text
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const { local, name } of specifiers) {
    if (names.has(local)) exported.add(name);
  }
  return { names, exported };
}

/** The repository path a relative import specifier points at, if it is one of `files`. */
function resolveImport(
  from: string,
  specifier: string,
  files: Set<string>
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = normalize(join(dirname(from), specifier)).replace(/\\/g, "/");
  const stem = base.replace(/\.[cm]?[jt]sx?$/, "");
  for (const candidate of [
    base,
    ...EXTENSIONS.map((extension) => `${stem}${extension}`),
    ...EXTENSIONS.map((extension) => `${base}/index${extension}`)
  ]) {
    if (files.has(candidate)) return candidate;
  }
  return undefined;
}

/** The expression inside parentheses, `as const` and `satisfies`. */
function unwrap(node: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

const MISSING =
  'Start the msw server with listen({ onUnhandledRequest: "error" }), so a request that no handler serves fails the test.';
const NOT_INLINE =
  'Pass the options of the msw server\'s listen() inline, as listen({ onUnhandledRequest: "error" }), so the option can be checked and a request that no handler serves fails the test.';

/**
 * Why `listen`'s options do not set `onUnhandledRequest: "error"`, or
 * undefined when they do. Options not written as an object literal cannot
 * be read, and say so.
 */
function listenProblem(call: ts.CallExpression): string | undefined {
  const argument = call.arguments[0];
  if (!argument) return MISSING;
  const options = unwrap(argument);
  if (!ts.isObjectLiteralExpression(options)) return NOT_INLINE;
  // The last setting wins, unless a spread after it may override it.
  let at = -1;
  options.properties.forEach((property, index) => {
    if (
      property.name !== undefined &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === "onUnhandledRequest"
    ) {
      at = index;
    }
  });
  const spreadAfter = options.properties
    .slice(at + 1)
    .some(ts.isSpreadAssignment);
  if (spreadAfter) return NOT_INLINE;
  if (at === -1) return MISSING;
  const setting = options.properties[at];
  if (!ts.isPropertyAssignment(setting)) return MISSING;
  const value = unwrap(setting.initializer);
  if (ts.isStringLiteralLike(value)) {
    return value.text === "error" ? undefined : MISSING;
  }
  return NOT_INLINE;
}

function run(ctx: Context): Violation[] {
  const scripts = ctx.files(...SCRIPT_GLOBS);
  const serverFiles = new Map<string, Set<string>>();
  const sources = new Map<string, ts.SourceFile>();
  for (const file of scripts) {
    const text = ctx.read(file);
    if (!text.includes("setupServer")) continue;
    const source = parse(file, text);
    sources.set(file, source);
    const { exported } = serversIn(source);
    if (exported.size > 0) serverFiles.set(file, exported);
  }
  const known = new Set(serverFiles.keys());

  const violations: Violation[] = [];
  for (const file of scripts) {
    let source = sources.get(file);
    if (!source) {
      const text = ctx.read(file);
      if (known.size === 0 || !text.includes(".listen(")) continue;
      source = parse(file, text);
    }
    const servers = serversIn(source).names;
    const setup = setupServerNames(source);
    for (const statement of source.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        continue;
      }
      const target = resolveImport(file, statement.moduleSpecifier.text, known);
      const bindings = statement.importClause?.namedBindings;
      if (!target || !bindings || !ts.isNamedImports(bindings)) continue;
      for (const element of bindings.elements) {
        if (
          serverFiles
            .get(target)
            ?.has((element.propertyName ?? element.name).text)
        ) {
          servers.add(element.name.text);
        }
      }
    }
    if (servers.size === 0 && !source.text.includes("setupServer")) continue;

    let count = 0;
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "listen"
      ) {
        const receiver = node.expression.expression;
        const isServer =
          (ts.isIdentifier(receiver) && servers.has(receiver.text)) ||
          isSetupServerCall(receiver, setup);
        const problem = isServer ? listenProblem(node) : undefined;
        if (problem) {
          count++;
          const { line } = source.getLineAndCharacterOfPosition(
            node.getStart(source)
          );
          violations.push({
            file,
            line: line + 1,
            key: `listen-${count}`,
            message: problem
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

export default {
  name: "msw-unhandled-request",
  rule: 'Start msw with server.listen({ onUnhandledRequest: "error" }) so a request with no handler fails the test.',
  run,
  selfTest: {
    bad: {
      "packages/a/src/tests/a.test.ts":
        'import { setupServer } from "msw/node";\nconst server = setupServer();\nbeforeAll(() => server.listen());\n',
      "packages/a/src/tests/b.test.ts":
        'import { setupServer } from "msw/node";\nconst msw = setupServer();\nbeforeAll(() => msw.listen({ onUnhandledRequest: "warn" }));\n',
      "agent/test/server.ts":
        'import { setupServer } from "msw/node";\nexport const server = setupServer();\n',
      "agent/test/setup.ts":
        'import { server } from "./server";\nbeforeAll(() => server.listen());\n',
      "packages/a/src/tests/alias.test.ts":
        'import { setupServer as s } from "msw/node";\nconst server = s();\nbeforeAll(() => server.listen());\n',
      "packages/a/src/tests/namespace.test.ts":
        'import * as m from "msw/node";\nconst server = m.setupServer();\nbeforeAll(() => server.listen({ onUnhandledRequest: "bypass" }));\n',
      "packages/a/src/tests/variable.test.ts":
        'import { setupServer } from "msw/node";\nconst options = { onUnhandledRequest: "error" } as const;\nconst server = setupServer();\nbeforeAll(() => server.listen(options));\n',
      "packages/a/src/tests/spread.test.ts":
        'import { setupServer } from "msw/node";\nconst defaults = { onUnhandledRequest: "warn" } as const;\nconst server = setupServer();\nbeforeAll(() => server.listen({ onUnhandledRequest: "error", ...defaults }));\n',
      "renamed/test/server.ts":
        'import { setupServer } from "msw/node";\nconst mock = setupServer();\nexport { mock as server };\n',
      "renamed/test/setup.ts":
        'import { server } from "./server";\nbeforeAll(() => server.listen());\n'
    },
    good: {
      "packages/a/src/tests/a.test.ts":
        'import { setupServer } from "msw/node";\nconst server = setupServer();\nbeforeAll(() => server.listen({ onUnhandledRequest: "error" }));\n',
      "agent/test/server.ts":
        'import { setupServer } from "msw/node";\nexport const server = setupServer();\n',
      "agent/test/setup.ts":
        'import { server } from "./server.ts";\nbeforeAll(() => server.listen({ onUnhandledRequest: "error" }));\n',
      "packages/a/src/tests/alias.test.ts":
        'import { setupServer as s } from "msw/node";\nimport * as m from "msw/node";\nconst one = s();\nconst two = m.setupServer();\nbeforeAll(() => { one.listen({ onUnhandledRequest: "error" as const }); two.listen({ "onUnhandledRequest": ("error") }); });\n',
      "packages/a/src/tests/spread.test.ts":
        'import { setupServer } from "msw/node";\nconst defaults = { quiet: true };\nconst server = setupServer();\nbeforeAll(() => server.listen({ ...defaults, onUnhandledRequest: "error" }));\n',
      "packages/a/src/tests/http.test.ts":
        'import { createServer } from "node:http";\nconst server = createServer();\nserver.listen(0, "127.0.0.1");\n'
    }
  }
} satisfies Check;
