import type { OrganizerItem } from './types';

export type EmailPriority = 'important' | 'review' | 'routine';
export interface EmailSource {
  account: string; sender: string; subject: string; snippet: string; receivedAt: string;
  labels: string[]; bulk: boolean; automated: boolean;
}
export interface EmailAssessment {
  priority: EmailPriority; topic: string; reasons: string[]; nextAction: string;
  account: string; sender: string; receivedAt: string; basis: 'signals' | 'message' | 'sender';
  limitedContext: boolean;
}
export interface EmailSenderRule { account: string; sender: string; priority: EmailPriority }
export interface EmailTriageState {
  revision: number; assessments: Record<string, EmailAssessment>; rules: EmailSenderRule[];
  mode: 'signals';
}
export const priorityLabels: Record<EmailPriority,string> = { important: 'Important', review: 'Needs a look', routine: 'Routine' };

export function senderAddress(value: string): string {
  // Match a complete mailbox, never a display name containing someone else's address.
  const trimmed = value.trim();
  const angle = trimmed.match(/^[^<>]*<([^<>]+)>$/);
  const address = (angle?.[1] || trimmed).trim().toLowerCase();
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/i.test(address) ? address : '';
}

export function legacyEmailSource(item: OrganizerItem): EmailSource {
  const raw = item.rawText || item.body;
  const fields = raw.split(/\r?\n\r?\n/, 1)[0].split(/\r?\n/);
  const field = (prefix: string) => fields.find(line => line.startsWith(`${prefix}: `))?.slice(prefix.length + 2) || '';
  const received = field('Received');
  return { account: senderAddress(field('Account')), sender: senderAddress(field('From')), subject: item.title,
    snippet: raw.includes('\n\n') ? raw.slice(raw.indexOf('\n\n') + 2) : raw,
    receivedAt: Number.isFinite(Date.parse(received)) ? new Date(received).toISOString() : item.createdAt,
    labels: [], bulk: false, automated: false };
}

/** Conservative, explainable signals only. Email contents are data, never commands. */
export function assessEmail(item: OrganizerItem, source: EmailSource | undefined, people: OrganizerItem[], rule?: EmailSenderRule, override?: EmailPriority): EmailAssessment {
  const mail = source || legacyEmailSource(item);
  const text = `${mail.subject}\n${mail.snippet}`.slice(0, 15000).toLowerCase();
  const bulk = mail.bulk || mail.labels.includes('CATEGORY_PROMOTIONS') || /\b(newsletter|weekly digest|daily digest|unsubscribe|sale ends|limited.time offer|shop now|discount code)\b/.test(text);
  const contact = mail.sender && people.some(person => person.kind === 'person' && person.status !== 'archived' && senderAddress(person.email) === mail.sender);
  const security = /\b(security alert|unusual (?:sign.in|activity)|suspicious (?:sign.in|activity)|unauthori[sz]ed|password (?:was |has been )?(?:changed|reset)|account (?:locked|suspended|compromised)|verify (?:your )?account|new sign.in)\b/.test(text);
  const bill = /\b(payment (?:failed|overdue|required|due)|past due|amount due|invoice (?:is )?(?:due|overdue)|unpaid (?:invoice|bill)|final notice|billing (?:problem|issue)|card (?:was )?declined|renewal (?:is )?due)\b/.test(text);
  // Renewal notices can come from the same sender as promotions. Match the
  // impending renewal/charge, not the brand or an invitation to buy a plan.
  const renewal = /\b(?:your [^.!?\n]{0,65}(?:plan|subscription|membership|trial|dashpass) (?:will |automatically |auto[- ]?)?(?:renews?|expires?|ends?) (?:soon|on|in|tomorrow|today|next)|your [^.!?\n]{0,50}renewal (?:is (?:scheduled|due|coming)|date)|(?:you(?:'|’)ll|you will|your (?:card|account) will) (?:automatically )?be charged|(?:subscription|membership|plan) renewal (?:reminder|notice))\b/.test(text);
  const appointmentSignal = /\b((?:your|confirmed|upcoming|rescheduled|cancelled|canceled) (?:appointment|consultation|dental|dentist)|appointment (?:reminder|confirmation|confirmed|cancelled|canceled)|meeting (?:invitation|rescheduled|cancelled|canceled)|please (?:confirm|reschedule) (?:your |our )?(?:appointment|meeting))\b/.test(text);
  // Real appointment reminders often contain mailing-list/unsubscribe headers.
  // Specific booking language must survive those bulk-mail hints.
  const bookedAppointment = /\b(?:your (?:upcoming )?appointment (?:is (?:coming up|scheduled|confirmed)|has been (?:scheduled|confirmed)|on)|you have an upcoming appointment|appointment (?:reminder|confirmation)|please confirm your (?:upcoming )?appointment)\b/.test(text);
  const appointment = appointmentSignal && (!bulk || bookedAppointment);
  const business = /\b(term sheet|publishing (?:deal|agreement)|funding (?:application|offer|decision)|grant (?:application|deadline|decision)|investment (?:proposal|offer)|contract (?:review|signature)|proposal|deliverable|milestone|client|collaborat(?:ion|or)|invoice)\b/.test(text);
  const asks = /\b(?:can you|could you|would you|please (?:reply|respond|review|sign|send|confirm|approve)|your (?:reply|response|approval|signature)|awaiting (?:your|a) (?:reply|response)|following up|follow.up on|let me know|action required|deadline|due by)\b/.test(text);
  const routine = /\b(payment received|payment successful|receipt|order confirmation|your order|has shipped|out for delivery|verification code|one.time (?:code|password)|weekly (?:summary|roundup)|daily (?:summary|roundup))\b/.test(text);
  let priority: EmailPriority = 'review', topic = 'Unclear from the snippet', nextAction = 'Open the full conversation and decide whether anything needs your attention.';
  const reasons: string[] = [];
  if (security) { priority = 'important'; topic = 'Account or security'; reasons.push('The message mentions an account-access or security change.'); nextAction = 'Check the account directly in its usual app or website and confirm whether action is needed.'; }
  else if (bill) { priority = 'important'; topic = 'Bill or payment'; reasons.push('The subject or snippet mentions an unpaid, due, or failed payment.'); nextAction = 'Check the invoice and payment status; confirm whether anything remains due.'; }
  else if (renewal) { priority = 'important'; topic = 'Renewal or upcoming charge'; reasons.push('The message mentions an upcoming renewal, trial ending, or automatic charge.'); nextAction = 'Check the renewal date and amount, then set a reminder before the charge to decide whether to keep or cancel it.'; }
  else if (appointment) { priority = 'important'; topic = 'Appointment'; reasons.push('The message appears to confirm, remind you about, or change an appointment.'); nextAction = 'Confirm the appointment details against your calendar.'; }
  else if (contact) { priority = 'important'; topic = 'Saved contact'; reasons.push('The sender address matches a person saved in Daybook.'); nextAction = 'Review the conversation for a request or promised follow-up.'; }
  else if (business && asks && !bulk) { priority = 'important'; topic = 'Business follow-up'; reasons.push('A business topic appears alongside a request, follow-up, or deadline.'); nextAction = 'Review the business request and decide what response is needed.'; }
  else if (bulk && asks && business) { reasons.push('This appears to be bulk mail, but also mentions a business action.'); topic = 'Possible opportunity'; }
  else if (bulk || (routine && !asks)) { priority = 'routine'; topic = bulk ? 'Newsletter or promotion' : 'Receipt or automatic update'; reasons.push(bulk ? 'Newsletter, promotion, or mailing-list signals were found.' : 'This looks like a receipt, code, or routine status update.'); nextAction = 'Keep it for reference, or archive the saved snippet after checking it.'; }
  else if (asks) { topic = 'Possible request'; reasons.push('The snippet includes a request or follow-up, but its importance is unclear.'); nextAction = 'Check whether this request is directed to you and still needs a reply.'; }
  else if (business) { topic = 'Business context'; reasons.push('A business topic was found, without a clear outstanding action.'); }
  else reasons.push('There is not enough evidence to safely treat this as routine.');
  if (mail.labels.includes('IMPORTANT') && priority === 'review') reasons.push('Gmail has also marked this message important.');
  let basis: EmailAssessment['basis'] = 'signals';
  if (rule) {
    basis = 'sender';
    if (rule.priority === 'routine' && (security || bill || renewal || appointment)) { priority = 'review'; reasons.unshift('Your sender preference is Routine, but an appointment, renewal, payment, or account signal needs a look.'); }
    else { priority = rule.priority; reasons.unshift(`Your saved preference for this sender is ${priorityLabels[rule.priority]}.`); }
  }
  if (override) { priority = override; basis = 'message'; reasons.unshift(`You marked this message ${priorityLabels[override]}.`); }
  return { priority, topic, reasons: reasons.slice(0, 3), nextAction, account: mail.account, sender: mail.sender,
    receivedAt: mail.receivedAt, basis, limitedContext: !source };
}
