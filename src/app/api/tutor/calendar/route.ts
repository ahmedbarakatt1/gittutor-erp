import { readTutorCalendar, updateTutorCalendar } from '@/server/tutor-calendar-http';

export const runtime = 'nodejs';
export const GET = readTutorCalendar;
export const POST = updateTutorCalendar;
