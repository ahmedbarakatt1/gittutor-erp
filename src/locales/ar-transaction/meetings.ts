const number = new Intl.NumberFormat('ar-EG');

export const meetingCopy = {
  title: "اجتماع الحصة", starts: "باقي على الحصة", scheduledNow: "جه موعد الحصة.", ended: "موعد الحصة خلص.", refresh: "تحديث حالة الاجتماع", refreshShort: "تحديث", loading: "بنراجع حالة اجتماع الحصة…", failed: "مش قادرين نعرض تفاصيل اجتماع الحصة. اضغط «تحديث» وحاول تاني.",
  join: "ادخل الحصة", joining: "بنتأكد من صلاحية الدخول…", saveLink: "احفظ لينك الحصة", linkLabel: "لينك الحصة", linkHint: "الصق لينك https للحصة. انت والطالب هتدخلوا من زرار «ادخل الحصة».", linkSaved: "لينك الحصة اتحفظ.", clearLink: "امسح اللينك", linkCleared: "لينك الحصة اتمسح.",
  status: { not_requested: "لسه مفيش لينك للحصة", ready: "تقدر تدخل الحصة", revoked: "صلاحية الدخول اتلغت" } as Record<string, string>,
  reasons: {
    NOT_CONFIRMED: "راجع حالة الحجز. تقدر تدخل الحصة بعد تأكيد الحجز.",
    INSTRUCTOR_LINK_REQUIRED: "المدرّس لسه محطّش لينك الحصة.",
    ACCESS_REVOKED: "صلاحية دخول الحصة اتلغت. لو لسه عندك حصة، راجع الحجز أو تواصل مع الدعم.",
    SESSION_ENDED: "وقت الدخول للحصة دي خلص.",
  } as Record<string, string>,
  integrations: "الخدمات المرتبطة", integrationDescription: "إدارة صلاحيات الملفات وفحصها وقنوات التواصل.",
  countdown: (days: number, hours: number, minutes: number) => `${days ? `${number.format(days)} ي · ` : ''}${number.format(hours)} س · ${number.format(minutes)} د`,
};
