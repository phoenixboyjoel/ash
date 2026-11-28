export interface PacificSchedule { times: string[]; weekdays?: number[]; timeZone: 'America/Los_Angeles' }
const DAY = 86_400_000;
const formatter = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
function localParts(at: number) {
  const parts = Object.fromEntries(formatter.formatToParts(at).map(part => [part.type, part.value]));
  return { year: +parts.year, month: +parts.month, day: +parts.day, hour: +parts.hour, minute: +parts.minute, second: +parts.second };
}
function instant(value: string | number) {
  const result = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(result)) throw new Error('A routine needs a valid instant.');
  return result;
}
export function validateRoutineSchedule(definition: PacificSchedule) {
  if (definition.timeZone !== 'America/Los_Angeles' || !Array.isArray(definition.times) ||
    !definition.times.length || definition.times.length > 48 || definition.times.some(time => !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) ||
    new Set(definition.times).size !== definition.times.length || definition.weekdays !== undefined &&
    (!Array.isArray(definition.weekdays) || !definition.weekdays.length || definition.weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)))
    throw new Error('A routine needs a valid Pacific schedule.');
}
/** Resolve a wall-clock minute to its actual instants. Missing spring minutes are
 * skipped; repeated autumn minutes are two distinct occurrences. Never use the
 * process timezone or an ISO string without an explicit offset. */
function occurrences(definition: PacificSchedule, localDate: number) {
  const date = new Date(localDate);
  if (definition.weekdays && !definition.weekdays.includes(date.getUTCDay())) return [];
  const offsets = new Set<number>();
  for (let hours = -36; hours <= 36; hours += 6) {
    const probe = localDate + hours * 3_600_000;
    const parts = localParts(probe);
    offsets.add(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - probe);
  }
  const result: number[] = [];
  for (const time of definition.times) {
    const [hour, minute] = time.split(':').map(Number);
    const wall = localDate + hour * 3_600_000 + minute * 60_000;
    for (const offset of offsets) {
      const candidate = wall - offset;
      const parts = localParts(candidate);
      if (parts.year === date.getUTCFullYear() && parts.month === date.getUTCMonth() + 1 && parts.day === date.getUTCDate() &&
        parts.hour === hour && parts.minute === minute) result.push(candidate);
    }
  }
  return result.sort((a, b) => a - b);
}
function localDateOf(at: number) { const value = localParts(at); return Date.UTC(value.year, value.month - 1, value.day); }
/** First occurrence strictly after the supplied instant. */
export function nextRoutineDue(definition: PacificSchedule, after: string | number): string {
  validateRoutineSchedule(definition); const at = instant(after); const start = localDateOf(at);
  for (let day = 0; day <= 8; day++) {
    const next = occurrences(definition, start + day * DAY).find(value => value > at);
    if (next !== undefined) return new Date(next).toISOString();
  }
  throw new Error('The next routine occurrence could not be calculated.');
}
/** Most recent eligible occurrence, coalescing any missed read-only checks. */
export function latestRoutineDue(definition: PacificSchedule, notBefore: string | number, at: string | number): string | null {
  validateRoutineSchedule(definition); const end = instant(at); const floor = instant(notBefore); const start = localDateOf(end);
  for (let day = 0; day <= 8; day++) {
    const latest = occurrences(definition, start - day * DAY).filter(value => value >= floor && value <= end).at(-1);
    if (latest !== undefined) return new Date(latest).toISOString();
  }
  return null;
}
