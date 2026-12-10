/**
 * Shapes the status strip at the top of the Sales page. Framework-free so it can be unit-tested.
 * The numbers come from shop-scoped database counts (see getSalesSummary), not from the capped sales list.
 */

export interface SalesSummaryData {
  /** Sales that are starting, running or ending (ACTIVATING, ACTIVE, REVERTING). */
  running: number;
  /** When the next ACTIVE sale ends (ISO), or null when none is active. */
  nextEndsAt: string | null;
  scheduled: number;
  /** When the next scheduled sale starts (ISO), or null when none is scheduled. */
  nextStartsAt: string | null;
  /** Failed sales that still have changed prices, plus sales with prices the merchant edited during the sale. */
  attention: number;
  /** The newest such sale, to link to. */
  firstAttention: { id: string; name: string } | null;
  /** Variants whose price SaleAhead has lowered right now. */
  variantsOnSale: number;
}

/** One line of detail under a tile's number: plain text, a time, or a link. */
export type TileDetail =
  | { kind: "text"; text: string }
  | { kind: "time"; label: string; iso: string }
  | { kind: "link"; text: string; href: string };

export interface SummaryTile {
  key: "running" | "scheduled" | "attention" | "variants";
  heading: string;
  value: number;
  /** Marks a tile that needs the merchant's action. */
  badge: { tone: "critical"; text: string } | null;
  detail: TileDetail;
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function buildSummaryTiles(data: SalesSummaryData, opts: { paused: boolean }): SummaryTile[] {
  const running: TileDetail =
    data.nextEndsAt != null
      ? { kind: "time", label: "Next ends", iso: data.nextEndsAt }
      : data.running > 0
        ? { kind: "text", text: "Starting or ending now" }
        : { kind: "text", text: "No sales running" };

  const scheduled: TileDetail =
    data.scheduled === 0
      ? { kind: "text", text: "Nothing scheduled" }
      : opts.paused
        ? { kind: "text", text: "On hold while SaleAhead is paused" }
        : data.nextStartsAt != null
          ? { kind: "time", label: "Next starts", iso: data.nextStartsAt }
          : { kind: "text", text: plural(data.scheduled, "sale scheduled", "sales scheduled") };

  const attention: TileDetail =
    data.attention > 0 && data.firstAttention
      ? { kind: "link", text: `Review ${data.firstAttention.name}`, href: `/app/sales/${data.firstAttention.id}` }
      : { kind: "text", text: "Nothing needs attention" };

  const variants: TileDetail = {
    kind: "text",
    text: data.variantsOnSale > 0 ? "Prices lowered by SaleAhead" : "No prices changed right now",
  };

  return [
    { key: "running", heading: "Running now", value: data.running, badge: null, detail: running },
    { key: "scheduled", heading: "Next up", value: data.scheduled, badge: null, detail: scheduled },
    {
      key: "attention",
      heading: "Needs attention",
      value: data.attention,
      badge: data.attention > 0 ? { tone: "critical", text: "Action needed" } : null,
      detail: attention,
    },
    { key: "variants", heading: "Variants on sale now", value: data.variantsOnSale, badge: null, detail: variants },
  ];
}
