// Rules of this app. Each one stands for a kind of mistake that a type cannot show.
// Its message says what to do instead, so read that before you switch a rule off.

/**
 * A rule that reports each part of the code that a selector finds. no-restricted-syntax does the
 * same, but there all laws share one name, and a later block of the config drops the earlier laws.
 */
const forbid = (selector, message) => ({
  meta: { type: "problem", schema: [] },
  create: (context) => ({ [selector]: (node) => context.report({ node, message }) }),
});

const LISTS = "/^(entities|columns|relations|tables)$/";

/** What a user reads on a control, with "{…}" for a value. Null when it depends on another component. */
function visibleText(element, sourceCode) {
  let text = "";
  for (const child of element.children) {
    if (child.type === "JSXText") text += child.value;
    else if (child.type === "JSXExpressionContainer") {
      const { type, value } = child.expression;
      if (type === "JSXEmptyExpression") continue;
      if (type === "Literal") text += value;
      else if (type === "Identifier" || type === "MemberExpression") text += `{${sourceCode.getText(child.expression)}}`;
      else return null;
    } else if (child.type === "JSXElement") {
      const { name, attributes } = child.openingElement;
      if (name.name === "svg" || attributes.some((attribute) => attribute.name?.name === "aria-hidden")) continue;
      if (!/^[a-z]/.test(name.name ?? "")) return null;
      const inner = visibleText(child, sourceCode);
      if (inner === null) return null;
      text += inner;
    } else return null;
  }
  return text.replace(/\s+/g, " ").trim();
}

/** Someone who controls the page by voice says what is written on the button. */
const labelHasVisibleText = {
  meta: { type: "problem", schema: [] },
  create: (context) => ({
    JSXElement(node) {
      const label = node.openingElement.attributes.find((attribute) => attribute.name?.name === "aria-label")?.value;
      const isControl = ["a", "button", "label", "summary"].includes(node.openingElement.name.name);
      const written = isControl && label && visibleText(node, context.sourceCode);
      if (!written || !/\p{L}{2}|\{/u.test(written)) return;
      const value = label.expression ?? label;
      const spoken = value.type === "Literal"
        ? String(value.value)
        : value.type === "TemplateLiteral"
          ? value.quasis.map((quasi, i) => quasi.value.cooked + (value.expressions[i] ? `{${context.sourceCode.getText(value.expressions[i])}}` : "")).join("")
          : `{${context.sourceCode.getText(value)}}`;
      if (spoken.toLowerCase().includes(written.toLowerCase())) return;
      context.report({ node: label, message: `Put the visible text into the label: "${written}". Voice control finds a button by what is written on it.` });
    },
  }),
};

/** A handler that waits for something and then just stops leaves the user without an answer. */
const noSilentStop = {
  meta: { type: "problem", schema: [] },
  create: (context) => ({
    "VariableDeclaration > VariableDeclarator[id.type='Identifier'] > AwaitExpression.init"(node) {
      const { name } = node.parent.id;
      const { body } = node.parent.parent.parent;
      if (!Array.isArray(body)) return;
      for (const { type, test, consequent } of body) {
        if (type !== "IfStatement" || test.operator !== "!" || test.argument.name !== name) continue;
        const first = consequent.type === "BlockStatement" ? consequent.body[0] : consequent;
        if (first?.type !== "ReturnStatement" || first.argument) continue;
        context.report({ node: first, message: `Tell the user that there is no ${name}. When the action ends here, nothing on the screen says so.` });
      }
    },
  }),
};

/** Two ids with a separator between them, where another pair of ids gives the same text. */
const noJoinedKey = {
  meta: { type: "problem", schema: [] },
  create(context) {
    const message = "Use JSON.stringify([a, b]) or a list of both. An id or a name can contain the separator, and then two pairs become one.";
    const separators = new Set();
    const splits = [];
    const isSeparator = (text) => /^[^\w\s]+$/.test(text);
    const separatorsOf = (node) => node.quasis.slice(1, -1).map((quasi) => quasi.value.cooked);
    const check = (node) => {
      const between = separatorsOf(node);
      const isKey = between.length > 0 && between.every(isSeparator);
      if (isKey && !/Math\.random|Date\./.test(context.sourceCode.getText(node))) context.report({ node, message });
    };
    return {
      "CallExpression[callee.property.name=/^(get|set|has|add|delete)$/] > TemplateLiteral": check,
      ":matches(FunctionDeclaration[id.name=/(key|ref)$/i], VariableDeclarator[id.name=/(key|ref)$/i]) :matches(ReturnStatement, ArrowFunctionExpression) > TemplateLiteral": check,
      TemplateLiteral: (node) => separatorsOf(node).filter(isSeparator).forEach((separator) => separators.add(separator)),
      "CallExpression[callee.property.name='split'] > Literal": (node) => splits.push(node),
      "Program:exit"() {
        for (const node of splits) if (separators.has(node.value)) context.report({ node, message });
      },
    };
  },
};

/** An answer that is no JSON did not come from the server of this app, so nothing has been stored or read. */
const noSwallowedAnswer = {
  meta: { type: "problem", schema: [] },
  create: (context) => ({
    "VariableDeclarator[id.type='Identifier'] CallExpression[callee.property.name='catch'][callee.object.callee.property.name='json']"(node) {
      const around = context.sourceCode.getAncestors(node);
      // Below an if, the status has already said what went wrong.
      if (around.some(({ type }) => type === "IfStatement")) return;
      const [answer] = context.sourceCode.getDeclaredVariables(around.findLast(({ type }) => type === "VariableDeclarator"));
      const isTested = answer.references.some(({ identifier }) => {
        let { parent } = identifier;
        while (["MemberExpression", "ChainExpression"].includes(parent.type)) parent = parent.parent;
        return ["!", "===", "!=="].includes(parent.operator);
      });
      if (isTested) return;
      context.report({ node, message: "Stop when the answer is no JSON, or test a field that it must have. A proxy or a login page can answer 200 with its own page, and here that counts as a success." });
    },
  }),
};

/** A name in quotes can have any text, also that of a bracket or a comma. */
const symbolByType = {
  meta: { type: "problem", schema: [] },
  create: (context) => ({
    "BinaryExpression[operator=/^[!=]==$/][left.property.name='value'][right.value=/^[(),;.]$/]"(node) {
      const textOf = (part) => context.sourceCode.getText(part).replace(/[!?](?=\.)/g, "");
      const token = textOf(node.left).replace(/\.value$/, "");
      const isGuard = (statement) => statement.type === "IfStatement" && textOf(statement.test).includes(`${token}.type !==`);
      let inner = node;
      for (const outer of context.sourceCode.getAncestors(node).reverse()) {
        if ((outer.type === "LogicalExpression" || outer.type === "IfStatement") && textOf(outer.test ?? outer).includes(`${token}.type`)) return;
        // An earlier statement that leaves when it is something else.
        if (Array.isArray(outer.body) && outer.body.slice(0, outer.body.indexOf(inner)).some(isGuard)) return;
        inner = outer;
      }
      context.report({ node, message: `Check ${token}.type too. A name in quotes can be "${node.right.value}" as well, and is no symbol then.` });
    },
  }),
};

export default {
  rules: {
    "symbol-by-type": symbolByType,
    "label-has-visible-text": labelHasVisibleText,
    "no-silent-stop": noSilentStop,
    "no-swallowed-answer": noSwallowedAnswer,
    "no-joined-key": noJoinedKey,

    "no-list-as-arguments": forbid(
      "CallExpression[callee.property.name=/^(push|unshift|splice)$/] > SpreadElement, CallExpression[callee.object.name='Math'] > SpreadElement",
      "Use a loop. Each item becomes an argument, and with some 100,000 of them the call fails with a full stack.",
    ),
    "no-split-to-count": forbid(
      "MemberExpression[property.name='length'][object.callee.property.name='split']",
      "Count in a loop, or look the place up in a list of line starts. This copies the whole text for each question.",
    ),
    "no-search-by-name": forbid(
      `CallExpression[callee.property.name=/^find(Last)?(Index)?$/][callee.object.property.name=${LISTS}]:has(MemberExpression[property.name='name'])`,
      "Look it up in a Map by name. A script can name thousands of tables, and each name would go through all of them.",
    ),
    "sql-words-in-any-case": forbid(
      "CallExpression:not([arguments.0.name=/upper/i]):not([arguments.0.callee.name='wordAt']):not([arguments.0.left.expression.property.name='upper']) > MemberExpression > Literal[regex.pattern=/(?<![A-Za-z\\\\])[A-Z]{3}/]:not([regex.flags=/i/]), " +
        "VariableDeclarator > Literal[regex.pattern=/(?<![A-Za-z\\\\])[A-Z]{3}/]:not([regex.flags=/i/]), " +
        "CallExpression[callee.property.name=/^(startsWith|endsWith)$/][arguments.0.value=/^[A-Z]{3}/]:not([callee.object.name=/upper/i])",
      "Add the i flag or compare text in capitals. SQL words can be written in any case.",
    ),
    "no-greedy-brackets": forbid(
      "Literal[regex.pattern=/\\\\\\(\\.[*+]/]",
      "Follow the brackets one by one. Here \".*\" also runs over a bracket that closes in between, as in f(a) + g(b).",
    ),
    "no-fixed-line": forbid(
      "CallExpression[callee.name=/^add(Warning|Error)$/][arguments.1.type='Literal']",
      "Pass the position of the token that the warning is about. A fixed one sends the user to the wrong line.",
    ),
    "no-id-in-message": forbid(
      ":matches(CallExpression[callee.property.name='push'][callee.object.name=/(warning|error|message|note)s?$/i], CallExpression[callee.object.property.name=/(warning|error|message|note)s?$/i], CallExpression[callee.name=/^(add|show|set)?(Warning|Error|Toast|Notice)$/], NewExpression[callee.name=/Error$/], Property[key.name=/^(message|title|label)$/]) " +
        "TemplateLiteral > MemberExpression[property.name=/(Id|^id)$/]",
      "Name the table or column. Users never see the ids.",
    ),
    "no-trusted-json": forbid(
      ":matches(TSAsExpression[expression.type='AwaitExpression'], TSAsExpression[expression.callee.object.name='JSON'], VariableDeclarator[init.type='AwaitExpression'], VariableDeclarator[init.callee.object.name='JSON'])" +
        ":has(CallExpression[callee.property.name=/^(json|parse)$/])" +
        ":matches(:has(TSTypeReference), :has(TSPropertySignature > TSTypeAnnotation > :not(TSUnknownKeyword)))",
      "Claim nothing about it: give each field the type unknown, and check it before you use it. A file, a server or an older version of the app wrote it.",
    ),
    "no-cast-in-check": forbid(
      ":matches(FunctionDeclaration[id.name=/^(validate|sanitize|is[A-Z]|has[A-Z])/], VariableDeclarator[id.name=/^(validate|sanitize|is[A-Z]|has[A-Z])/]) " +
        ":not(CallExpression) > TSAsExpression:not([typeAnnotation.typeName.name='Record']):not([typeAnnotation.elementType.typeName.name='Record']):not([typeAnnotation.type=/^(TSUnknownKeyword|TSTypeOperator)$/])",
      "Check the type instead of claiming it. This function decides whether the value has that type.",
    ),
    "no-bare-event": forbid(
      "CallExpression[callee.property.name='dispatchEvent'] > NewExpression[callee.name='Event']",
      "Use a CustomEvent with a detail that says what happened. A listener cannot tell the cases apart otherwise.",
    ),
    "no-async-event-property": forbid(
      "AssignmentExpression[left.property.name=/^on[a-z]/] > :function[async=true]:not([body.body.0.type='TryStatement'])",
      "Put the whole body into a try and tell the user what failed. Nobody waits for this promise, so its error is lost.",
    ),
    "enter-can-end-a-composition": forbid(
      ":function:not(:has([property.name='isComposing'])) > .body :matches(BinaryExpression[right.value='Enter'], SwitchCase[test.value='Enter']), " +
        "Program:not(:has([property.name='isComposing'])) JSXAttribute[name.name='aria-modal']", // a form in it submits on Enter
      "Check isComposing too. In Korean, Japanese or Chinese text, Enter can end a composition and must not do more.",
    ),
    "letters-of-all-languages": forbid(
      "Literal[regex.pattern=/가-힣/], CallExpression[callee.property.name=/^replace/] > Literal[regex.pattern=/\\[\\^[^\\]]*A-Za-z/]",
      "Use \\p{L}, \\p{M} and \\p{N} with the u flag. This list of letters loses or refuses names such as Größe, 顧客 or заказ.",
    ),
    "no-default-over-option": forbid(
      ":function:has(SpreadElement > Identifier[name=/DEFAULT/]) Property > MemberExpression.value[object.name=/DEFAULT/]",
      "Read it from the merged options. The default alone ignores what the caller asked for.",
    ),
    "limits-are-chosen": forbid(
      "CallExpression[callee.name='importFromJSON'][arguments.length=1]",
      "Say whether the limits apply. What the app stored itself must open whatever its size: { limitSize: false }.",
    ),
    "forget-closed-database": forbid(
      "Program:not(:has(AssignmentExpression[left.property.name='onclose'])) AssignmentExpression[left.property.name='onupgradeneeded']",
      "Set onclose and open the database again after it. A browser can close it at any time, and then each later call fails.",
    ),
    "no-guess-as-fact": forbid(
      "ForOfStatement[right.property.name='relations']",
      "Decide what happens to guessed relations: dropSettledGuesses() and isGuess(). Whoever reads the file cannot tell a guess from a real key.",
    ),
    "no-name-from-count": forbid(
      "TemplateLiteral BinaryExpression[operator='+'][left.property.name='length'][right.value=1]",
      "Look for a name that is free. After a table is deleted, the count leads to one that is still there.",
    ),
  },
};
