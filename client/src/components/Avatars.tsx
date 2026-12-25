import type { PresenceMember } from "../core/presence/index";

const MAX_AVATARS = 4;
const COLORS = ["#38BDF8", "#A78BFA", "#F472B6", "#FB923C", "#4ADE80", "#FACC15", "#2DD4BF", "#F87171"];

/** A color per person that stays the same between visits, and differs between people shown together. */
function assignColors(ids: string[]): Map<string, string> {
  const assigned = new Map<string, string>();
  const taken = new Set<number>();
  for (const id of ids) {
    let slot = 0;
    for (const ch of id) slot = (slot * 31 + ch.charCodeAt(0)) >>> 0;
    slot %= COLORS.length;
    while (taken.has(slot) && taken.size < COLORS.length) slot = (slot + 1) % COLORS.length;
    taken.add(slot);
    assigned.set(id, COLORS[slot]);
  }
  return assigned;
}

function describe(member: PresenceMember): string {
  const name = member.name ?? "이름 없는 팀원";
  return `${name}${member.self ? " (나)" : ""} · ${member.role === "editor" ? "편집 가능" : "보기 전용"}`;
}

/** People viewing this project now. Without a shared project it is only this browser. */
export function Avatars({ members, displayName }: { members: PresenceMember[]; displayName: string }) {
  const people: PresenceMember[] = members.length > 0
    ? [...members].sort((a, b) => Number(b.self) - Number(a.self))
    : [{ id: "self", name: displayName || null, role: "editor", self: true }];
  const shown = people.slice(0, MAX_AVATARS);
  const rest = people.slice(MAX_AVATARS);
  const colors = assignColors(shown.map((member) => member.id));

  return (
    <ul className="avatars" aria-label={`현재 접속 중인 팀원 ${people.length}명`}>
      {shown.map((member) => {
        const label = members.length > 0 ? describe(member) : `${displayName || "나"} (나)`;
        return (
          <li key={member.id} title={label} style={{ backgroundColor: colors.get(member.id) }}>
            <span aria-hidden="true">{Array.from(member.name ?? (member.self ? "나" : "?"))[0].toUpperCase()}</span>
            <span className="sr-only">{label}</span>
          </li>
        );
      })}
      {rest.length > 0 && (
        <li className="avatar-more" title={rest.map(describe).join("\n")}>
          <span aria-hidden="true">+{rest.length}</span>
          <span className="sr-only">외 {rest.length}명</span>
        </li>
      )}
    </ul>
  );
}
