/**
 * Turns a prescribed regimen into an actual call schedule.
 *
 * The reminder times are not written on the prescription — they are derived.
 * "1 tab BD x 10 days" from a 20/6 visit means 20 doses across 10 days, a
 * run-out on day 10, and a refill nudge two days before that.
 */

export type Frequency = { code: string; label: string; timesPerDay: number; slots: string[] };

const FREQUENCIES: Frequency[] = [
  { code: "OD", label: "once a day", timesPerDay: 1, slots: ["09:00"] },
  { code: "BD", label: "twice a day", timesPerDay: 2, slots: ["09:00", "21:00"] },
  { code: "TDS", label: "three times a day", timesPerDay: 3, slots: ["09:00", "15:00", "21:00"] },
  { code: "TID", label: "three times a day", timesPerDay: 3, slots: ["09:00", "15:00", "21:00"] },
  { code: "QID", label: "four times a day", timesPerDay: 4, slots: ["08:00", "12:00", "16:00", "20:00"] },
  { code: "HS", label: "at bedtime", timesPerDay: 1, slots: ["22:00"] },
  { code: "SOS", label: "only when needed", timesPerDay: 0, slots: [] },
  { code: "STAT", label: "immediately, once", timesPerDay: 1, slots: ["now"] },
];

const REFILL_BUFFER_DAYS = 2;
const CALL_WINDOW = { earliest: 8, latest: 21 }; // never ring someone at 6am

export function parseFrequency(raw: string | undefined | null): Frequency {
  const s = (raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const direct = FREQUENCIES.find((f) => s.includes(f.code));
  if (direct) return direct;

  // Numeric forms doctors also use: 1-0-1, 1-1-1, 0-0-1
  const dashes = (raw ?? "").match(/(\d)\s*-\s*(\d)\s*-\s*(\d)/);
  if (dashes) {
    const active = dashes.slice(1).map(Number);
    const count = active.filter((n) => n > 0).length;
    const allSlots = ["09:00", "15:00", "21:00"];
    const slots = allSlots.filter((_, i) => active[i] > 0);
    const match = FREQUENCIES.find((f) => f.timesPerDay === count && f.code !== "HS");
    return { code: dashes[0], label: match?.label ?? `${count} times a day`, timesPerDay: count, slots };
  }
  return { code: "OD", label: "once a day", timesPerDay: 1, slots: ["09:00"] };
}

export function parseDurationDays(raw: string | undefined | null): number | null {
  if (!raw) return null;
  const s = raw.toLowerCase();
  const m = s.match(/(\d+)\s*(day|din|d\b|week|hafta|w\b|month|mahina|m\b)/);
  if (!m) {
    const bare = s.match(/^\s*(\d+)\s*$/);
    return bare ? Number(bare[1]) : null;
  }
  const n = Number(m[1]);
  if (m[2].startsWith("w") || m[2].startsWith("haf")) return n * 7;
  if (m[2].startsWith("m") && m[2] !== "m") return n * 30;
  return n;
}

export type Medication = {
  name: string;
  strength?: string;
  frequency?: string;
  duration?: string;
};

export type Reminder = {
  kind: "dose" | "refill" | "appointment";
  medication?: string;
  at: string; // ISO
  message: string;
};

function addDays(d: Date, n: number) {
  const out = new Date(d);
  out.setDate(out.getDate() + n);
  return out;
}

function atTime(day: Date, hhmm: string) {
  const [h, m] = hhmm.split(":").map(Number);
  const out = new Date(day);
  out.setHours(Math.min(Math.max(h, CALL_WINDOW.earliest), CALL_WINDOW.latest), m ?? 0, 0, 0);
  return out;
}

export type ScheduleResult = {
  reminders: Reminder[];
  summary: { medication: string; label: string; totalDoses: number; runsOutOn: string | null }[];
};

/**
 * Build the full reminder plan. `startDate` defaults to today because the visit
 * date is one of the fields OCR gets wrong most often — we confirm it with the
 * patient rather than silently trusting it.
 */
export function buildSchedule(
  medications: Medication[],
  opts: { startDate?: Date; followUp?: string | null; horizonDays?: number } = {}
): ScheduleResult {
  const start = opts.startDate ?? new Date();
  // A 7-drug script over 14 days generates ~140 calls, which is true but useless
  // to look at. Show the next few days; the run-out and refill maths still use
  // the full prescribed duration.
  const horizon = opts.horizonDays ?? 3;
  const reminders: Reminder[] = [];
  const summary: ScheduleResult["summary"] = [];

  for (const med of medications) {
    const freq = parseFrequency(med.frequency);
    const days = parseDurationDays(med.duration);
    const label = `${freq.label}${days ? ` for ${days} days` : ""}`;

    if (freq.timesPerDay === 0) {
      summary.push({ medication: med.name, label: freq.label, totalDoses: 0, runsOutOn: null });
      continue;
    }

    const activeDays = days ?? horizon;
    const shown = Math.min(activeDays, horizon);

    for (let day = 0; day < shown; day++) {
      for (const slot of freq.slots) {
        if (slot === "now") continue;
        const when = atTime(addDays(start, day), slot);
        if (when < new Date()) continue; // don't schedule the past
        reminders.push({
          kind: "dose",
          medication: med.name,
          at: when.toISOString(),
          message: `Time for your ${med.name}${med.strength ? ` ${med.strength}` : ""}.`,
        });
      }
    }

    let runsOutOn: string | null = null;
    if (days) {
      const runOut = addDays(start, days);
      runsOutOn = runOut.toISOString();
      const refillAt = atTime(addDays(runOut, -REFILL_BUFFER_DAYS), "11:00");
      if (refillAt > new Date()) {
        reminders.push({
          kind: "refill",
          medication: med.name,
          at: refillAt.toISOString(),
          message: `Your ${med.name} runs out in ${REFILL_BUFFER_DAYS} days. Shall I help you reorder?`,
        });
      }
    }

    summary.push({
      medication: med.name,
      label,
      totalDoses: days ? days * freq.timesPerDay : 0,
      runsOutOn,
    });
  }

  if (opts.followUp) {
    const parsed = parseDurationDays(opts.followUp);
    const when = parsed ? atTime(addDays(start, parsed - 1), "11:00") : null;
    if (when && when > new Date()) {
      reminders.push({
        kind: "appointment",
        at: when.toISOString(),
        message: `Your follow-up with the doctor is tomorrow. Shall I remind you in the morning?`,
      });
    }
  }

  reminders.sort((a, b) => a.at.localeCompare(b.at));
  return { reminders, summary };
}
