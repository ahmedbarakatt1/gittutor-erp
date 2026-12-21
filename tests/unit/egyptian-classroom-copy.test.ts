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

test('a learner sees a session meeting and joins from a saved session link', () => {
  expect(englishRoom.title).toBe('Session meeting');
  expect(englishRoom.linkLabel).toBe('Session link');
  expect(englishRoom.saveLink).toBe('Save session link');
  expect(englishRoom.linkSaved).toBe('Session link saved.');
  expect(englishRoom.join).toBe('Join session');
  expect(room.title).toBe('اجتماع الحصة');
  expect(room.linkLabel).toBe('لينك الحصة');
  expect(room.saveLink).toBe('احفظ لينك الحصة');
  expect(room.linkSaved).toBe('لينك الحصة اتحفظ.');
  expect(room.join).toBe('ادخل الحصة');
  expect(room.reasons.NOT_CONFIRMED).toContain('حالة الحجز');
  expect(Object.keys(room.status).sort()).toEqual(['not_requested', 'ready', 'revoked']);
  expect(Object.keys(room.reasons).sort()).toEqual(['ACCESS_REVOKED', 'INSTRUCTOR_LINK_REQUIRED', 'NOT_CONFIRMED', 'SESSION_ENDED']);
  expect(Object.keys(englishRoom.status).sort()).toEqual(Object.keys(room.status).sort());
  expect(Object.keys(englishRoom.reasons).sort()).toEqual(Object.keys(room.reasons).sort());
  expect(`${room.title} ${room.linkLabel} ${room.linkHint} ${room.linkSaved} ${room.join}`).not.toContain('Google');
  expect(`${englishRoom.title} ${englishRoom.linkLabel} ${englishRoom.linkHint} ${englishRoom.linkSaved} ${englishRoom.join}`).not.toContain('Google');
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
