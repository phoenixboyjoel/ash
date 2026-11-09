import Link from 'next/link';
import type { Metadata } from 'next';
export const metadata: Metadata = {title:'Texting terms & help · Daybook'};
export default function TextingPage() {
  return <main style={{maxWidth:780,margin:'0 auto',padding:'48px 20px'}}><article className="panel" style={{padding:'clamp(22px,5vw,42px)',display:'grid',gap:22}}>
    <p className="eyebrow">Your private organizer</p><h1>Daybook texting terms &amp; help</h1>
    <p className="field-help">Last updated September 29, 2026. These terms describe the optional texting service for Daybook’s single owner.</p>
    <p>Daybook is a personal assistant for its single owner. Texting requires a connected Twilio number and any carrier registration it needs. Preferences shows whether your phone is connected and whether daily sending is enabled.</p>
    <h2>Connect and opt in</h2><p>Sign in, open Preferences, save your mobile number and check the texting consent box. Texting is optional; you can use the organizer without it. The consent box is unchecked until you choose it. Send the connection code shown there from that phone to Daybook’s number. Then use Send me a test text to check delivery. Only the connected owner’s phone can save notes or change items.</p>
    <h2>What you receive</h2><p>If you enable daily briefings, Daybook attempts one per local day at or after your chosen time, normally within 15 minutes. It may include appointments, deadlines and next steps from your organizer and connected calendars. You also receive replies to messages you send and tests you request. Message frequency varies with your use. Message and data rates may apply.</p>
    <h2>Notes and commands</h2><p>Text a note to save it unchanged in your Inbox. Dates and next steps need your review in the app. Use <code>done ID</code> to complete an item, or <code>defer ID YYYY-MM-DD</code> to postpone when it resurfaces. Use the ID in your briefing. Deferral keeps deadlines and appointments unchanged. Attachments are not imported.</p>
    <h2>Stop and restart</h2><p>Reply STOP to opt out. Daybook clears texting consent and disables daily briefings; Twilio also blocks further texts. To resume, text START to unblock the number, then explicitly enable consent and your daily briefing in Preferences. START alone does not restart Daybook’s daily texts. You can also turn off consent or daily delivery in Preferences.</p>
    <h2>Help and delivery problems</h2><p>Reply HELP, or open Preferences → Your texting assistant to check connection status, your last incoming message and test delivery. “Sent” is not a carrier delivery confirmation. If an attempt is unconfirmed, the owner should check the Twilio message log before retrying. Daybook does not automatically retry uncertain deliveries. Messages may be delayed or not delivered; carriers are not liable for delayed or undelivered messages.</p>
    <h2>Your information</h2><p>Your phone number, message contents and delivery details are processed by Twilio and mobile carriers to provide texting. Daybook retains incoming notes and delivery records. Texting information and consent are not sold or shared for marketing. See the <Link href="/privacy">privacy policy</Link> for storage and retention details.</p>
    <Link className="button secondary" href="/" style={{width:'fit-content',textDecoration:'none'}}>Return to Daybook</Link>
  </article></main>;
}
