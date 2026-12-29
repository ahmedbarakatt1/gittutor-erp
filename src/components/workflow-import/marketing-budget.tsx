import { randomUUID } from 'node:crypto';
import { serverSupabase } from '@/server/supabase';
import { getSiteLanguage } from '@/server/site-language';
import { getWorkflowOperations } from '@/modules/workflow-import/operational-queries';
import { marketingLimitsSchema, reportedMarketingSpend } from '@/modules/workflow-import/marketing-budget';
import { formatFinanceAmount, scaledIntegerInput } from '@/modules/shared/format';
import { saveMarketingLimit } from '@/app/admin/finance/budget-action';
import styles from './operational-workspaces.module.css';

export async function MarketingBudget({notice}: {notice?:string}) {
  const client = await serverSupabase(), ar = (await getSiteLanguage()) === 'ar';
  const t = (en:string, arabic:string) => ar ? arabic : en;
  const money = (n:bigint) => formatFinanceAmount(n.toString(),ar?'ar-EG':'en-GB');
  const [limits, operations] = await Promise.all([client.rpc('get_marketing_limits'),getWorkflowOperations(client,'admin').catch(()=>null)]);
  if (!limits.error && limits.data===null) return null;
  const parsed = marketingLimitsSchema.safeParse(limits.data);
  const section = operations?.enabled && operations.role==='owner' ? operations.sections.find(s=>s.key==='campaigns') : null;
  if (limits.error || !parsed.success || !section) return <p role="alert">{t('Marketing budget unavailable.','تعذر تحميل ميزانية التسويق.')}</p>;
  const {totals,excluded} = reportedMarketingSpend(section.records);
  return <section className={styles.workspace} id="marketing-budget"><h2>{t('Marketing budget','ميزانية التسويق')}</h2>
    <p>{t('Limits are saved planning amounts. Spending is paid and pending history from the workbook, not a bank posting. Leave a limit blank if it has not been set.','الحدود مبالغ تخطيطية محفوظة. المصروفات المدفوعة والمعلّقة من ملف التشغيل وليست قيودًا بنكية. اترك الحد فارغًا إن لم يكن محددًا.')}</p>
    {notice==='saved' && <p role="status">{t('Limit saved.','تم حفظ الحد.')}</p>}
    {notice==='conflict' && <p role="alert">{t('Another edit was saved first. Review the latest limit and try again.','تم حفظ تعديل آخر أولًا. راجع الحد الحالي وحاول مرة أخرى.')}</p>}
    {notice==='invalid' && <p role="alert">{t('Limit was not saved. Check the amount and try again.','لم يُحفظ الحد. راجع المبلغ وحاول مرة أخرى.')}</p>}
    {notice==='failed' && <p role="alert">{t('Could not confirm the save. Check the current limit before trying again.','تعذّر تأكيد الحفظ. راجع الحد الحالي قبل المحاولة مرة أخرى.')}</p>}
    {totals.map(({category,paid,pending})=>{
      const current=parsed.data[category], limit=current?.limit_minor ?? null, spent=paid+pending, remaining=limit===null?null:BigInt(limit)-spent;
      const used=limit===null || limit===0 ? null : ((spent*10000n)/BigInt(limit));
      return <fieldset key={category} className={styles.notice}><legend>{category}</legend>
        <dl className={styles.metrics}>{[[t('Paid','مدفوع'),money(paid)],[t('Pending','معلّق'),money(pending)],[t('Total spent','إجمالي المصروفات'),money(spent)],[t('Remaining','المتبقي'),remaining===null?'—':money(remaining)],[t('Used','المستخدم'),used===null?'—':`${used<0n?'-':''}${(used<0n?-used:used)/100n}.${((used<0n?-used:used)%100n).toString().padStart(2,'0')}%`]].map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        {remaining!==null && remaining<0n && <p>{t('Over budget','تجاوز الميزانية')}</p>}
        <form action={saveMarketingLimit} className={styles.tools} key={current?.version??0}>
          <input type="hidden" name="category" value={category}/><input type="hidden" name="version" value={current?.version??0}/><input type="hidden" name="key" value={randomUUID()}/>
          <label>{t('Limit (EGP)','الحد (جنيه)')} <input name="limit" inputMode="decimal" maxLength={32} defaultValue={limit===null?'':scaledIntegerInput(limit,2)}/></label>
          <button className={styles.button}>{t('Save limit','حفظ الحد')}</button>
        </form>
      </fieldset>;
    })}
    <p>{t('Total reported spend across categories','إجمالي المصروفات المسجلة للفئات')}: {money(totals.reduce((sum,r)=>sum+r.paid+r.pending,0n))}</p>
    <details><summary>{t('Workbook expense records','سجلات المصروفات من ملف التشغيل')}</summary>
      <ul>{section.records.filter(row => row.source_table === 'marketing').map(row => <li key={row.id}>
        <strong>{row.title}</strong> · {row.reported_status ?? '—'} · {t('Source row','صف المصدر')} {row.source_row}
        <dl>{row.fields.map(f => <div key={f.key}><dt>{f.label}</dt><dd>{f.value === null ? '—' : f.type === 'money' && typeof f.value === 'number' && Number.isSafeInteger(f.value) ? money(BigInt(f.value)) : String(f.value)}</dd></div>)}</dl>
      </li>)}</ul>
    </details>
    {excluded>0 && <p>{t('Records excluded for an unmatched category, status or amount','سجلات لم تُحتسب بسبب الفئة أو الحالة أو المبلغ')}: {excluded}</p>}
  </section>;
}
