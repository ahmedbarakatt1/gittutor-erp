/** Validate without reserializing: path, query and fragment may be signed. */
export function isSessionLink(value: string): boolean {
  if (value.length > 2048 || !/^https:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value)
    || /[\s\\]/u.test(value) || /\p{Cc}/u.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}
