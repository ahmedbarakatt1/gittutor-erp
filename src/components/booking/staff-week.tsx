import Link from 'next/link';
import { listAdminOccurrences, type AdminOccurrence } from '@/modules/booking/queries';
import { cairoBookingPeriod, formatCairoInstant } from '@/modules/booking/scheduling';
import { getWorkflowImport } from '@/modules/workflow-import/queries';
import { serverSupabase } from '@/server/supabase';
import styles from '../workflow-import/operational-workspaces.module.css';

function shift(date: string, days: number) {
  const value = new Date(date + 'T12:00:00Z');
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
const hiddenStatus = /^(cancell?ed|rescheduled)$/i;

export async function StaffWeek({ week, include, language }: { week?: string; include: boolean; language: 'ar' | 'en' }) {
  const ar = language === 'ar';
  const t = (en: string, arabic: string) => ar ? arabic : en;
  const today = formatCairoInstant(new Date().toISOString()).local_date;
  const day = typeof week === 'string' && /^(19|20)\d\d-\d\d-\d\d$/.test(week) && Number.isFinite(Date.parse(week)) && shift(week, 0) === week ? week : today;
  const first = shift(day, -((new Date(day + 'T12:00:00Z').getUTCDay() + 1) % 7));
  const days = Array.from({length: 7}, (_, i) => shift(first, i));
  const period = cairoBookingPeriod(first, days[6]);
  const client = await serverSupabase();
  async function liveWeek() {
    let cursor: string | null = null;
    const seen = new Set<string>(), items: AdminOccurrence[] = [];
    do {
      const page = await listAdminOccurrences(client, {...period, cursor, limit: 100});
      items.push(...page.items); cursor = page.next_cursor;
      if (cursor && seen.has(cursor)) throw Error('Repeated cursor');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return items;
  }
  // Read inside the verified admin route. The archive RPC separately requires ownership.
  // Render only schedule fields; never pass the full workbook into a client component.
  const [live, archive] = await Promise.allSettled([liveWeek(), getWorkflowImport(client)]);
  const history = archive.status === 'fulfilled' ? archive.value?.snapshot.tables.sessions.rows ?? [] : [];
  const weekRows = history.filter(({values: v}) => typeof v.col_a === 'string' && days.includes(v.col_a) && (include || !hiddenStatus.test(String(v.col_i).trim())))
    .sort((a,b) => String(a.values.col_c ?? 'zz').localeCompare(String(b.values.col_c ?? 'zz')) || a.source_row - b.source_row);
  const link = (day: string) => `/admin/schedule?week=${day}${include ? '&include=1' : ''}#staff-week`;
  const title = t('Staff weekly schedule','جدول الأسبوع للإدارة');
  const notSent = weekRows.filter(({values:v})=>String(v.col_i).toLowerCase()==='scheduled' && v.col_m === false).length;
  return <section className={styles.workspace} id="staff-week" aria-label={title}><h2>{title}</h2>
    <p>{t('Saturday to Friday · Cairo time','من السبت للجمعة · بتوقيت القاهرة')} · {first} – {days[6]}</p>
    <nav className={styles.tools}><Link href={link(shift(first,-7))}>{t('Previous week','الأسبوع السابق')}</Link><Link href={link(today)}>{t('This week','هذا الأسبوع')}</Link><Link href={link(shift(first,7))}>{t('Next week','الأسبوع التالي')}</Link></nav>
    <form className={styles.tools} action="/admin/schedule#staff-week" method="get"><label>{t('Week containing','الأسبوع الذي يشمل')} <input type="date" name="week" defaultValue={day} required /></label><label><input type="checkbox" name="include" value="1" defaultChecked={include}/> {t('Include canceled or rescheduled','عرض الحصص الملغاة أو المؤجلة')}</label><button className={styles.button}>{t('Show week','عرض الأسبوع')}</button></form>
    {live.status === 'rejected' && <p role="alert">{t('Live schedule unavailable.','تعذر تحميل الجدول المباشر.')}</p>}
    {archive.status === 'rejected' && <p role="alert">{t('Workbook history unavailable.','تعذر تحميل سجل الملف.')}</p>}
    {archive.status === 'fulfilled' && archive.value && <p>{t('Workbook sessions','حصص الملف')}: {weekRows.length} · {t('Scheduled and marked not sent','مجدولة ومحددة كغير مُرسلة')}: {notSent}</p>}
    {days.map(date => {
      const booked = live.status === 'fulfilled' ? live.value.filter(({occurrence:o})=>formatCairoInstant(o.start_at).local_date===date && (include || o.state!=='cancelled')) : [];
      const reported = weekRows.filter(({values:v})=>v.col_a===date);
      return <section key={date}><h3>{new Intl.DateTimeFormat(ar?'ar-EG':'en-GB',{weekday:'long',day:'numeric',month:'short',timeZone:'UTC'}).format(new Date(date+'T12:00:00Z'))}</h3>
        {booked.length>0 && <><h4>{t('Live lessons','الحصص الفعلية')}</h4><ul>{booked.map(({occurrence:o,roster})=><li key={o.occurrence_id}><Link href={`/admin/schedule?occurrence=${o.occurrence_id}#new-activity`}>{formatCairoInstant(o.start_at).local_time}–{formatCairoInstant(o.end_at).local_time} · {o.tutor.display_name}</Link> · {o.state} · {roster.map(r=>r.display_name).join('، ')}</li>)}</ul></>}
        {reported.length>0 && <><h4>{t('Reported workbook sessions','الحصص المسجلة في الملف')}</h4><ul>{reported.map(({source_row,values:v})=><li key={source_row}><strong>{String(v.col_f??'—')}</strong> · {String(v.col_c??'—')}–{String(v.col_d??'—')} · {String(v.col_e??'—')} · {String(v.col_h??'—')} · {String(v.col_i??'—')}
          <div>{[v.col_g,v.col_n,v.col_l,v.col_ag].filter(x=>typeof x==='string' && x.trim()).map(String).join(' · ')} · {t('Sent to student','أُرسلت للطالب')}: {v.col_m===true?t('Yes','نعم'):v.col_m===false?t('No','لا'):'—'}</div></li>)}</ul></>}
        {!booked.length && !reported.length && live.status==='fulfilled' && archive.status==='fulfilled' && <p>{t('No sessions','لا توجد حصص')}</p>}</section>;
    })}</section>;
}
