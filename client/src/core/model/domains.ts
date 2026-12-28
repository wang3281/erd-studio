import type { Entity } from "./types";

/**
 * Business-domain grouping for tables.
 *
 * DDL carries no domain information, so a domain is resolved in this order:
 *   1. `entity.domain`, set by a person in the editor
 *   2. a keyword in the table name, then in the table comment
 *   3. a name prefix shared by two or more otherwise unmatched tables
 *   4. "기타"
 */

export const MAX_DOMAIN_LENGTH = 40;

export interface Domain {
  /** Stable key, also used in shared URLs. Presets use a short slug, others their label. */
  key: string;
  label: string;
  color: { dark: string; light: string };
}

interface DomainPreset extends Domain {
  names: readonly string[];
  comments: readonly string[];
}

const PRESETS: readonly DomainPreset[] = [
  {
    key: "member",
    label: "인증/회원",
    color: { dark: "#A78BFA", light: "#7C3AED" },
    names: [
      "user", "member", "customer", "account", "auth", "role", "permission", "profile", "address",
      "organization", "tenant", "team", "login", "credential", "session", "identity", "grade",
    ],
    comments: ["회원", "사용자", "고객", "인증", "권한", "계정", "로그인"],
  },
  {
    key: "order",
    label: "주문/결제",
    color: { dark: "#38BDF8", light: "#0369A1" },
    names: [
      "order", "payment", "pay", "refund", "cart", "basket", "checkout", "invoice", "billing",
      "subscription", "transaction", "receipt", "purchase",
    ],
    comments: ["주문", "결제", "환불", "장바구니", "구독", "청구", "구매"],
  },
  {
    key: "product",
    label: "상품/재고",
    color: { dark: "#F472B6", light: "#BE185D" },
    names: [
      "product", "goods", "sku", "inventory", "stock", "category", "catalog", "price", "warehouse",
      "brand", "coupon", "promotion", "discount", "variant",
    ],
    comments: ["상품", "재고", "카테고리", "창고", "쿠폰", "프로모션", "할인"],
  },
  {
    key: "delivery",
    label: "배송/정산",
    color: { dark: "#FB923C", light: "#C2410C" },
    names: [
      "shipment", "shipping", "delivery", "carrier", "courier", "tracking", "settlement", "payout",
      "logistics", "fulfillment",
    ],
    comments: ["배송", "정산", "운송", "택배", "물류"],
  },
  {
    key: "system",
    label: "시스템/운영",
    color: { dark: "#94A3B8", light: "#475569" },
    names: [
      "audit", "webhook", "log", "event", "job", "queue", "config", "setting", "notification",
      "migration", "batch",
    ],
    comments: ["감사", "로그", "알림", "설정", "배치"],
  },
];

const OTHER_DOMAIN: Domain = {
  key: "etc",
  label: "기타",
  color: { dark: "#8B949E", light: "#57606A" },
};

/** Colors for custom and prefix domains; assigned by label hash so they stay stable. */
const EXTRA_COLORS: ReadonlyArray<Domain["color"]> = [
  { dark: "#4ADE80", light: "#15803D" },
  { dark: "#FACC15", light: "#A16207" },
  { dark: "#2DD4BF", light: "#0F766E" },
  { dark: "#F87171", light: "#B91C1C" },
  { dark: "#818CF8", light: "#4338CA" },
  { dark: "#E879F9", light: "#A21CAF" },
];

/** Words that describe an actor rather than the subject: `user_orders` is about orders. */
const ACTOR_NAMES = new Set(["user", "member", "customer", "account"]);
/** Table-name decorations that never identify a domain. */
const PREFIX_NOISE = new Set(["tb", "tbl", "t", "m", "tm", "th", "mst", "map", "rel", "dim", "fact"]);

function singularize(token: string): string {
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && /(?:ss|x|ch|sh)es$/.test(token)) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss") && !token.endsWith("us")) {
    return token.slice(0, -1);
  }
  return token;
}

export function tokenizeName(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map(singularize);
}

function presetByName(tokens: string[]): DomainPreset | null {
  let actor: DomainPreset | null = null;
  let weak: DomainPreset | null = null;
  for (const token of tokens) {
    const preset = PRESETS.find((candidate) => candidate.names.includes(token));
    if (!preset) continue;
    if (preset.key === "system" && tokens[0] !== token) {
      // `order_status_logs` stays with orders; `audit_events` is system.
      weak ??= preset;
      continue;
    }
    if (ACTOR_NAMES.has(token)) {
      actor ??= preset;
      continue;
    }
    return preset;
  }
  return actor ?? weak;
}

function presetByComment(comment: string | undefined): DomainPreset | null {
  if (!comment) return null;
  return PRESETS.find((preset) => preset.comments.some((word) => comment.includes(word))) ?? null;
}

function hashLabel(label: string): number {
  let hash = 0;
  for (const ch of label) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return hash;
}

function toDomain(preset: DomainPreset): Domain {
  return { key: preset.key, label: preset.label, color: preset.color };
}

/** Resolve a label typed by a person: known labels and keys map to the preset. */
export function domainFromLabel(rawLabel: string): Domain {
  const label = rawLabel.trim().slice(0, MAX_DOMAIN_LENGTH);
  if (!label || label === OTHER_DOMAIN.label || label === OTHER_DOMAIN.key) return OTHER_DOMAIN;
  const preset = PRESETS.find((candidate) => candidate.label === label || candidate.key === label);
  if (preset) return toDomain(preset);
  return { key: label, label, color: EXTRA_COLORS[hashLabel(label) % EXTRA_COLORS.length] };
}

export const DOMAIN_SUGGESTIONS: readonly string[] = PRESETS.map((preset) => preset.label);

/** All that the domain of a table depends on. */
type NamedTable = Pick<Entity, "id" | "name" | "comment" | "domain">;

/** What a table says about its domain by itself. A prefix only counts if other tables share it. */
type OwnDomain = { domain: Domain } | { prefix: string };

/** By the table object: an edit replaces only the tables it changes. */
const ownDomains = new WeakMap<NamedTable, OwnDomain>();

function getOwnDomain(entity: NamedTable): OwnDomain {
  let own = ownDomains.get(entity);
  if (!own) {
    own = readOwnDomain(entity);
    ownDomains.set(entity, own);
  }
  return own;
}

function readOwnDomain(entity: NamedTable): OwnDomain {
  if (entity.domain?.trim()) return { domain: domainFromLabel(entity.domain) };
  const tokens = tokenizeName(entity.name);
  const preset = presetByName(tokens) ?? presetByComment(entity.comment);
  if (preset) return { domain: toDomain(preset) };
  return { prefix: tokens.find((token) => !PREFIX_NOISE.has(token)) ?? "" };
}

/** Map every entity id to its domain. */
export function resolveDomains(entities: readonly NamedTable[]): Map<string, Domain> {
  const resolved = new Map<string, Domain>();
  const unmatched: Array<{ id: string; prefix: string }> = [];

  for (const entity of entities) {
    const own = getOwnDomain(entity);
    if ("domain" in own) resolved.set(entity.id, own.domain);
    else unmatched.push({ id: entity.id, prefix: own.prefix });
  }

  const prefixCounts = new Map<string, number>();
  for (const { prefix } of unmatched) {
    if (prefix) prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
  }
  for (const { id, prefix } of unmatched) {
    resolved.set(id, (prefixCounts.get(prefix) ?? 0) >= 2 ? domainFromLabel(prefix) : OTHER_DOMAIN);
  }
  return resolved;
}

export interface DomainGroup {
  domain: Domain;
  entities: Entity[];
}

/** Group entities by domain: presets first, then custom domains by label, then "기타". */
export function groupByDomain(
  entities: readonly Entity[],
  domains: ReadonlyMap<string, Domain> = resolveDomains(entities),
): DomainGroup[] {
  const groups = new Map<string, DomainGroup>();
  for (const entity of entities) {
    const domain = domains.get(entity.id) ?? OTHER_DOMAIN;
    const group = groups.get(domain.key);
    if (group) group.entities.push(entity);
    else groups.set(domain.key, { domain, entities: [entity] });
  }
  const rank = (key: string) => {
    if (key === OTHER_DOMAIN.key) return PRESETS.length + 1;
    const index = PRESETS.findIndex((preset) => preset.key === key);
    return index === -1 ? PRESETS.length : index;
  };
  return [...groups.values()].sort(
    (a, b) => rank(a.domain.key) - rank(b.domain.key) || a.domain.label.localeCompare(b.domain.label),
  );
}
