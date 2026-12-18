const releaseDay = Date.parse("2026-12-18");
const dayMs = 86400000;
const dateAt = (offset) => new Date(releaseDay + offset * dayMs).toISOString().slice(0, 10);
const end = new Date(Math.min(Date.now() - dayMs, releaseDay + 28 * dayMs)).toISOString().slice(0, 10);
const url = `https://api.npmjs.org/downloads/range/${dateAt(-28)}:${end}/ytsave`;

try {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`npm Downloads API returned HTTP ${response.status}`);
  const { downloads } = await response.json();
  const daily = new Map(downloads.map(({ day, downloads }) => [day, downloads]));
  const rows = [-28, -21, -14, -7, 1, 8, 15, 22].map((offset, index) => {
    const days = Array.from({ length: 7 }, (_, day) => dateAt(offset + day));
    const counts = days.map((day) => daily.get(day));
    return {
      Period: `${index < 4 ? "Before" : "After"} ${index % 4 + 1}`,
      Start: days[0],
      End: days.at(-1),
      Downloads: counts.every(Number.isSafeInteger)
        ? counts.reduce((sum, count) => sum + count, 0)
        : "Incomplete",
    };
  });
  console.table(rows);

  const before = rows.slice(0, 4);
  const after = rows.slice(4).filter((row) => Number.isSafeInteger(row.Downloads));
  const total = (items) => items.reduce((sum, row) => sum + row.Downloads, 0);
  if (before.every((row) => Number.isSafeInteger(row.Downloads)) && total(before) > 0 && after.length) {
    const baseline = total(before) / before.length;
    const average = total(after) / after.length;
    const change = (average / baseline - 1) * 100;
    console.log(`Weekly average: ${baseline.toFixed(0)} before, ${average.toFixed(0)} after (${change.toFixed(1)}%)`);
  }
  console.log("Totals cover every ytsave version and count downloads rather than unique users.");
} catch (err) {
  const detail = err.cause?.code ? ` (${err.cause.code})` : "";
  console.error(`Could not load npm download data: ${err.message}${detail}`);
  process.exitCode = 1;
}
