// Rules of this server. Each one stands for a kind of mistake that a type cannot show.
// Its message says what to do instead, so read that before you switch a rule off.

/**
 * A rule that reports each part of the code that a selector finds. no-restricted-syntax does the
 * same, but there all laws share one name, and a later block of the config drops the earlier laws.
 */
const forbid = (selector, message) => ({
  meta: { type: "problem", schema: [] },
  create: (context) => ({ [selector]: (node) => context.report({ node, message }) }),
});

const CHANGES_SOMETHING = "[callee.object.name=/app$/i][callee.property.name=/^(post|put|patch|delete)$/]";
const SECRET_NAME = "/(hash|token|secret|digest|signature)$/i";

const calledFunction = (node) => (node.callee.type === "Identifier" ? node.callee.name : undefined);
const isFetch = (node) =>
  node?.type === "AwaitExpression" && node.argument.type === "CallExpression" && calledFunction(node.argument) === "fetch";

/** A transaction that reads first and writes later can fail or overwrite when another writer is quicker. */
const immediateTransaction = {
  meta: { type: "problem", schema: [] },
  create(context) {
    const message = "Call .immediate() on it. A plain call takes the write lock only at the first write, so another writer can come between.";
    return {
      "VariableDeclarator[id.type='Identifier'] > CallExpression.init[callee.property.name='transaction']"(node) {
        for (const variable of context.sourceCode.getDeclaredVariables(node.parent)) {
          for (const { identifier, init } of variable.references) {
            const { parent } = identifier;
            const isImmediate = parent.type === "MemberExpression" && ["immediate", "exclusive"].includes(parent.property.name);
            if (!init && !isImmediate) context.report({ node: identifier, message });
          }
        }
      },
      "CallExpression[callee.type='CallExpression'][callee.callee.property.name='transaction']": (node) =>
        context.report({ node, message }),
    };
  },
};

/** One request that holds the thread keeps all others waiting. */
const noBlockingInRequest = {
  meta: { type: "problem", schema: [] },
  create(context) {
    const calls = [];
    const functions = [];
    const enter = (node) => functions.push(node);
    const leave = () => functions.pop();
    const nameOf = (node) => node.id?.name ?? (node.parent.type === "VariableDeclarator" ? node.parent.id.name : undefined);
    const takesRequest = (node) => node.params.some((param) => /^_?(req|request|reply)$/.test(param.name ?? ""));
    return {
      ":function": enter,
      ":function:exit": leave,
      CallExpression(node) {
        const name = calledFunction(node) ?? node.callee.property?.name;
        if (name) calls.push({ node, name, within: functions.map(nameOf), inRequest: functions.some(takesRequest) });
      },
      "Program:exit"() {
        const blocking = new Set();
        const isBlocking = ({ name }) => name.endsWith("Sync") || blocking.has(name);
        // A function that calls a blocking one blocks too, so look again until no name is new.
        for (let before = -1; before !== blocking.size; ) {
          before = blocking.size;
          for (const call of calls) if (isBlocking(call) && call.within.at(-1)) blocking.add(call.within.at(-1));
        }
        for (const call of calls) {
          if (!call.inRequest || !isBlocking(call)) continue;
          context.report({
            node: call.node,
            message: `${call.name}() holds the only thread, so every other request waits. Use the asynchronous form and limit how many run at once.`,
          });
        }
      },
    };
  },
};

/** A response that nobody reads keeps its connection. */
const readOrCancelBody = {
  meta: { type: "problem", schema: [] },
  create(context) {
    const responses = new Set();
    const remember = (name, value) => isFetch(value) && responses.add(name);
    const uses = (branch, name) =>
      new RegExp(`\\b${name}\\b(\\)?\\??\\.(body|json|text|arrayBuffer|bytes)\\b|\\s*[,)])`).test(context.sourceCode.getText(branch));
    const report = (node, name) =>
      context.report({ node, message: `Read or cancel the body in this branch: await ${name}.body?.cancel(). An unread body keeps the connection.` });
    return {
      VariableDeclarator: (node) => remember(node.id.name, node.init),
      AssignmentExpression: (node) => remember(node.left.name, node.right),
      "IfStatement:exit"(node) {
        const { test, consequent, alternate } = node;
        const asked = /\b(\w+)\.(ok|status)\b/.exec(context.sourceCode.getText(test));
        if (!asked || !responses.has(asked[1])) return;
        const name = asked[1];
        if (!uses(consequent, name)) report(consequent, name);
        const goesOnWhenBad = test.type === "MemberExpression";
        if (alternate ? alternate.type !== "IfStatement" && !uses(alternate, name) : goesOnWhenBad) report(alternate ?? node, name);
      },
    };
  },
};

/** What another server says about its error can hold names, addresses and keys of that server. */
const noForeignError = {
  meta: { type: "problem", schema: [] },
  create: (context) => ({
    "CallExpression[callee.property.name='code'] > MemberExpression[object.type='Identifier'][property.name='status']"(node) {
      const { name } = node.object;
      const isTested = context.sourceCode.getAncestors(node).some(({ type, body }) =>
        type === "BlockStatement" && body.some((statement) => statement.type === "IfStatement" && context.sourceCode.getText(statement.test) === `!${name}.ok`));
      if (!isTested) context.report({ node, message: `Answer an error with a text and a status of your own first: if (!${name}.ok). What the other server says is not meant for the browser.` });
    },
  }),
};

export default {
  rules: {
    "immediate-transaction": immediateTransaction,
    "no-blocking-in-request": noBlockingInRequest,
    "read-or-cancel-body": readOrCancelBody,
    "no-foreign-error": noForeignError,

    "no-once-for-signals": forbid(
      "CallExpression[callee.object.name='process'][callee.property.name='once']",
      "Use process.on() and ignore repeats. After once() the second Ctrl+C or SIGTERM ends the process in the middle of its clean-up.",
    ),
    "no-forwarded-header": forbid(
      "Literal[value=/^(x-forwarded-.*|x-real-ip|forwarded|true-client-ip|cf-connecting-ip)$/i]",
      "Anyone can send this header. Use req.ip, req.host and req.protocol: Fastify takes the header only from a proxy that is trusted.",
    ),
    "no-raw-client-address": forbid(
      ":matches(VariableDeclarator, CallExpression[callee.property.name=/^(check|release|get|set|has|add|delete)$/]) > MemberExpression[object.name=/^_?req(uest)?$/][property.name='ip']",
      "Count by clientAddressKey(req.ip). With IPv6 one visitor has a whole /64 of addresses and can use a new one for each request.",
    ),
    "no-raw-setting": forbid(
      ":matches(LogicalExpression, BinaryExpression, UnaryExpression, VariableDeclarator, AssignmentExpression, Property, TemplateLiteral, ReturnStatement, " +
        "CallExpression[callee.name=/^(Number|String|Boolean|parseInt|parseFloat)$/]) > MemberExpression[object.object.name='process'][object.property.name='env']",
      "Read a setting through readOptionalSetting() or a parser of its own. A line in .env can be blank or have spaces, and that must mean the same everywhere.",
    ),
    "no-setting-elsewhere": forbid(
      "MemberExpression[object.object.name='process'][object.property.name='env'], VariableDeclarator[id.type='ObjectPattern'] > MemberExpression[object.name='process'][property.name='env']",
      "Read it in index.ts, where all settings are checked at the start, and pass it on as an option.",
    ),
    "no-public-file": forbid(
      "CallExpression[callee.name=/^(mkdir|writeFile|appendFile|open|createWriteStream)(Sync)?$/]:not(:has(Property[key.name='mode']))",
      "Say who may read it: { mode: 0o700 } for a folder, 0o600 for a file. Without that, every user of the machine can.",
    ),
    "no-spread-body": forbid(
      "SpreadElement > :matches(Identifier[name=/^(raw|parsed)?body$/i], MemberExpression[property.name='body'], TSAsExpression[expression.property.name='body'])",
      "Copy the fields you know, one by one. The body comes from outside and can have any field.",
    ),
    "no-foreign-content-type": forbid(
      "CallExpression[callee.property.name='header'][arguments.0.value=/^content-type$/i]:not([arguments.1.type='Literal']), " +
        "CallExpression[callee.property.name='type'][arguments.length=1]:not([arguments.0.type='Literal'])",
      "Write the content type out. One that another server chose, such as text/html, would run as a page of this app.",
    ),
    "no-fixed-redirect": forbid(
      "CallExpression[callee.property.name='redirect'] > Literal",
      "Build the target from the base URL of the app. It can be served below a path, and then this address is outside of it.",
    ),
    "no-trusted-json": forbid(
      ":matches(TSAsExpression[expression.type='AwaitExpression'], TSAsExpression[expression.callee.object.name='JSON'], VariableDeclarator[init.type='AwaitExpression'], VariableDeclarator[init.callee.object.name='JSON'])" +
        ":has(CallExpression[callee.property.name=/^(json|parse)$/])" +
        ":matches(:has(TSTypeReference), :has(TSPropertySignature > TSTypeAnnotation > :not(TSUnknownKeyword)))",
      "Claim nothing about it: give each field the type unknown, and check it before you use it. Another program wrote it.",
    ),
    "no-unbounded-body": forbid(
      ":function:not([id.name=/^readBounded/]) > BlockStatement AwaitExpression > CallExpression[arguments.length=0][callee.property.name=/^(json|text|arrayBuffer|blob|bytes)$/]",
      "Use readBoundedResponseText(). An answer without an end would fill the memory.",
    ),
    "no-plain-secret-comparison": forbid(
      `BinaryExpression[operator=/^[!=]==?$/][left.name=${SECRET_NAME}][right.name=${SECRET_NAME}]`,
      "Use timingSafeEqual() on hashes of both. A plain comparison takes longer the more characters are right.",
    ),
    "no-length-check-of-secret": forbid(
      ":function:has(CallExpression[callee.name='timingSafeEqual']):has(BinaryExpression > MemberExpression[property.name='length'])",
      "Compare hashes, which all have one length. A check of the length first tells how long the secret is.",
    ),
    "no-literal-salt": forbid(
      "CallExpression[callee.name=/^(scrypt|pbkdf2)(Sync)?$/] > Literal:nth-child(2)",
      "Take the salt from randomBytes(). With a fixed one, a table made once works against every installation.",
    ),
    "origin-check-on-changes": forbid(
      `CallExpression${CHANGES_SOMETHING}:not(:has(CallExpression[callee.name=/^(sameOriginOnly|ensureSameOriginRequest)$/]))`,
      "Put sameOriginOnly() into onRequest. Without it any web page can send this request with the cookies of a visitor.",
    ),
    "origin-check-first": forbid(
      "Property[key.name='onRequest'] > ArrayExpression > Identifier[name=/Only$/] ~ CallExpression[callee.name='sameOriginOnly']",
      "Put sameOriginOnly() before the checks of the user. Other pages can otherwise tell from the answer who is logged in.",
    ),
    "limit-on-costly-routes": forbid(
      "CallExpression[callee.object.name=/app$/i][callee.property.name=/^(get|post|put|patch|delete)$/]:has(CallExpression[callee.name='fetch']):not(:has(Property[key.name=/^(onRequest|config)$/] Identifier[name=/limit/i]))",
      "Put a rate limit into onRequest or config. Each request to this route costs time or money at another server.",
    ),
    "no-store-in-upstream-try": forbid(
      "TryStatement > BlockStatement.block:has(CallExpression[callee.name='fetch']) CallExpression:matches([callee.object.property.name=/Store$/], [callee.object.name=/^(db|store)$/])",
      "Do the work on the database after the try. In here, its errors are answered as errors of the other server.",
    ),
    "no-upstream-error-in-log": forbid(
      "TryStatement:has(CallExpression[callee.name=/^(fetch|readBoundedResponseText)$/]) > CatchClause " +
        "CallExpression[callee.object.property.name='log'] Property[key.name='err']",
      "Log describeFetchError(err). The message of such an error can repeat the address or a header, with the key in it.",
    ),
    "no-url-prefix-check": forbid(
      "CallExpression[callee.property.name='startsWith'][arguments.0.value=/^https?:.{2}/]",
      "Take the address apart with new URL() and check .protocol. Text with the right start can still have a user name, a query or no host.",
    ),
    "no-url-without-protocol": forbid(
      ":function:has(:not(MemberExpression[property.name='origin']) > NewExpression[callee.name='URL'][arguments.length=1]):not(:has([name='protocol']))",
      "Check .protocol too. user:password@host is a valid URL, with user: as its protocol and the password in its path.",
    ),
    "letters-of-all-languages": forbid(
      "Literal[regex.pattern=/가-힣/], CallExpression[callee.property.name=/^replace/] > Literal[regex.pattern=/\\[\\^[^\\]]*A-Za-z/]",
      "Use \\p{L}, \\p{M} and \\p{N} with the u flag. This list of letters loses or refuses names such as Größe, 顧客 or заказ.",
    ),
    "close-database-on-failure": forbid(
      "VariableDeclaration:has(NewExpression[callee.name='Database']) + :not(TryStatement)",
      "Start a try right after the database is open and close it in the catch. Otherwise a failed start keeps the file and its lock.",
    ),
  },
};
