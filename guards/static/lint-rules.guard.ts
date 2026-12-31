import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

/** For each rule of a package: code that it must report, and the way out that its message names, which it must not report. */
type Examples = Record<string, { bad: string[]; good: string[] }>;

const SERVER: Examples = {
  "immediate-transaction": {
    bad: ["const save = db.transaction(() => 1); function put() { return save(2); }", "db.transaction(() => 1)();", "const save = db.transaction(() => 1); save.deferred();"],
    good: ["const save = db.transaction(() => 1); function put() { return save.immediate(2); }"],
  },
  "no-blocking-in-request": {
    bad: [
      "app.get('/x', async (req, reply) => { readFileSync('a'); });",
      "function digest(p) { return scryptSync(p, salt, 32); } const equals = (a, b) => digest(a) === digest(b); app.post('/login', async (req) => { const go = () => equals(req.body, x); return go(); });",
      "function answer(request) { return crypto.pbkdf2Sync(request.body, salt, 1, 2, 'x'); }",
    ],
    good: ["const text = readFileSync('a'); function start() { return scryptSync('a', salt, 32); } app.get('/x', async (req) => { await readFile('a'); });"],
  },
  "read-or-cancel-body": {
    bad: [
      "async function f() { const res = await fetch(url); if (!res.ok) { throw new Error('no'); } return res.json(); }",
      "async function f() { let upstream; upstream = await fetch(url); if (upstream.status === 401) { log(upstream.status); return null; } return read(upstream); }",
      "async function f() { const res = await fetch(url); if (res.ok) { use(await res.json()); } else { use(null); } }",
      "async function f() { const res = await fetch(url); if (res.ok) use(await res.json()); return 1; }",
    ],
    good: [
      "async function f() { const res = await fetch(url); if (!res.ok) { await res.body?.cancel(); throw new Error('no'); } return res.json(); }",
      "async function f() { const res = await fetch(url); if (res.ok) { use(await res.json()); } else { drop(res); } }",
      "function f(result) { if (!result.ok) { return result.error; } return result.value; }",
    ],
  },
  "no-once-for-signals": { bad: ["process.once('SIGTERM', stop);", "process.once(signal, () => {});"], good: ["process.on('SIGTERM', stop); socket.once('end', stop);"] },
  "no-forwarded-header": { bad: ["req.headers['X-Forwarded-Host'];", "req.headers['x-real-ip'];"], good: ["req.host; req.headers['accept'];"] },
  "no-raw-setting": {
    bad: [
      "const a = process.env.A;", "const a = process.env.A ?? 'x';", "const a = process.env.A || undefined;", "const a = Number(process.env.A);", "run({ a: process.env.A });", "if (!process.env.A) stop();",
      "const a = process.env.A === '1';", "const a = `${process.env.A}`;",
    ],
    good: ["const a = readOptionalSetting(process.env.A) ?? 'x';", "const a = Number(readOptionalSetting(process.env.A) ?? 1);", "check(process.env);"],
  },
  "no-setting-elsewhere": { bad: ["const a = process.env.A;", "const { A } = process.env;", "read(process.env['A']);"], good: ["start(process.env); const a = options.a;"] },
  "no-public-file": {
    bad: ["mkdirSync(dir, { recursive: true });", "await writeFile(path, text);", "createWriteStream(path);"],
    good: ["mkdirSync(dir, { recursive: true, mode: 0o700 });", "await writeFile(path, text, { mode: 0o600 });"],
  },
  "no-spread-body": { bad: ["send({ ...body, model });", "send({ ...req.body });", "send({ ...rawBody });", "send({ ...(req.body as object) });"], good: ["send({ messages: body.messages, model });"] },
  "no-foreign-content-type": {
    bad: ["reply.header('content-type', type);", "reply.header('Content-Type', upstream.headers.get('content-type'));", "reply.type(upstream.type);"],
    good: ["reply.header('content-type', 'text/plain'); reply.type('application/json; charset=utf-8'); reply.header('etag', tag);"],
  },
  "no-fixed-redirect": { bad: ["reply.redirect('/');", "reply.redirect('/login', 303);"], good: ["reply.redirect(startPage(appBaseUrl));"] },
  "no-trusted-json": {
    bad: [
      "const user = (await res.json()) as User;", "const user = (await res.json().catch(() => null)) as User | null;", "const x = JSON.parse(text) as { id: string };", "const x: User = JSON.parse(text);", "const x: User = await res.json();",
      "const list = (await res.json()) as User[];",
    ],
    good: ["const user = (await res.json()) as unknown;", "const user: unknown = await res.json();", "const x = JSON.parse(text) as { id?: unknown } | null;"],
  },
  "no-unbounded-body": {
    bad: ["async function f() { return await res.text(); }", "app.get('/', async () => { const x = await res.json(); });"],
    good: ["async function readBoundedText(res) { return await res.text(); }", "async function f() { return await readBoundedResponseText(res, 1000); }"],
  },
  "no-plain-secret-comparison": {
    bad: ["if (tokenHash === savedHash) go();", "if (queryStateHash !== cookieStateHash) stop();"],
    good: ["if (timingSafeEqual(tokenHash, savedHash)) go();", "if (role === savedRole) go();", "if (typeof token === 'string') go();"],
  },
  "no-length-check-of-secret": {
    bad: ["function same(a, b) { if (a.length !== b.length) return false; return timingSafeEqual(a, b); }"],
    good: ["function same(a, b) { return timingSafeEqual(digest(a), digest(b)); }"],
  },
  "no-literal-salt": { bad: ["scryptSync(password, 'salt', 32);", "pbkdf2(password, 'salt', 1000, 32, 'sha256', done);"], good: ["scryptSync(password, randomBytes(16), 32);", "scryptSync(password, salt, 32);"] },
  "origin-check-on-changes": {
    bad: ["app.post('/login', handler);", "app.delete('/projects/:name', { onRequest: [editorsOnly] }, handler);", "aiApp.post('/ai', { bodyLimit: 1 }, handler);"],
    good: ["app.put('/projects/:name', { onRequest: [sameOriginOnly(url), editorsOnly] }, handler); app.get('/projects', handler);"],
  },
  "origin-check-first": { bad: ["app.post('/ai', { onRequest: [limitRate, aiUsersOnly, sameOriginOnly(url)] }, handler);"], good: ["app.post('/ai', { onRequest: [limitRate, sameOriginOnly(url), aiUsersOnly] }, handler);"] },
  "limit-on-costly-routes": {
    bad: ["app.post('/ask', { onRequest: [usersOnly] }, async (req, reply) => { const answer = await fetch(url); return answer.status; });", "loginApp.get('/callback', async () => { await fetch(url); });"],
    good: ["app.post('/ask', { onRequest: [limitRate, usersOnly] }, async (req, reply) => { await fetch(url); });", "loginApp.get('/callback', { config: { rateLimit: perMinute } }, async () => { await fetch(url); });", "app.get('/projects', async () => store.list());"],
  },
  "no-raw-client-address": {
    bad: ["const address = req.ip; attempts.check(address);", "app.get('/x', async (req) => { if (!limiter.check(req.ip)) return; });"],
    good: ["const address = clientAddressKey(req.ip);", "if (!limiter.check(clientAddressKey(req.ip))) stop();", "log({ remoteAddress: req.ip });"],
  },
  "no-foreign-error": {
    bad: ["async function f(reply) { const answer = await fetch(url); return reply.code(answer.status).send(await answer.text()); }"],
    good: ["async function f(reply) { const answer = await fetch(url); if (!answer.ok) { return reply.code(502).send(mine); } return reply.code(answer.status).send(await answer.text()); }"],
  },
  "no-store-in-upstream-try": {
    bad: ["async function f() { try { const res = await fetch(url); options.authStore.createSession(await res.json()); } catch { reply.code(502); } }"],
    good: ["async function f() { let user; try { user = await fetch(url); } catch { return reply.code(502); } options.authStore.createSession(user); }"],
  },
  "no-upstream-error-in-log": {
    bad: ["async function f() { try { await fetch(url); } catch (err) { app.log.error({ err }, 'no answer'); } }"],
    good: ["async function f() { try { await fetch(url); } catch (err) { app.log.error({ reason: describeFetchError(err) }, 'no answer'); } }", "function g() { try { start(); } catch (err) { app.log.error({ err }, 'no start'); } }"],
  },
  "no-url-prefix-check": { bad: ["if (!url.startsWith('https://')) stop();", "if (url?.startsWith('http://localhost')) go();"], good: ["if (new URL(url).protocol !== 'https:') stop();"] },
  "no-url-without-protocol": {
    bad: ["function f(text) { const url = new URL(text); url.password = ''; return url.href; }"],
    good: ["function f(text) { const url = new URL(text); if (url.protocol !== 'https:') return null; return url.href; }", "function g(text) { return new URL(text).origin; }", "function h() { return new URL('../x', import.meta.url); }"],
  },
  "letters-of-all-languages": {
    bad: ["const NAME = /^[\\w가-힣 -]{1,120}$/u;", "const id = name.replace(/[^A-Za-z0-9_]/g, '_');"],
    good: ["const NAME = /^[\\p{L}\\p{M}\\p{N}_ -]{1,120}$/u;", "const id = name.replace(/[^\\p{L}\\p{N}_]/gu, '_');", "const isPlain = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);"],
  },
  "close-database-on-failure": {
    bad: ["function open() { const db = new Database(path); db.pragma('x'); return db; }"],
    good: ["function open() { const db = new Database(path, { timeout: 1 }); try { db.pragma('x'); } catch (err) { db.close(); throw err; } return db; }"],
  },
};

const CLIENT: Examples = {
  "label-has-visible-text": {
    bad: [
      '<button aria-label="Unlock for editing">Read only</button>', '<button aria-label="Switch to read-only mode"><svg><path /></svg>{label}</button>', "<label aria-label={`Merge ${name}`}>Replace</label>",
      '<a aria-label="Code"><span>Source</span> code</a>',
    ],
    good: [
      '<button aria-label="Read only: unlock for editing">Read only</button>', "<button aria-label={`${label}: switch to read-only mode`}><span aria-hidden>x</span>{label}</button>",
      '<button aria-label="Close">x</button>', '<button aria-label="Close"><Icon /></button>', '<div aria-label="Zoom">Text</div>', "<button>Save</button>",
    ],
  },
  "symbol-by-type": {
    bad: ["if (token.value === '(') depth++;", "if (first.type === 'SYMBOL') go(); else if (depth === 0 && second.value !== ',') stop();", "if (token.type === 'WORD') go(); if (token.value === ')') depth--;"],
    good: ["if (token.type === 'SYMBOL' && token.value === '(') depth++;", "if (token?.type === 'SYMBOL') { if (token.value === ',') go(); }", "function f(token) { if (token.type !== 'SYMBOL') return false; return token.value === ')'; }", "if (token.value === 'KEY') go();"],
  },
  "no-silent-stop": {
    bad: ["async function f() { const blob = await draw(); if (!blob) return; save(blob); }", "const f = async () => { const blob = await draw(); go(); if (!blob) { return; } };"],
    good: ["async function f() { const blob = await draw(); if (!blob) { notify('Too large'); return; } save(blob); }", "async function f() { const blob = await draw(); if (!mounted) return; save(blob); }"],
  },
  "no-swallowed-answer": {
    bad: ["async function f() { if (!res.ok) throw e; const data = (await res.json().catch(() => null)) as A | null; const stamp = typeof data?.stamp === 'string' ? data.stamp : ''; save(stamp); }", "async function f() { const data = await res.json().catch(() => ({})); return data.items; }"],
    good: ["async function f() { const data = await res.json(); return data.items; }", "async function f() { const data = await res.json().catch(() => null); if (!data) throw e; }", "async function f() { const data = await res.json().catch(() => null); return { ok: data?.ok === true }; }", "async function f() { if (res.status === 409) { const data = await res.json().catch(() => null); throw new Conflict(data?.error); } }"],
  },
  "no-joined-key": {
    bad: ["map.get(`${a}|${b}`);", "seen.add(`${rel.source}:${rel.target}`);", "function pairKey(a, b) { return `${a}:${b}->${c}`; }", "const columnRef = (a, b) => `${a}.${b}`;", "edges.push(`${a}->${b}`); const [from, to] = edge.split('->');"],
    good: ["map.get(JSON.stringify([a, b]));", "used.has(`${base}_${number}`);", "map.get(`table:${id}`);", "const [name, type] = text.split(':');", "const text = `${a}.${b}`;", "function addKey(a, b) { warn(`${a}.${b} has no key`); }", "function draftKey() { return `draft-${Date.now()}-${Math.random()}`; }"],
  },
  "no-list-as-arguments": {
    bad: ["list.push(...others);", "Math.max(...list.map((item) => item.width));", "warnings.unshift(...more);"],
    good: ["for (const item of others) list.push(item);", "list = [...list, ...others];", "Math.max(a, b);"],
  },
  "no-split-to-count": { bad: ["const line = text.slice(0, at).split('\\n').length;"], good: ["const parts = text.split('\\n');"] },
  "no-search-by-name": {
    bad: ["schema.entities.find((entity) => entity.name === name);", "entity.columns.findIndex((column) => normName(column.name) === key);"],
    good: ["byName.get(name);", "schema.entities.find((entity) => entity.id === id);"],
  },
  "sql-words-in-any-case": {
    bad: ["/^COPY[ \\t]/m.test(sql);", "const NEXT = /--|^COPY[ \\t]/gm;", "text.startsWith('COPY');", "/^(INT|TEXT)$/.exec(token.value);"],
    good: ["/^COPY[ \\t]/im.test(sql);", "/^(INT|TEXT)$/.test(upper);", "/^(HASH|TYPE)$/.test(wordAt(2));", "upperText.startsWith('COPY');", "/[A-Z]/.test(text);"],
  },
  "no-greedy-brackets": { bad: ["/^nextval\\s*\\(.*\\)$/i.test(text);", "/\\(.+\\)/.exec(text);"], good: ["/^nextval\\s*\\([^()]*\\)$/i.test(text);"] },
  "no-fixed-line": { bad: ["addWarning(state, 0, 'x');"], good: ["addWarning(state, token.position, 'x');"] },
  "no-id-in-message": {
    bad: ["warnings.push(`Skipped ${relation.sourceEntityId}`);", "diff.warnings.push(`Skipped ${relation.id}`);", "throw new Error(`No table ${entity.id}`);", "list.push({ message: `No ${entity.id}` });"],
    good: ["warnings.push(`Skipped ${entity.name}`);", "keys.push(`${relation.id}`);", "setAttribute('id', `row-${entity.id}`);"],
  },
  "no-trusted-json": {
    bad: ["const info = (await res.json().catch(() => null)) as Partial<Info> | null;", "const schema = JSON.parse(text) as Schema;"],
    good: ["const info = (await res.json()) as { name?: unknown } | null;", "const schema = JSON.parse(text) as unknown;"],
  },
  "no-cast-in-check": {
    bad: ["function validateSchema(value: unknown) { const { x } = value as Partial<Point>; return typeof x; }", "const isPoint = (value: unknown) => { const p = value as Point; return p.x > 0; };"],
    good: ["function validateSchema(value: unknown) { const { x } = value as Record<string, unknown>; return typeof x; }", "function isEqual(a: object, b: object) { const [left, right] = [a, b].map(clean) as Record<string, unknown>[]; return left.x === right.x; }", "function isKind(value: unknown) { return KINDS.has(value as Kind); }", "function isKind(value: unknown) { return (KINDS as readonly unknown[]).includes(value); }", "function draw(value: unknown) { const p = value as Point; }"],
  },
  "no-bare-event": { bad: ["window.dispatchEvent(new Event('auth-fail'));"], good: ["window.dispatchEvent(new CustomEvent('auth-fail', { detail: { scope } }));"] },
  "no-async-event-property": {
    bad: ["input.onchange = async () => { const text = await file.text(); load(text); };", "worker.onmessage = async function (event) { await go(event); };"],
    good: ["input.onchange = async () => { try { load(await file.text()); } catch { notify('Unreadable'); } };", "input.onchange = () => { go(); };"],
  },
  "enter-can-end-a-composition": {
    bad: ["const onKeyDown = (event) => { if (event.key === 'Enter') submit(); };", "function onKey(event) { switch (event.key) { case 'Enter': submit(); } }", "const Dialog = ({ children }) => <div role='dialog' aria-modal='true'>{children}</div>;"],
    good: ["const Dialog = ({ children }) => <div onKeyDownCapture={(event) => { if (event.nativeEvent.isComposing) event.stopPropagation(); }}><div aria-modal='true'>{children}</div></div>;", "const onKeyDown = (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) submit(); };", "const onKeyDown = (event) => { if (event.key === 'Escape') close(); };"],
  },
  "letters-of-all-languages": {
    bad: ["const NAME = /^[\\w가-힣 -]{1,120}$/u;", "const id = name.replace(/[^A-Za-z0-9_]/g, '_');"],
    good: ["const NAME = /^[\\p{L}\\p{M}\\p{N}_ -]{1,120}$/u;", "const id = name.replace(/[^\\p{L}\\p{N}_]/gu, '_');", "const isPlain = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);"],
  },
  "no-default-over-option": {
    bad: ["function f(tables, options) { if (tables.length === 1) return { x: DEFAULTS.padding }; const opts = { ...DEFAULTS, ...options }; return { x: opts.padding }; }"],
    good: ["function f(tables, options) { const opts = { ...DEFAULTS, ...options }; return { x: opts.padding }; }", "const createRow = () => ({ top: DEFAULTS.top });"],
  },
  "limits-are-chosen": { bad: ["const { schema } = importFromJSON(record.json);"], good: ["importFromJSON(record.json, { limitSize: false });"] },
  "forget-closed-database": {
    bad: ["let db; function open() { return db ??= new Promise((resolve) => { const request = indexedDB.open('drafts', 1); request.onupgradeneeded = () => create(request.result); request.onsuccess = () => resolve(request.result); }); }"],
    good: ["let db; function open() { return db ??= new Promise((resolve) => { const request = indexedDB.open('drafts', 1); request.onupgradeneeded = () => create(request.result); request.onsuccess = () => { request.result.onclose = () => { db = null; }; resolve(request.result); }; }); }"],
  },
  "no-guess-as-fact": { bad: ["for (const relation of schema.relations) lines.push(write(relation));"], good: ["for (const relation of dropSettledGuesses(schema.relations)) lines.push(write(relation));"] },
  "no-name-from-count": { bad: ["create({ name: `table_${entities.length + 1}` });"], good: ["create({ name: findFreeName(entities) });", "const text = `${entities.length} tables`;"] },
};

interface LintMessage { ruleId: string | null; fatal?: boolean; message: string }

/** The rules as the package itself loads them, with its own linter and parser. */
async function loadPackage(name: "client" | "server") {
  const own = createRequire(new URL(`../../${name}/package.json`, import.meta.url));
  const { Linter } = own("eslint") as { Linter: new () => { verify(code: string, config: unknown, file: string): LintMessage[] } };
  const { parser } = own("typescript-eslint") as { parser: unknown };
  const path = own.resolve("./eslint-rules.js");
  const { default: plugin } = (await import(path)) as { default: { rules: Record<string, unknown> } };
  const report = (rule: string, code: string) => new Linter().verify(code, [{
    files: ["**/*.tsx"],
    languageOptions: { parser, parserOptions: { ecmaFeatures: { jsx: true } } },
    plugins: { erd: plugin },
    rules: { [`erd/${rule}`]: "error" },
  }], "example.tsx").map(({ ruleId, message }) => ruleId ?? message);
  return { rules: Object.keys(plugin.rules), report };
}

/** A rule with a slip in its selector finds nothing and nobody notices, so each one has to prove that it still sees. */
describe.each([["server", SERVER], ["client", CLIENT]] as const)("the lint rules of the %s", async (name, examples) => {
  const { rules, report } = await loadPackage(name);

  it("all have examples", () => {
    expect(Object.keys(examples).sort()).toEqual([...rules].sort());
  });

  it.each(Object.keys(examples))("%s reports each bad example and no good one", (rule) => {
    const { bad, good } = examples[rule]!;
    expect(bad.filter((code) => !report(rule, code).includes(`erd/${rule}`)), "not reported").toEqual([]);
    expect(good.filter((code) => report(rule, code).length > 0), "reported").toEqual([]);
  });
});
