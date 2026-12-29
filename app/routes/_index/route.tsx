import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ChangeEvent, CSSProperties } from "react";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { redirect, useNavigate } from "react-router";

import { installUrl, landingShownInAdmin, topLevelShop } from "../../lib/install-redirect";
import styles from "./styles.module.css";

export const meta: MetaFunction = () => [
  { title: "SaleAhead for Shopify" },
  {
    name: "description",
    content: "Schedule sales on Shopify products or collections and restore the original prices when they end.",
  },
];

/**
 * Public landing page. Installs always start from the Shopify App Store or
 * admin (App Store requirement 2.3.1), so there is deliberately no
 * "enter your shop domain" form here.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  // A store that hasn't installed the app yet goes straight to Shopify's install (grant) screen.
  const shop = topLevelShop(url.searchParams);
  if (shop) {
    // Imported here so the landing page still renders (and previews) without the server config.
    const { sessionStorage } = await import("../../shopify.server");
    const { config } = await import("../../config.server");
    if ((await sessionStorage.findSessionsByShop(shop)).length === 0) {
      throw redirect(installUrl(shop, config.apiKey));
    }
  }
  // Shopify opens the app with `shop` (and, when embedded, `host`); either means "show the app", not the landing page.
  if (url.searchParams.get("shop") || url.searchParams.get("host")) {
    throw redirect(`/app?${url.searchParams.toString()}`);
  }
  return null;
};

/** The logo mark lives here only, so it can be swapped in one place. */
function Mark() {
  // Final mark from marketing/logo/final (on-dark colours: white ring, mint hand).
  return (
    <svg className={styles.mark} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <path d="M53.92 32.08A22 22 0 1 1 32.77 12.01" fill="none" stroke="#ffffff" strokeWidth="6" />
      <circle cx="32" cy="34" r="4" fill="#ffffff" />
      <path d="M32 34L50 16" fill="none" stroke="#5fe3b0" strokeWidth="6" />
      <path d="M38 12H52V26" fill="none" stroke="#5fe3b0" strokeWidth="6" strokeMiterlimit="10" />
    </svg>
  );
}

/* ---------- Hero: a sale on a time axis ---------- */

const SALE_START = 30; // percent along the axis
const SALE_END = 70;
const TICK_MS = 50;
const STEP = 0.4;
const HOLD_TICKS = 26;

type Phase = "before" | "during" | "after";

function phaseOf(t: number): Phase {
  if (t < SALE_START) return "before";
  if (t < SALE_END) return "during";
  return "after";
}

const PHASE_TEXT: Record<Phase, string> = {
  before: "Before the sale: price $100.00, no compare-at price",
  during: "Sale running: price $80.00, compare-at price $100.00",
  after: "Sale over: price back to $100.00, compare-at price empty again",
};

const MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function subscribeMotion(callback: () => void) {
  const query = window.matchMedia(MOTION_QUERY);
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}

function readMotion() {
  return window.matchMedia(MOTION_QUERY).matches;
}

function PriceTimeline() {
  const [t, setT] = useState(50);
  // null = follow the visitor's motion preference; true/false = they pressed the button or used the slider.
  const [choice, setChoice] = useState<boolean | null>(null);
  const hold = useRef(0);
  const reduceMotion = useSyncExternalStore(subscribeMotion, readMotion, () => true);
  const playing = choice ?? !reduceMotion;

  useEffect(() => {
    if (!playing) return;
    const id = window.setInterval(() => {
      setT((prev) => {
        if (prev >= 100) {
          hold.current += 1;
          if (hold.current < HOLD_TICKS) return 100;
          hold.current = 0;
          return 0;
        }
        return Math.min(100, prev + STEP);
      });
    }, TICK_MS);
    return () => window.clearInterval(id);
  }, [playing]);

  const phase = phaseOf(t);
  const onSale = phase === "during";

  const onSlide = (event: ChangeEvent<HTMLInputElement>) => {
    setChoice(false);
    hold.current = 0;
    setT(Number(event.target.value));
  };

  const rangeStyle = { "--start": `${SALE_START}%`, "--end": `${SALE_END}%`, "--pos": `${t}%` } as CSSProperties;

  return (
    <div className={styles.timeline} data-phase={phase}>
      <div className={styles.readout}>
        <div className={styles.tag} key={phase}>
          <span className={styles.tagPrice}>{onSale ? "$80.00" : "$100.00"}</span>
          <span className={styles.tagNote}>
            {phase === "before" && "Regular price"}
            {phase === "during" && "20% off"}
            {phase === "after" && "Original price restored"}
          </span>
        </div>
        <dl className={styles.fields}>
          <div>
            <dt>Price</dt>
            <dd>{onSale ? "$80.00" : "$100.00"}</dd>
          </div>
          <div>
            <dt>Compare-at price</dt>
            <dd>{onSale ? "$100.00" : "empty"}</dd>
          </div>
        </dl>
      </div>

      <div className={styles.chart}>
        <svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true" focusable="false">
          <defs>
            <clipPath id="sa-progress">
              <rect x="0" y="0" width={t * 10} height="100" />
            </clipPath>
          </defs>
          <path className={styles.ghost} d="M0 25 H300 V62.5 H700 V25 H1000" />
          <path className={styles.live} d="M0 25 H300 V62.5 H700 V25 H1000" clipPath="url(#sa-progress)" />
        </svg>
        <span className={styles.yTop}>$100.00</span>
        <span className={styles.yLow}>$80.00</span>
        <span className={styles.marker} style={{ left: `${t}%`, top: onSale ? "62.5%" : "25%" }} aria-hidden="true" />
      </div>

      <div className={styles.axis} style={rangeStyle}>
        <input
          className={styles.range}
          type="range"
          min={0}
          max={100}
          step={0.5}
          value={t}
          onChange={onSlide}
          aria-label="Move through time: before, during and after the sale"
          aria-valuetext={PHASE_TEXT[phase]}
        />
        <span className={`${styles.stop} ${styles.stopStart}`}>
          <b>Starts</b>
          Fri 9:00 AM
        </span>
        <span className={`${styles.stop} ${styles.stopEnd}`}>
          <b>Ends</b>
          Sun 11:59 PM
        </span>
      </div>

      <ol className={styles.phases}>
        <li data-on={phase === "before"}>
          <b>Before</b>
          <span>$100.00</span>
        </li>
        <li data-on={phase === "during"}>
          <b>During</b>
          <span>$80.00, was $100.00</span>
        </li>
        <li data-on={phase === "after"}>
          <b>After</b>
          <span>$100.00 again</span>
        </li>
      </ol>

      <button type="button" className={styles.play} onClick={() => setChoice(!playing)} aria-pressed={playing}>
        {playing ? "Pause the demo" : "Play the demo"}
      </button>
    </div>
  );
}

/* ---------- Price preview rows ---------- */

const ROWS = [
  { name: "Linen shirt", variant: "Medium", now: "$45.00", sale: "$36.00" },
  { name: "Linen shirt", variant: "Large", now: "$45.00", sale: "$36.00" },
  { name: "Canvas tote", variant: "Natural", now: "$62.50", sale: "$50.00" },
  { name: "Wool throw", variant: "Grey", now: "$120.00", sale: "$96.00" },
  { name: "Ceramic mug", variant: "Set of 4", now: "$18.00", sale: null, note: "Skipped: already in another sale" },
];

/* ---------- One sale, start to finish ---------- */

const LOG = [
  {
    when: "Thu 4:12 PM",
    title: "You schedule the sale",
    text: "Choose products or collections, a percentage or fixed discount, rounding, and a start and end time. Times show in your own time zone.",
  },
  {
    when: "Fri 9:00 AM",
    title: "The sale starts",
    text: "SaleAhead saves every original price and compare-at price first. Then it lowers the prices and sets the compare-at price.",
  },
  {
    when: "Sat 2:30 PM",
    title: "You change one price yourself",
    text: "That's your call. SaleAhead notices the edit and leaves that price alone.",
    edit: true,
  },
  {
    when: "Sun 11:59 PM",
    title: "The sale ends",
    text: "Each price still at its sale price goes back to the saved original, and the compare-at price goes back with it. The one you edited stays as you set it.",
  },
  {
    when: "Afterwards",
    title: "The activity log keeps the record",
    text: "Every sale lists what changed, what was restored and what was left alone.",
  },
];

const TROUBLE = [
  {
    event: "You edit a price during a sale",
    result: "It is left as you set it, and shown as a conflict in the activity log.",
  },
  {
    event: "A sale fails while starting",
    result: "Prices that were already changed are rolled back to the originals.",
  },
  {
    event: "A restore step fails",
    result: "SaleAhead keeps retrying until the price is back.",
  },
  {
    event: "Your billing lapses",
    result: "The sale still ends and prices still go back. Ending a sale does not depend on your subscription.",
  },
];

export default function Landing() {
  const navigate = useNavigate();
  // Inside the Shopify admin this page is a dead end (the admin's back arrow can open it): go to the Sales list.
  useEffect(() => {
    const framed = window.top !== window.self;
    const appBridgeLoaded = typeof (window as { shopify?: unknown }).shopify !== "undefined";
    if (landingShownInAdmin({ framed, appBridgeLoaded })) navigate("/app", { replace: true });
  }, [navigate]);

  return (
    <div className={styles.page}>
      <a className={styles.skip} href="#main">
        Skip to content
      </a>

      <section className={styles.hero}>
        <header className={`${styles.wrap} ${styles.header}`}>
          <span className={styles.brand}>
            <Mark />
            SaleAhead
          </span>
        </header>

        <div className={styles.wrap}>
          <div className={styles.heroText}>
            <h1 className={styles.title}>Prices drop on schedule. Then they come back exactly.</h1>
            <p className={styles.lead}>
              SaleAhead is a Shopify app. It lowers prices when your sale starts, and puts back each original price and
              compare-at price when it ends.
            </p>
          </div>
          <PriceTimeline />
          <p className={styles.note}>SaleAhead installs from Shopify and opens inside your Shopify admin.</p>
        </div>
      </section>

      <main id="main">
        <section className={styles.section} aria-labelledby="preview">
          <div className={`${styles.wrap} ${styles.split}`}>
            <div className={styles.side}>
              <h2 id="preview" className={styles.h2}>
                Check every price before the sale is scheduled
              </h2>
              <p className={styles.text}>
                The preview lists each variant with its current price and its sale price, so nothing is a surprise at 9:00 AM.
                Choose rounding to .99, .95 or whole numbers.
              </p>
              <p className={styles.caption}>Example: 20% off, no rounding.</p>
            </div>

            <div className={styles.paper}>
              <table className={styles.table}>
                <caption className={styles.srOnly}>Example price preview for a 20% off sale</caption>
                <thead>
                  <tr>
                    <th scope="col">Product</th>
                    <th scope="col" className={styles.num}>
                      Now
                    </th>
                    <th scope="col" className={styles.num}>
                      On sale
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {ROWS.map((row) => (
                    <tr key={`${row.name}-${row.variant}`} data-skip={row.sale === null}>
                      <th scope="row">
                        {row.name}
                        <span>{row.note ?? row.variant}</span>
                      </th>
                      <td className={styles.num}>{row.now}</td>
                      <td className={`${styles.num} ${styles.saleCell}`}>{row.sale ?? "not changed"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className={styles.warn}>
                <b>Heads-up.</b> An automatic discount of 10% is also active on these products. Together with this sale,
                shoppers could pay 28% less than the regular price, not 20%.
              </p>
            </div>
          </div>
        </section>

        <section className={`${styles.section} ${styles.alt}`} aria-labelledby="journey">
          <div className={`${styles.wrap} ${styles.split}`}>
            <div className={styles.side}>
              <h2 id="journey" className={styles.h2}>
                One sale, start to finish
              </h2>
              <p className={styles.text}>This is what happens between scheduling a sale and the day after it ends.</p>
            </div>
            <ol className={styles.rail}>
              {LOG.map((item) => (
                <li key={item.when} className={styles.event} data-edit={item.edit ? "true" : undefined}>
                  <span className={styles.when}>{item.when}</span>
                  <h3 className={styles.h3}>{item.title}</h3>
                  <p className={styles.text}>{item.text}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className={styles.section} aria-labelledby="wrong">
          <div className={`${styles.wrap} ${styles.split}`}>
            <div className={styles.side}>
              <h2 id="wrong" className={styles.h2}>
                When something goes wrong
              </h2>
              <p className={styles.text}>Sales touch your prices, so here is what SaleAhead does when things do not go to plan.</p>
            </div>
            <div>
              <dl className={styles.ledger}>
                {TROUBLE.map((item) => (
                  <div key={item.event} className={styles.entry}>
                    <dt>{item.event}</dt>
                    <dd>{item.result}</dd>
                  </div>
                ))}
              </dl>
              <p className={styles.limits}>
                Good to know: only base variant prices change, so Markets and B2B price lists are left as they are. If you
                uninstall the app during a sale, prices can&apos;t be restored until you install it again.
              </p>
            </div>
          </div>
        </section>
      </main>

      <footer className={styles.footer}>
        <div className={`${styles.wrap} ${styles.footerRow}`}>
          <span>SaleAhead installs from Shopify and opens inside your Shopify admin.</span>
          <a href="/privacy">Privacy policy</a>
        </div>
      </footer>
    </div>
  );
}
