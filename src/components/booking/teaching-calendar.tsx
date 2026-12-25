import Link from 'next/link';
import { listTutorOccurrences } from '@/modules/booking/queries';
import type { OccurrenceSummary } from '@/modules/booking/public-occurrence';
import { cairoBookingPeriod, formatCairoInstant } from '@/modules/booking/scheduling';
import { bookingCopy as en } from '@/locales/booking';
import { bookingCopy as ar } from '@/locales/ar-transaction/booking';
import { serverSupabase } from '@/server/supabase';
import styles from './teaching-calendar.module.css';

const copy = {
  en: { title: 'Teaching calendar', previous: 'Previous week', next: 'Next week', today: 'This week', empty: 'No sessions', error: 'Your calendar could not be loaded.', retry: 'Try again' },
  ar: { title: 'تقويم الحصص', previous: 'الأسبوع اللي فات', next: 'الأسبوع الجاي', today: 'الأسبوع ده', empty: 'مفيش حصص', error: 'ماقدرناش نحمّل جدولك.', retry: 'حاول تاني' },
};

function shift(day: string, days: number) {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
const weekUrl = (day: string) => `/tutor/schedule?week=${day}`;
type Lesson = Pick<OccurrenceSummary, 'occurrence_id' | 'start_at' | 'end_at' | 'format' | 'state'>;

export async function TeachingCalendar({ week, language }: { week?: string; language: 'en' | 'ar' }) {
  const today = formatCairoInstant(new Date().toISOString()).local_date;
  const day = week && /^(?:19|20)\d\d-\d\d-\d\d$/.test(week) && Number.isFinite(Date.parse(week)) && shift(week, 0) === week ? week : today;
  // Saturday starts the teaching week. All day arithmetic uses civil dates, not elapsed hours in Cairo.
  const first = shift(day, -((new Date(day + 'T00:00:00Z').getUTCDay() + 1) % 7));
  const days = Array.from({ length: 7 }, (_, i) => shift(first, i));
  const { from, to } = cairoBookingPeriod(first, days[6]);
  const labels = copy[language], booking = language === 'ar' ? ar : en;
  const locale = language === 'ar' ? 'ar-EG' : 'en-GB';
  const dates = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
  const weekday = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', weekday: 'short', day: 'numeric' });
  const time = new Intl.DateTimeFormat(locale, { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const byDay = new Map<string, Lesson[]>();
  let unavailable = false;
  try {
    const client = await serverSupabase();
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const page = await listTutorOccurrences(client, { from, to, cursor, limit: 100 });
      for (const { occurrence } of page.items) {
        const key = formatCairoInstant(occurrence.start_at).local_date;
        const batch = byDay.get(key) ?? [];
        batch.push(occurrence);
        byDay.set(key, batch);
      }
      cursor = page.next_cursor;
      if (cursor && seen.has(cursor)) throw new Error('Repeated schedule cursor');
      if (cursor) seen.add(cursor);
    } while (cursor);
  } catch { unavailable = true; }
  return <section className={styles.calendar} aria-labelledby="teaching-calendar-title">
    <header className={styles.header}><div><h2 id="teaching-calendar-title">{labels.title}</h2>
      <p>{dates.formatRange(new Date(first), new Date(days[6]))} · {booking.timezone}</p></div>
      <nav aria-label={labels.title}><Link href={weekUrl(shift(first, -7))}>{labels.previous}</Link>
        <Link href="/tutor/schedule">{labels.today}</Link><Link href={weekUrl(shift(first, 7))}>{labels.next}</Link></nav></header>
    {unavailable ? <p role="alert">{labels.error} <a href={weekUrl(first)}>{labels.retry}</a></p> :
      <ol className={styles.week}>{days.map(date => <li key={date} className={styles.day}>
        <h3><time dateTime={date} aria-current={date === today ? 'date' : undefined}>{weekday.format(new Date(date))}</time></h3>
        {byDay.has(date) ? byDay.get(date)!.map(lesson => <Link key={lesson.occurrence_id} className={styles.lesson} href={`/tutor/schedule?occurrence=${lesson.occurrence_id}`}>
          <strong>{time.format(new Date(lesson.start_at))} – {time.format(new Date(lesson.end_at))}</strong>
          <span>{lesson.format === 'group' ? booking.group : booking.private}</span><small>{booking.states[lesson.state]}</small>
        </Link>) : <span className={styles.empty}>{labels.empty}</span>}
      </li>)}</ol>}
  </section>;
}
