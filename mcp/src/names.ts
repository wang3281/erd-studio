import { normName } from "../../client/src/core/merge/diff";

const MAX_SUGGESTIONS = 5;
const MAX_LISTED = 20;

/** The number of letters to change to turn one text into the other. */
function getDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length];
}

/** Completes an error about an unknown name with the ones that were probably meant. */
export function suggestNames(name: string, known: readonly string[], more: string): string {
  if (known.length === 0) return "There are none yet.";
  const wanted = normName(name);
  const similar = known
    .map((candidate) => {
      const other = normName(candidate);
      const isPart = other.includes(wanted) || wanted.includes(other);
      return { candidate, distance: isPart ? 0 : getDistance(wanted, other) };
    })
    .filter(({ distance }) => distance <= Math.max(1, Math.floor(wanted.length / 3)))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_SUGGESTIONS)
    .map(({ candidate }) => candidate);
  if (similar.length > 0) return `Similar names: ${similar.join(", ")}.`;
  return known.length <= MAX_LISTED ? `Known names: ${known.join(", ")}.` : more;
}
