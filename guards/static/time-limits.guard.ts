import ts from "typescript";
import { it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { listFiles, readText } from "./files";

const isTest = (path: string) => /(\.(test|spec|guard)\.(ts|tsx|mjs)|\/__tests__\/.*\.tsx?)$/.test(path);

/** The checks in a file that a measured time is below a fixed number. Two measured times can be compared. */
function findTimeLimits(path: string, text: string): string[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  /** Names that hold a measured time, or a function that returns one. */
  const measured = new Set<string>();
  const mentions = (node: ts.Node, test: (inner: ts.Node) => boolean): boolean => test(node) || !!ts.forEachChild(node, (child) => mentions(child, test));
  const isClock = (node: ts.Node) => ts.isCallExpression(node) && /^(performance|Date)\.now$|^process\.(hrtime|cpuUsage)/.test(node.expression.getText(file));
  const isMeasured = (node: ts.Node): boolean =>
    mentions(node, (inner) => (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.MinusToken && mentions(inner, isClock)) ||
      (ts.isIdentifier(inner) && measured.has(inner.text) && !(ts.isPropertyAssignment(inner.parent) && inner.parent.name === inner)));
  const each = (node: ts.Node, visit: (inner: ts.Node) => void) => { visit(node); ts.forEachChild(node, (child) => each(child, visit)); };

  for (let before = -1; before !== measured.size;) {
    before = measured.size;
    each(file, (node) => {
      if (ts.isVariableDeclaration(node) && node.initializer && isMeasured(resultOf(node.initializer))) {
        if (ts.isIdentifier(node.name)) measured.add(node.name.text);
        else each(node.name, (inner) => { if (ts.isBindingElement(inner) && ts.isIdentifier(inner.name) && /ms|time|elapsed|duration/i.test(inner.name.text)) measured.add(inner.name.text); });
      } else if (ts.isFunctionDeclaration(node) && node.name && node.body && isMeasured(resultOf(node))) measured.add(node.name.text);
      else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) && isMeasured(node.right)) measured.add(node.left.text);
    });
  }

  const found: string[] = [];
  const add = (time: ts.Node, limit: ts.Node) => { if (isMeasured(time) && !isMeasured(limit)) found.push(`${time.getText(file).replace(/\s+/g, " ")} < ${limit.getText(file)}`); };
  each(file, (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^toBeLessThan(OrEqual)?$/.test(node.expression.name.text)) {
      const subject = node.expression.expression;
      if (ts.isCallExpression(subject) && subject.arguments[0] && node.arguments[0]) add(subject.arguments[0], node.arguments[0]);
    } else if (ts.isCallExpression(node) && /^(assert(\.ok)?|expect)$/.test(node.expression.getText(file)) && node.arguments[0]) {
      each(node.arguments[0], (inner) => {
        if (!ts.isBinaryExpression(inner)) return;
        if (inner.operatorToken.kind === ts.SyntaxKind.LessThanToken || inner.operatorToken.kind === ts.SyntaxKind.LessThanEqualsToken) add(inner.left, inner.right);
        else if (inner.operatorToken.kind === ts.SyntaxKind.GreaterThanToken || inner.operatorToken.kind === ts.SyntaxKind.GreaterThanEqualsToken) add(inner.right, inner.left);
      });
    }
  });
  return found;

  /** What a function returns, or the expression itself. */
  function resultOf(node: ts.Node): ts.Node {
    if (ts.isAwaitExpression(node)) return resultOf(node.expression);
    if (!ts.isFunctionLike(node)) return node;
    const { body } = node as ts.FunctionLikeDeclaration;
    if (!body || !ts.isBlock(body)) return body ?? node;
    const last = body.statements.findLast(ts.isReturnStatement);
    return last?.expression ?? ts.factory.createNull();
  }
}

/**
 * Law: a test does not depend on how busy the machine is. A limit such as 500 ms fails when other
 * tests run beside it, and is met by slow code on a fast machine. Count the steps, or compare the
 * times for n and 2n in one run, as in guards/lib/growth.ts.
 */
it("no test expects a fixed time", async () => {
  const files = listFiles("client", "server", "e2e", "guards").filter(isTest);
  expectAtLeast(100, "test files", files.length);
  const found = files.map((path) => ({ path, limits: findTimeLimits(path, readText(path)).sort() })).filter(({ limits }) => limits.length > 0);
  await expectOnlyKnown("time-limits", found.map(({ path, limits }) => [path, ...limits.map((limit) => `    ${limit}`)].join("\n")));
});
