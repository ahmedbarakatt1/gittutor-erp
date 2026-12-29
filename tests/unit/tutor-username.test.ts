import { expect, test } from 'vitest';
import { loginInput, signupInput } from '@/server/http';

test('username login normalizes ASCII case, excludes reserved or mixed identifiers and never authorizes signup', () => {
  const input = { username: '  Tutor.Salma  ', password: 'synthetic-only-not-a-secret' };
  expect(loginInput.safeParse(input)).toMatchObject({ success: true, data: { username: 'tutor.salma' } });
  expect(signupInput.safeParse(input).success).toBe(false);
  for (const username of ['admin', 'tutor.a@foo.com', 'tutor..a', 'tutor.إسم', 'tutor.','tutor.Kim', 'a'.repeat(33)]) {
    expect(loginInput.safeParse({ ...input, username }).success).toBe(false);
  }
  expect(loginInput.safeParse({ ...input, email: 'other@example.test' }).success).toBe(false);
  expect(loginInput.safeParse({ ...input, role: 'admin' }).success).toBe(false);
});
