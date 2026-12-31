import { dirname, join } from "node:path/posix";
import ts from "typescript";
import { expect, it } from "vitest";
import { expectAtLeast } from "../lib/known";
import { listFiles, readText } from "./files";

/** The folders with the programs that the guards look at, and the tests that open their pages. */
const PRODUCT = /^(?:client|server|mcp|e2e)\//;

/** The files of the repository that a file loads or takes types from, however it names them. */
function listImports(path: string, text: string): string[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const source = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
      : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || /^(?:require|vi\.\w*(?:mock|import)\w*)$/i.test(node.expression.getText(file))) ? node.arguments[0]
        : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined;
    if (source && ts.isStringLiteralLike(source) && source.text.startsWith(".")) found.push(join(dirname(path), source.text));
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/**
 * Law: only the files in `product/` know how the app is built, as the README says. If another one takes something
 * from the app, a change of the app can change a law, or make the app its own judge.
 */
it("only product/ takes something from the app", () => {
  const files = listFiles("guards").filter((path) => /\.tsx?$/.test(path)).map((path) => ({ path, product: listImports(path, readText(path)).filter((source) => PRODUCT.test(source)) }));
  const [inside, outside] = [true, false].map((isInside) => files.filter(({ path }) => path.startsWith("guards/product/") === isInside));
  expectAtLeast(8, "files that know the app", inside.filter(({ product }) => product.length > 0).length);
  expectAtLeast(80, "other files", outside.length);
  expect(outside.flatMap(({ path, product }) => product.map((source) => `${path} takes ${source}`))).toEqual([]);
});

it("sees every way to take something from another file", () => {
  const ways = ['import { a } from "../../client/src/a";', 'import type { A } from "../../client/src/a";', 'export * from "../../client/src/a";', 'const a = await import("../../client/src/a");',
    "const a = await import(`../../client/src/a`);", 'type A = import("../../client/src/a").A;', 'const a = require("../../client/src/a");', 'vi.mock("../../client/src/a");'];
  expect(ways.map((way) => listImports("guards/sql/a.ts", way))).toEqual(ways.map(() => ["client/src/a"]));
});
