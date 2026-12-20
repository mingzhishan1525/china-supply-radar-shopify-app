export const DAY = 86400000;
export const dateOf = (time: number) =>
  new Date(time).toISOString().slice(0, 10);
export type Schedule = {
  production: number;
  shipping: number;
  customs: number;
  receiving: number;
  ramp: number;
  buffer: number;
  basis: "calendar" | "weekdays";
  closures: [string, string][];
};
export function validateSchedule(x: Schedule) {
  const isDate = (s: string) =>
    typeof s === "string" &&
    /^\d{4}-\d\d-\d\d$/.test(s) &&
    Number.isFinite(Date.parse(s)) &&
    dateOf(Date.parse(s)) === s;
  if (
    !x ||
    !["calendar", "weekdays"].includes(x.basis) ||
    ![x.production, x.shipping, x.customs, x.receiving, x.ramp, x.buffer].every(
      (n) => Number.isInteger(n) && n >= 0 && n <= 730,
    ) ||
    !Array.isArray(x.closures) ||
    x.closures.length > 60 ||
    !x.closures.every(
      (c) =>
        Array.isArray(c) &&
        c.length === 2 &&
        c.every(isDate) &&
        c[0] <= c[1] &&
        Date.parse(c[1]) - Date.parse(c[0]) <= 366 * DAY,
    )
  )
    throw Error("Invalid schedule");
  return x;
}
export function planDates(start: number, x: Schedule, coverage: number) {
  validateSchedule(x);
  const intervals = x.closures
    .map(([a, b]) => [Date.parse(a), Date.parse(b)])
    .sort((a, b) => a[0] - b[0]);
  const runs: number[][] = [];
  for (const [a, b] of intervals) {
    const last = runs.at(-1);
    if (last && a <= last[1] + DAY) last[1] = Math.max(last[1], b);
    else runs.push([a, b]);
  }
  const finish = (po: number) => {
    let left = x.production,
      d = po,
      closed = 0,
      ramp = x.production
        ? Math.max(
            0,
            ...runs
              .filter(([a, b]) => a <= po && b <= po)
              .map(([, b]) => x.ramp - (po - b) / DAY),
          )
        : 0;
    while (left > 0 || ramp > 0) {
      d += DAY;
      const slot = runs.find(([a, b]) => d >= a && d <= b);
      if (slot) {
        closed += (slot[1] - d) / DAY + 1;
        d = slot[1];
        ramp = x.ramp;
        continue;
      }
      if (ramp) {
        ramp--;
        continue;
      }
      if (x.basis === "weekdays" && [0, 6].includes(new Date(d).getUTCDay()))
        continue;
      left--;
    }
    return { d, closed };
  };
  const po = Date.parse(dateOf(start)),
    result = finish(po);
  const transport = (x.shipping + x.customs + x.receiving) * DAY;
  const deadline = po + coverage * DAY - transport - x.buffer * DAY;
  // A PO placed within a shutdown must still wait for any remaining restart buffer.
  // Search backwards over working days, skipping whole closed ranges.
  let latest = deadline;
  if (x.production) {
    let n = x.production;
    while (n > 0) {
      const block = runs.find(
        ([a, b]) => latest >= a && latest <= b + x.ramp * DAY,
      );
      if (block) {
        latest = block[0] - DAY;
        continue;
      }
      if (
        x.basis === "calendar" ||
        ![0, 6].includes(new Date(latest).getUTCDay())
      )
        n--;
      latest -= DAY;
    }
  }
  return {
    theoretical: dateOf(po + x.production * DAY),
    completion: dateOf(result.d),
    arrival: dateOf(result.d + transport),
    latest: dateOf(latest),
    closedDays: result.closed,
    windowDays: (latest - po) / DAY,
  };
}
export type Period = {
  start: number;
  end: number;
  quantity: number | null;
  units: number;
};
export function demand(
  units: number,
  days: number,
  periods: Period[],
  complete = true,
  newItem = false,
) {
  const duration = days * DAY;
  if (
    !Number.isFinite(duration) ||
    duration <= 0 ||
    !Number.isFinite(units) ||
    units < 0
  )
    throw Error("Invalid window");
  let available = 0,
    empty = 0,
    matched = 0,
    end = 0;
  for (const p of [...periods].sort((a, b) => a.start - b.start)) {
    if (
      ![p.start, p.end, p.units].every(Number.isFinite) ||
      p.units < 0 ||
      p.start < end ||
      p.end <= p.start ||
      p.end > duration ||
      (p.quantity !== null && !Number.isFinite(p.quantity))
    )
      throw Error("Invalid observed interval");
    end = p.end;
    if (p.quantity === null) continue;
    if (p.quantity > 0) {
      available += p.end - p.start;
      matched += p.units;
    } else empty += p.end - p.start;
  }
  if (matched > units) throw Error("Unmatched sales");
  const calendar = units / days,
    completeness = (available + empty) / duration;
  const reason = !complete
    ? "INCOMPLETE_SALES"
    : newItem
      ? "NEW_SKU"
      : !completeness
        ? "UNKNOWN_STOCK_DURATION"
        : completeness < 1
          ? "GAPS_IN_OBSERVATIONS"
          : !available
            ? "NO_IN_STOCK_TIME"
            : available < DAY
              ? "INSUFFICIENT_DURATION"
              : null;
  const inStock = reason ? null : (matched * DAY) / available;
  return {
    calendar,
    inStock,
    used: inStock ?? calendar,
    days,
    observedDays: available / DAY,
    completeness,
    reason,
    basis: reason ? "CALENDAR" : "IN_STOCK",
    confidence: reason ? "LOW" : "OBSERVED",
    stock: !completeness
      ? "UNKNOWN"
      : empty && available
        ? "PARTIAL"
        : empty
          ? "OUT_OF_STOCK"
          : "IN_STOCK",
  };
}
