import type { Metadata } from 'next';
import Link from 'next/link';
import type { CSSProperties, ReactNode } from 'react';

export const metadata: Metadata = {
  title: 'Privacy · Daybook',
  description: 'How Daybook handles organizer records and optional Google connections.',
};

const paragraph: CSSProperties = { color: 'var(--muted)', lineHeight: 1.8 };

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section style={{ display: 'grid', gap: 12, paddingTop: 24, borderTop: '1px solid var(--line)' }}>
    <h2>{title}</h2>
    {children}
  </section>;
}

export default function PrivacyPage() {
  return <main style={{ maxWidth: 820, margin: '0 auto', padding: 'clamp(24px, 5vw, 64px) 20px' }}>
    <Link href="/" className="brand" style={{ width: 'fit-content', textDecoration: 'none', color: 'var(--ink)', marginBottom: 32 }}>
      <span className="brand-mark" aria-hidden="true">d</span><span>Daybook<span className="brand-period">.</span></span>
    </Link>
    <article className="panel" style={{ padding: 'clamp(22px, 5vw, 42px)', display: 'grid', gap: 26 }}>
      <header>
        <p className="eyebrow">Your information</p>
        <h1 style={{ fontSize: 'clamp(32px, 6vw, 43px)' }}>Privacy policy</h1>
        <p style={{ ...paragraph, fontSize: 13 }}>Last updated September 29, 2026</p>
      </header>
      <p style={paragraph}>Daybook is a private organizer operated for one owner. It keeps personal commitments, notes, contacts, deals and projects together. Organizer records require the owner’s sign-in; this policy is public.</p>

      <Section title="Information you save">
        <p style={paragraph}>Daybook stores the records, reminders, settings and conversation text you choose to submit. Your food journal stores the restaurant visits and DoorDash orders you enter, including places, dates, dishes, ratings and notes. DoorDash is not connected to Daybook; these entries are manual. Food entries, including archived entries, are included in your organizer export. Original captures and imported text are retained alongside editable records. Daybook also stores a salted password hash, sign-in protection records and the settings needed to run the organizer.</p>
      </Section>

      <Section title="Optional Google connections">
        <p style={paragraph}>You choose Calendar and Gmail access separately for each Google account. Daybook receives the account’s verified email address and Google account identifier so it can keep sources separate.</p>
        <ul style={{ ...paragraph, margin: 0, paddingLeft: 22, display: 'grid', gap: 12 }}>
          <li><strong style={{ color: 'var(--ink)' }}>Calendar:</strong> reads your primary calendar from the past 7 days through the next 90 days. Saved snapshots include event titles, dates, times, time zones, locations and Google event links. Your attendance response is checked to exclude declined events. Events appear in your organizer and daily briefing.</li>
          <li><strong style={{ color: 'var(--ink)' }}>Gmail:</strong> reads headers, message identifiers, labels, dates and snippets for up to 50 unread messages per account per refresh from the past 30 days. It saves the source account, sender, recipient, subject, received date and snippet as inbox notes. It continues through recent unread results over multiple refreshes while checking new mail. Message labels and mailing-list indicators support importance sorting. It does not fetch message bodies or attachments.</li>
        </ul>
        <p style={paragraph}>Access is read-only: Daybook does not send email, mark messages read, or create or change Google events. When automatic refresh is enabled, background checks run about every 15 minutes and the app checks for overdue refreshes when opened. Manual refresh is also available. OAuth access and refresh tokens let Daybook retrieve information you authorized without receiving your Google password.</p>
      </Section>

      <Section title="Email importance and your corrections">
        <p style={paragraph}>Daybook suggests Important, Needs a look or Routine using the subject, snippet, sender, message labels, mailing-list indicators and people saved in your organizer. These are fallible rules, not a cloud AI judgment or a claim that a request is still outstanding. Missing context stays available for review.</p>
        <p style={paragraph}>You can correct a single message or explicitly save a preference for that sender in that receiving account. Sorting preferences and source metadata are stored with your organizer and included in exports. Sorting does not send information to an AI provider, change Gmail labels, mark mail read, send replies, or create commitments automatically.</p>
      </Section>

      <Section title="Storage and service providers">
        <p style={paragraph}>The hosted organizer runs on Vercel and stores records in Turso. These services process data to operate the app. Google tokens are encrypted before database storage; organizer content is processed by the server and is not end-to-end encrypted.</p>
        <p style={paragraph}>Essential cookies keep you signed in and protect Google connection requests. The site loads fonts from Google Fonts, which receives ordinary browser connection information. Hosting services may also process technical request information to operate the website.</p>
      </Section>

      <Section title="Retention and your controls">
        <p style={paragraph}>Settings lets you export saved items, preferences and calendar snapshots. Exports do not include Google tokens or your password hash. Successful Calendar refreshes replace the previous snapshot; failed refreshes retain it.</p>
        <p style={paragraph}>Disconnecting an account removes its saved Google tokens and calendar snapshots from Daybook. Previously imported email notes remain saved, along with identifiers used to prevent duplicate imports. You can also revoke permission through <a href="https://myaccount.google.com/connections" target="_blank" rel="noopener noreferrer">your Google account connections</a>.</p>
        <p style={paragraph}>Saved records have no automatic expiration. Archiving does not erase them. Permanent removal of retained records requires the owner to remove them from the hosted database; the app currently has no permanent-delete control. Provider backup retention depends on the hosting configuration.</p>
      </Section>

      <Section title="AI and text messages">
        <p style={paragraph}>Cloud AI sorting and SMS delivery are not activated in this deployment as of the date above. Captures currently use basic sorting. The Google import itself does not send calendar or email content to an AI provider.</p>
        <p style={paragraph}>Cloud sorting would send submitted capture text to the configured AI service and requires separate owner approval before activation. Optional texting uses Twilio and mobile carriers to process your phone number, incoming notes, replies, test messages and daily briefing text, potentially including Google event details. Daybook stores incoming messages, delivery records, phone verification timestamps and a hash of a short-lived connection code. The plain connection code is not retained in incoming-message records. Texting information and consent are not sold or shared for marketing.</p>
        <p style={paragraph}>Your mobile number and texting consent are not sold or shared for third-party marketing. They are shared only as needed with providers that deliver and operate the texting service. If daily briefings are enabled, Daybook attempts one per local day, plus replies to messages you send and tests you request. Message frequency varies with your use. Message and data rates may apply.</p>
        <p style={paragraph}>Texting requires account setup, consent in Preferences and phone verification. Reply STOP or turn off consent to disable replies and daily texts. Incoming notes from an already connected phone can still be saved if delivered after opting out. A test message is sent only when requested. Preferences shows the current connection and delivery status. See <Link href="/texting">texting terms and help</Link> for charges and controls.</p>
      </Section>

      <Section title="Limited use of Google data">
        <p style={paragraph}>Daybook uses Google data only for the organizing features described here. It does not sell Google data, use it for advertising, or use it to train generalized AI models. These limits follow the Limited Use requirements in the <a href="https://developers.google.com/terms/api-services-user-data-policy" target="_blank" rel="noopener noreferrer">Google API Services User Data Policy</a>.</p>
        <p style={paragraph}>This policy describes the current private deployment. It must be updated before introducing a new use or recipient of Google data, with the owner’s consent before that change takes effect.</p>
      </Section>
      <Link href="/" className="button secondary" style={{ width: 'fit-content', textDecoration: 'none' }}>Return to Daybook</Link>
    </article>
  </main>;
}
