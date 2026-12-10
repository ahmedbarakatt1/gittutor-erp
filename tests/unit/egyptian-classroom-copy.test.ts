import { expect, test } from 'vitest';
import { bookingCopy as booking } from '../../src/locales/ar-transaction/booking';
import { bookingStaffCopy as schedule } from '../../src/locales/ar-transaction/booking-staff';
import { catalogCopy as catalog } from '../../src/locales/ar-transaction/catalog';
import { fileCopy as files } from '../../src/locales/ar-transaction/files';
import { meetingCopy as room } from '../../src/locales/ar-transaction/meetings';
import { packageCopy as packages } from '../../src/locales/ar-transaction/packages';
import { quizCopy as quiz } from '../../src/locales/ar-transaction/quizzes';
import { arabicStaffPack, staffText } from '../../src/locales/ar-staff';
import { meetingCopy as englishRoom } from '../../src/locales/meetings';
import { quizCopy as englishQuiz } from '../../src/locales/quizzes';

test('a learner sees a preview rather than an invitation to a simulated class', () => {
  expect(room.title).toBe('غرفة الحصة');
  expect(room.preview).toContain('معاينة');
  expect(room.previewDescription).toContain('مش اجتماع مباشر');
  expect(room.live).toBe('Google Meet');
  expect(room.reasons.NOT_CONFIRMED).toContain('حالة الحجز');
});

test('tutor calendar headings and staff recovery steps use the same labels as their destinations', () => {
  expect(staffText('ar', englishRoom.tutorCalendarDescription)).toBe(room.tutorCalendarDescription);
  expect(staffText('ar', englishRoom.dashboardOpen)).toBe(room.dashboardOpen);
  expect(room.attentionNext).toContain(room.integrations);
  expect(room.reasons.CALENDAR_ORGANIZER_CAPACITY).toContain('الفريق');
  expect(room.states.preview_connected).toContain('للاختبار فقط');
  expect(staffText('en', englishRoom.dashboardOpen)).toBe(englishRoom.dashboardOpen);
});

test('lesson selection and teaching schedules use the same classroom vocabulary as packages and terms', () => {
  expect(booking.private).toBe('حصة فردية');
  expect(booking.group).toBe('حصة جماعية');
  expect(packages.privateFormat).toBe(booking.private);
  expect(catalog.formats.private).toBe(booking.private);
  expect(schedule.roster).toBe('طلاب الحصة');
  expect(booking.tutor).toBe('المدرّس');
  expect(booking.acceptSaved).toContain('لسه مش مؤكّد');
  expect(packages.reservedSaved).toContain('مش إثبات دفع');
});

test('a tutor publishes classroom files deliberately and only authorized families see grades', () => {
  expect(files.sharedDescription).toContain('الرفع لوحده');
  expect(files.privateDescription).toContain('باقي طلاب المجموعة');
  expect(quiz.audience).toContain('حجزهم مؤكّد');
  expect(quiz.privateGrade).toContain('ولي الأمر');
  expect(arabicStaffPack(englishQuiz)).toEqual(quiz);
  expect(staffText('ar', englishQuiz.tutorIntro)).toBe(quiz.tutorIntro);
});
