import type { SiteLanguage } from '../language';

const labels: Record<string, string> = {
  "min ·": "دقيقة ·",
  "min.": "دقيقة",
  "Request a new session": "اطلب حصة جديدة",
  "min": "دقيقة",
  "Try again": "حاول تاني",
  "Refresh accounts": "حدّث الحسابات",
  "Last verified": "آخر فحص",
  "Manage": "إدارة",
  "This account belongs to a different provider mode.": "رُبط هذا الحساب في وضع تشغيل مختلف عن الوضع الحالي.",
  "Cash close investigations": "مراجعة فروق الإقفال النقدي",
  "Original statement comparisons stay unchanged. Resolve a difference after independently recorded source transactions bring the original control into balance. Later historical postings can reopen it.": "تُحفظ مقارنة كشف الحساب الأصلية. يمكن إغلاق الفرق بعد تسجيل المعاملات من مصادر مستقلة وتطابق الرصيد مع الكشف. وقد يُفتح الفرق مجددًا عند تسجيل معاملات لاحقة بأثر رجعي.",
  "No cash comparisons have been recorded.": "لم تُسجّل أي مطابقات نقدية بعد.",
  "Owner": "المالك",
  "· Account": "· الحساب",
  "Statement at": "تاريخ كشف الحساب",
  "· Original difference": "· الفرق الأصلي",
  "· Current difference": "· الفرق الحالي",
  "Resolution": "التسوية",
  "Review sources and resolve": "مراجعة المعاملات وتسوية الفرق",
  "No later settled source postings affect this control yet. Record the actual verified collection, refund, expense or payout correction first.": "لم تُسجّل بعد معاملات مسوّاة لاحقة تؤثر في هذه المطابقة. سجّل أولًا عملية التحصيل أو رد المبلغ أو المصروف أو تصحيح الصرف بعد التحقّق منها.",
  "Source": "المصدر",
  "· Effective": "· تاريخ السريان",
  "Resolve evidenced difference": "تسوية الفرق وفق المستندات",
  "Resolution saved with its actual source transactions. Original comparison retained.": "حُفظت التسوية مع المعاملات التي تستند إليها، وتبقى المقارنة الأصلية محفوظة.",
  "Investigation and resolution": "المراجعة والتسوية",
  "Independent resolution evidence": "المستندات المستقلة المؤيدة للتسوية",
  "The current ledger still differs from the observed statement. Source reconciliation is required before closure.": "لا يزال رصيد الدفتر مختلفًا عن الرصيد الوارد في الكشف. طابِق المعاملات مع مصادرها قبل إغلاق المراجعة.",
  "Tutor advances": "سُلف المدرّسين",
  "Gross tutor payables": "إجمالي مستحقات المدرّسين",
  "Each tutor retains their own balance. An advance cannot reduce another tutor’s payable.": "لكل مدرّس رصيد مستقل. لا تُخصم سلفة مدرّس من مستحقات مدرّس آخر.",
  "Underlying tutor ledger entries": "القيود التي يستند إليها رصيد المدرّس",
  "Cancellation and reassignment awards": "تعويضات الإلغاء وإعادة إسناد الجلسات",
  "Amounts come from the accepted compensation decision. Posting an award recognizes the obligation once.": "تُحدّد المبالغ وفق قرار التعويض المقبول. يُسجّل الالتزام مرة واحدة عند ترحيل التعويض.",
  "Posted": "تم الترحيل",
  "Awaiting posting": "بانتظار الترحيل",
  "Post accepted award": "ترحيل التعويض المعتمد",
  "Award posted.": "رُحّل التعويض.",
  "Posting reason": "سبب الترحيل"
};

export function transactionLabel(language: SiteLanguage, english: string) {
  return language === 'ar' ? labels[english] ?? english : english;
}
