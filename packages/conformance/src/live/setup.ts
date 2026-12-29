// The policy that the live run needs: who may send what. README.md has it for
// the operator, and the run compares it with what `whoami` says before it
// writes anything.

/** The agents of a run by role: the agent ID that each token names. The outsider has no edge. */
export interface Ids {
  lead: string;
  worker: string;
  reviewer: string;
}

/** One row of the policy. */
export interface Edge {
  subject: string;
  action: string;
  resource: string;
}

/** An edge as `whoami` gives it to its own agent. */
export type OwnEdge = Omit<Edge, "subject">;

/** What every agent but the outsider may do with a card. */
const CARD_KINDS = ["card.create", "card.claim", "card.heartbeat", "card.transition", "card.link", "card.handoff"];

/** Every edge of the test board. The rows that are not here matter as much: the checks need the refusals. */
export function liveEdges({ lead, worker, reviewer }: Ids): Edge[] {
  return [
    { subject: lead, action: "send:message", resource: worker },
    { subject: worker, action: "send:message", resource: "*" },
    { subject: lead, action: "send:assign", resource: worker },
    { subject: lead, action: "send:assign", resource: reviewer },
    { subject: reviewer, action: "send:assign", resource: worker },
    ...[lead, worker, reviewer].flatMap((subject) => CARD_KINDS.map((kind) => ({ subject, action: `send:${kind}`, resource: "@board" }))),
    { subject: lead, action: "send:card.notify", resource: worker },
    { subject: lead, action: "send:card.notify", resource: reviewer },
    { subject: worker, action: "send:card.notify", resource: lead },
  ];
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** The order of `whoami`: by action, then by resource. Both are ASCII, so this is the order of their bytes. */
export const compareEdges = (a: OwnEdge, b: OwnEdge): number => compare(a.action, b.action) || compare(a.resource, b.resource);
const sorted = (edges: OwnEdge[]) => edges.sort(compareEdges);

/**
 * The lists of edges that `whoami` may give to `agent`, sorted as it sorts
 * them. A policy without a `*` has a row for each agent in its place.
 */
export function ownEdges(ids: Ids, agent: string): OwnEdge[][] {
  const own = liveEdges(ids).flatMap(({ subject, ...edge }) => (subject === agent ? [edge] : []));
  const named = own.flatMap((edge) => (edge.resource === "*" ? [ids.lead, ids.reviewer].map((resource) => ({ ...edge, resource })) : [edge]));
  return named.length === own.length ? [sorted(own)] : [sorted(own), sorted(named)];
}

/** How the edges that `whoami` gives to `agent` differ from those the run needs. With a list that is not complete only the rows too many count. */
export function edgeDiff(ids: Ids, agent: string, { edges, complete }: { edges: OwnEdge[]; complete: boolean }): { missing: OwnEdge[]; extra: OwnEdge[] } {
  const has = (list: OwnEdge[], e: OwnEdge) => list.some((x) => x.action === e.action && x.resource === e.resource);
  const [first, ...rest] = ownEdges(ids, agent).map((want) => ({
    missing: complete ? want.filter((e) => !has(edges, e)) : [],
    extra: edges.filter((e) => !has(want, e)),
  }));
  const size = (d: { missing: OwnEdge[]; extra: OwnEdge[] }) => d.missing.length + d.extra.length;
  return rest.reduce((best, d) => (size(d) < size(best) ? d : best), first!);
}
