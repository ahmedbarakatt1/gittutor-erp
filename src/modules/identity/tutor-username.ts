import { z } from 'zod';

// Validate ASCII before folding case. This namespace is reserved for admin-issued tutor logins.
export const tutorUsername = z.string().trim().max(32).regex(/^tutor\.[a-z0-9]+(?:\.[a-z0-9]+)*$/i).toLowerCase();
export const tutorCode = z.string().trim().regex(/^[A-Za-z0-9_-]{24}$/);
export const activateTutor = z.object({ username: tutorUsername, code: tutorCode, email: z.email().max(254).toLowerCase() }).strict();
