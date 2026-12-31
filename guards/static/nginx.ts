/** One line or block of an nginx configuration. */
export interface Directive { name: string; args: string[]; block?: Directive[] }

export function parseNginx(text: string): Directive[] {
  const tokens = [...text.matchAll(/#.*|"((?:[^"\\]|\\.)*)"|'([^']*)'|([{};])|([^\s{};"'#]+)/g)].filter(([token]) => !token.startsWith("#"));
  let at = 0;
  const readBlock = (isInner: boolean): Directive[] => {
    const found: Directive[] = [];
    let words: string[] = [];
    while (at < tokens.length) {
      const [, double, single, sign, word] = tokens[at++]!;
      if (sign === undefined) words.push(double ?? single ?? word!);
      else if (sign === "}") {
        if (!isInner || words.length > 0) throw new Error("A } too much, or a ; is missing before it");
        return found;
      } else {
        const [name, ...args] = words;
        if (!name) throw new Error(`Nothing before ${sign}`);
        found.push(sign === "{" ? { name, args, block: readBlock(true) } : { name, args });
        words = [];
      }
    }
    if (isInner || words.length > 0) throw new Error("The end comes too early");
    return found;
  };
  return readBlock(false);
}

const childrenOf = (level: Directive | undefined, name: string) => (level?.block ?? []).filter((entry) => entry.name === name);

/** The path as nginx compares it: decoded, without a query, and with "..", "." and double slashes resolved. */
export function normalizePath(target: string): string {
  const parts: string[] = [];
  const decoded = decodeURIComponent(target.split("?")[0]!);
  for (const part of decoded.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  }
  return `/${parts.join("/")}${/\/(\.{0,2})$/.test(decoded) && parts.length > 0 ? "/" : ""}`;
}

/**
 * The block that answers for a path, from the server block inwards. The order is the one of
 * nginx: an exact name, then the longest prefix and what is nested in it, and then the first
 * regular expression, which wins over the prefix unless that has ^~.
 */
export function findLocation(level: Directive, path: string): { trail: Directive[]; isFinal: boolean } {
  const locations = childrenOf(level, "location").map((block) => ({
    block, sign: block.args.length > 1 ? block.args[0]! : "", pattern: block.args.at(-1)!,
  }));
  const exact = locations.find(({ sign, pattern }) => sign === "=" && pattern === path);
  if (exact) return { trail: [level, exact.block], isFinal: true };
  const [longest] = locations.filter(({ sign, pattern }) => (sign === "" || sign === "^~") && path.startsWith(pattern)).sort((a, b) => b.pattern.length - a.pattern.length);
  let result = { trail: [level], isFinal: false };
  if (longest) {
    const inner = findLocation(longest.block, path);
    result = { trail: [level, ...inner.trail], isFinal: inner.isFinal };
    if (inner.isFinal) return result;
  }
  if (longest?.sign !== "^~") {
    const matching = locations.find(({ sign, pattern }) => sign.startsWith("~") && new RegExp(pattern, sign === "~*" ? "i" : "").test(path));
    if (matching) return { trail: [level, ...findLocation(matching.block, path).trail], isFinal: true };
  }
  return result;
}

/** What a directive is set to for a path. A block that has the directive itself takes none of it from outside. */
export function settingsFor(trail: Directive[], name: string): string[][] {
  return trail.map((level) => childrenOf(level, name).map(({ args }) => args)).findLast((found) => found.length > 0) ?? [];
}

export function toBytes(size: string): number {
  const [, number, unit] = /^(\d+)([kmg]?)$/i.exec(size)!;
  return Number(number) * { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[unit!.toLowerCase()]!;
}
