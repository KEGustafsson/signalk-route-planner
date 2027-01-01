import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { Session } from "../oracle/contract";
import type { RiskCost } from "../search/fallback";
import { costShortcut, verdictWeight } from "../search/fallback";
import type { Narrow } from "../search/narrow";
import { narrowJoins, narrowPerMetre } from "../search/narrow";
import type { PassRule } from "../search/passes";
import type { Preferred } from "../search/prefer";
import { offShare } from "../search/prefer";
import type { Priced } from "../search/pull";
import type { QuadTree } from "../search/quadtree";
import type { Mode } from "./modes";
import type { PlanOptions } from "./options";

/**
 * How a found path is pulled tight (`search.ts`). With a risk cost, lines or narrow water,
 * pulling keeps to what the search paid for, by one price for all: a shortcut through narrow
 * water costs what the squares it crosses cost. Otherwise none: plain pulling.
 */
export function pricedPull(
  tree: QuadTree,
  session: Session,
  opts: PlanOptions,
  how: { rule: PassRule; cost?: RiskCost; pref?: Preferred; narrow?: Narrow },
  found: { path: LonLat[]; mode: Mode; fallback: boolean }
): { priced?: Priced } {
  const { rule, cost, pref, narrow } = how;
  const { path, mode, fallback } = found;
  // A fallback route keeps off narrow water as any other. One kept to lines is straightened by
  // its own rule alone (`riskyShortcut`), unless it carries a risk cost: priced at a whole leg's
  // verdict, its shortcuts through risky water never pass.
  if (!cost && (pref ? fallback : !narrow)) {
    return {};
  }
  const stop = () => session.work() >= opts.maxWork;
  const priced = costShortcut(
    tree,
    path,
    (n) => mode.weight?.(n) ?? 1,
    (v, a, b) => {
      const base = verdictWeight(v, rule, { fallback, cost });
      // A leg the mode may not cross costs Infinity whatever lies along it: the squares it
      // crosses, often an island's, are left unasked.
      if (!Number.isFinite(base)) {
        return base;
      }
      return (
        base +
        (pref ? pref.weight * offShare(pref, tree.units(a), tree.units(b), tree) : 0) +
        (narrow ? narrowPerMetre(narrow, tree, a, b, haversine(a, b), stop) : 0)
      );
    },
    cost,
    narrowJoins(narrow, tree)
  );
  return { priced };
}
