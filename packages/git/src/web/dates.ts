const pad2 = (n: number) => String(n).padStart(2, '0');

/** git's ISO 8601 date with the author's offset (`%aI`). */
export function isoDate(timestamp: number, timezoneOffset: number): string {
  // isomorphic-git's offset is minutes west of UTC, like JavaScript's (`-120` is +02:00).
  const east = -timezoneOffset;
  const d = new Date((timestamp + east * 60) * 1000);
  const sign = east >= 0 ? '+' : '-';
  const abs = Math.abs(east);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}
