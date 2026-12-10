import type { ReactNode } from "react";
import { useLoaderData } from "react-router";
import { config } from "../config.server";

/**
 * Public privacy policy. Use https://<your-app-url>/privacy as the
 * "Privacy policy URL" in the App Store listing.
 *
 * Every statement here describes what the code and hosting do. When you change what is stored, logged, deleted, or
 * which providers are used, update this page and the date.
 */
export const loader = async () => ({
  supportEmail: config.supportEmail,
  ownerName: config.ownerName,
});

export const meta = () => [{ title: "Privacy policy — SaleAhead" }];

const s = {
  main: {
    fontFamily: "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    maxWidth: 760,
    margin: "48px auto",
    padding: "0 16px",
    color: "#303030",
    lineHeight: 1.6,
  },
  h2: { fontSize: 19, marginTop: 36 },
  h3: { fontSize: 16, marginTop: 20 },
  scroll: { overflowX: "auto" as const },
  table: { borderCollapse: "collapse" as const, width: "100%", fontSize: 14 },
  // overflowWrap: long names like customers/data_request would otherwise widen the table past a phone screen.
  cell: {
    border: "1px solid #dcdcdc",
    padding: "8px 10px",
    textAlign: "left" as const,
    verticalAlign: "top" as const,
    overflowWrap: "anywhere" as const,
  },
};

function Table({ head, rows }: { head: string[]; rows: string[][] }) {
  return (
    <div style={s.scroll}>
      <table style={s.table}>
        <thead>
          <tr>
            {head.map((label) => (
              <th key={label} style={s.cell}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row[0]}>
              {row.map((value, index) => (
                <td key={index} style={s.cell}>
                  {value}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 style={s.h2}>{title}</h2>
      {children}
    </section>
  );
}

export default function Privacy() {
  const { supportEmail, ownerName } = useLoaderData<typeof loader>();
  const contact = supportEmail ? <a href={`mailto:${supportEmail}`}>{supportEmail}</a> : "the support email in the app listing";

  return (
    <main style={s.main}>
      <h1>Privacy policy — SaleAhead</h1>
      <p>Last updated: December 10, 2026</p>
      <p>
        SaleAhead (“the app”) is a Shopify app that schedules sales: it lowers product prices at a start time and
        restores them at an end time. It is provided by {ownerName} (“we”, “us”). This policy explains what information
        we handle when you (“the merchant”) install and use the app, visit its web pages or contact us.
      </p>

      <Section title="1. Summary">
        <ul>
          <li>
            The app’s Shopify permissions are to read and update products, and to read and create discounts. It does{" "}
            <strong>not</strong> access your customers, orders, checkouts or payment details.
          </li>
          <li>We store your store’s domain, the access Shopify grants us, your sales and the prices needed to restore them.</li>
          <li>We do not sell your information, use it for advertising, or use analytics or tracking tools.</li>
          <li>
            When Shopify asks us to erase an uninstalled store, we delete the store’s records from our database. We keep
            only a one-way fingerprint of the store’s domain and the date its free trial started, so the trial is given once.
          </li>
        </ul>
      </Section>

      <Section title="2. Information we handle">
        <h3 style={s.h3}>Received from Shopify</h3>
        <Table
          head={["Information", "Details", "Stored by us?"]}
          rows={[
            ["Store identity", "Your myshopify.com domain, store currency, and whether it is a development store.", "Domain and development-store status, yes. Currency is saved with each sale."],
            ["App access", "Access and refresh tokens, granted permission and expiry times.", "Yes. Tokens are encrypted."],
            ["Products and collections", "IDs, titles, variant names, prices, compare-at prices and collection membership.", "Only what a sale needs (see below). Previews are not saved."],
            ["Discounts", "Titles, codes, values, dates and which products or collections they apply to.", "No. Read when you schedule a sale, to warn you. If a sale rejects codes, we create one automatic discount (worth nothing) that runs that check."],
            ["Subscription", "Plan name and whether it is active.", "Yes. Shopify handles payment; we never receive card or bank details."],
          ]}
        />

        <h3 style={s.h3}>Created when you use the app</h3>
        <ul>
          <li>Each sale’s name, discount, rounding, schedule, status and the products or collections you chose (IDs and titles).</li>
          <li>
            For each variant in a sale that has started: product and variant IDs, price and compare-at price before and
            during the sale, and what happened to it (for example restored, skipped or edited by you).
          </li>
          <li>Whether each sale allows discount codes. While a sale that doesn’t is running, we add a yes/no marker to its variants in your store.</li>
          <li>An activity log of actions on your store’s sales and app settings, with the time, and error messages when something fails.</li>
          <li>App status such as install and uninstall times, and whether you have paused the app.</li>
          <li>
            When your plan first becomes active: the date your free trial started, stored with a one-way fingerprint (a
            keyed hash) of your store’s domain instead of the domain itself.
          </li>
        </ul>

        <h3 style={s.h3}>Collected automatically</h3>
        <p>
          Our servers and hosting provider keep technical logs of requests to the app: IP address, browser type, the
          address requested, time and result. The address Shopify uses to open the app can include your store domain and
          a short-lived Shopify session token that contains the ID of the staff member using the app. We use these logs
          to keep the app secure and to fix problems, not to profile anyone.
        </p>

        <h3 style={s.h3}>Sent to us by you</h3>
        <p>If you contact us, we receive your email address, name if you give it, and whatever you include in your message.</p>

        <h3 style={s.h3}>What we do not collect</h3>
        <p>
          We do not collect information about your customers or store visitors, add anything to your storefront that
          tracks them, or store your or your staff’s name, email address, phone number or password. The app does not
          need sensitive personal information; please don’t put any in sale names or support messages.
        </p>
      </Section>

      <Section title="3. How we use information, and our legal basis">
        <Table
          head={["Purpose", "Legal basis (EU/UK law)"]}
          rows={[
            ["Install and sign you in, change prices when a sale starts, restore them when it ends, show sale status.", "Performing our contract with you."],
            ["Manage your subscription through Shopify Billing.", "Performing our contract with you."],
            ["Give each store its free trial once, even if the app is reinstalled.", "Our legitimate interest in preventing abuse of the free trial."],
            ["Answer support requests and tell you about problems affecting your sales.", "Performing our contract; our legitimate interest in supporting users."],
            ["Keep logs, prevent abuse, diagnose errors and improve reliability.", "Our legitimate interest in a secure, working service."],
            ["Respond to Shopify’s data requests and meet legal duties.", "Legal obligation."],
          ]}
        />
        <p>We do not use your information for advertising, profiling, automated decisions with legal effects, or training AI models.</p>
      </Section>

      <Section title="4. Who receives information">
        <p>We use these service providers to run the app. We do not sell or rent information to anyone.</p>
        <Table
          head={["Provider", "What it does", "Location"]}
          rows={[
            ["Shopify", "The platform the app runs in: sign-in, product data, billing.", "As described in Shopify’s privacy policy"],
            ["Google Cloud", "Hosts the app, its secrets, scheduled jobs and server logs.", "United States"],
            ["Supabase", "Hosts the app’s database (on Amazon Web Services).", "United States"],
            ["Our email provider", "Delivers support messages.", "May be outside your country"],
          ]}
        />
        <p>
          The app’s screens also load scripts and fonts from Shopify’s servers. We may disclose information if the law, a
          court or a competent authority requires it, or to protect rights and safety. If the app is sold or transferred,
          your information may pass to the new operator, who must continue to protect it under this policy.
        </p>
      </Section>

      <Section title="5. International transfers">
        <p>
          The app’s data is stored and processed in the United States, which may have data-protection laws different from
          those where you are. We may also access it from the country where we are based. Where EU or UK law requires a
          safeguard for a transfer, we rely on the transfer terms offered by our providers, such as Standard Contractual
          Clauses.
        </p>
      </Section>

      <Section title="6. How long we keep information">
        <Table
          head={["Information", "Kept until"]}
          rows={[
            ["Access tokens", "You uninstall the app."],
            ["Sales, price records and activity log", "You delete them, or the store is erased after uninstall."],
            ["Store record and plan status", "The store is erased after uninstall."],
            ["Free-trial record (fingerprint and start date)", "As long as we offer the app. It is not erased after uninstall, so a reinstall doesn’t restart the trial."],
            ["Server logs", "Removed on our hosting provider’s log schedule, normally within 30 days."],
            ["Support messages", "As long as needed to handle your request and keep a record of it."],
          ]}
        />
        <p>
          When you uninstall, we delete your access tokens, cancel scheduled sales and can no longer change your prices,
          so end running sales first. Shopify asks us to erase your store 48 hours after uninstall, and we then delete
          your store’s records from our database, except the free-trial record above; if that request never arrives, we delete them 30 days after uninstall.
          Entries in server logs expire separately, as above. Deleted data can’t be recovered.
        </p>
        <p>
          While the app is installed you can delete a finished sale and its price records (activity log entries remain),
          or, on the Plan page, permanently delete all your sales and their history. You can also pause the app there,
          which keeps your data.
        </p>
      </Section>

      <Section title="7. Security">
        <p>
          Connections to the app use HTTPS. Shopify access and refresh tokens are additionally encrypted in the database,
          and application secrets are held in a secrets manager. The app asks only for the Shopify permissions it
          needs, verifies that notifications come from Shopify, and limits each store to its own data. No system is
          completely secure, so we can’t guarantee absolute security.
        </p>
      </Section>

      <Section title="8. Cookies and tracking">
        <p>
          The app does not use advertising or analytics cookies, pixels or similar tracking. It signs you in with
          Shopify session tokens. Shopify may use its own cookies in the Shopify admin, under its own policy.
        </p>
      </Section>

      <Section title="9. Your rights">
        <p>
          Depending on where you live (for example under the EU or UK GDPR, or California law), you may ask to access,
          correct, delete or receive a copy of your personal information, to restrict or object to its use, and to
          withdraw any consent you gave. We do not sell or share personal information for cross-context behavioural
          advertising, and we will not treat you differently for using your rights.
        </p>
        <p>
          To make a request, email {contact} from an address we can connect to your store. We may need to verify your
          identity, and we aim to reply within 30 days. You may also complain to your local data-protection authority.
        </p>
        <p>
          If one of your customers asks about their data, note that the app holds none. We still receive and acknowledge
          Shopify’s customer data and deletion requests.
        </p>
      </Section>

      <Section title="10. Children">
        <p>The app is a business tool. It is not directed to anyone under 18, and we do not knowingly collect their information.</p>
      </Section>

      <Section title="11. Changes to this policy">
        <p>
          We will post any change on this page and update the date above. If a change materially affects how we use your
          information, we will make that clear before it takes effect.
        </p>
      </Section>

      <Section title="12. Contact">
        <p>
          {ownerName}, the operator of SaleAhead. Privacy questions and requests: {contact}.
        </p>
      </Section>
    </main>
  );
}
