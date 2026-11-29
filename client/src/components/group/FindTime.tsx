import { useEffect, useId, useMemo, useState } from "react";
import { CalendarPlus, CalendarSearch, CircleAlert, Clock, Search, Users } from "lucide-react";
import { api, errorMessage } from "../../api";
import { addDays, dayStartIso, hourLabel, todayInZone } from "../../calendar";
import { CATEGORIES, CATEGORY_INFO } from "../../categories";
import { userAvatarUrl } from "../../discord";
import { formatDuration, formatRange, useTimezone } from "../../time";
import type { Presence } from "../../status";
import { PresenceDot } from "../PresenceDot";
import StatusBadge from "../StatusBadge";
import Alert from "../ui/Alert";
import Avatar from "../ui/Avatar";
import Badge from "../ui/Badge";
import Button from "../ui/Button";
import Card from "../ui/Card";
import Field from "../ui/Field";
import { EmptyState } from "../ui/States";
import GroupCalendar from "./GroupCalendar";
import type { GroupDetailData, Member, OverlapWindow } from "./types";

// Limits mirror the server (services/overlap.ts)
const DEFAULT_MIN_MINUTES = "30";
const MAX_MIN_MINUTES = 24 * 60;
const DEFAULT_RANGE_DAYS = 14;
const MAX_RANGE_DAYS = 60;
const MAX_RESULTS = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

const START_HOURS = Array.from({ length: 24 }, (_, h) => h);
const END_HOURS = Array.from({ length: 24 }, (_, h) => h + 1);
const endHourLabel = (h: number) => (h === 24 ? "Midnight" : hourLabel(h));

type Search = {
  category: string;
  minMinutes: string;
  fromDate: string;
  // Inclusive: the search runs to the end of this day
  toDate: string;
  userIds: string[];
  // null: everyone selected must be free
  minMembers: number | null;
  hours: { startHour: number; endHour: number } | null;
};
type FieldErrors = Partial<Record<"members" | "minMinutes" | "range" | "hours", string>>;

function validate(s: Search, today: string): FieldErrors {
  const errors: FieldErrors = {};
  const minutes = Number(s.minMinutes);
  if (s.userIds.length === 0) errors.members = "Select at least one member.";
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MIN_MINUTES) {
    errors.minMinutes = `Enter a whole number of minutes from 1 to ${MAX_MIN_MINUTES}.`;
  }
  if (!s.fromDate || !s.toDate) errors.range = "Choose both dates.";
  else if (s.toDate < s.fromDate) errors.range = "The end date must be on or after the start date.";
  else if (s.toDate < today) errors.range = "Choose dates that aren't all in the past.";
  else if ((Date.parse(s.toDate) - Date.parse(s.fromDate)) / DAY_MS + 1 > MAX_RANGE_DAYS) {
    errors.range = `Search at most ${MAX_RANGE_DAYS} days at a time.`;
  }
  if (s.hours && s.hours.startHour === s.hours.endHour) errors.hours = "Choose different start and end hours.";
  return errors;
}

function toParams(s: Search, tz: string) {
  const params = new URLSearchParams({
    category: s.category,
    minMinutes: s.minMinutes,
    from: dayStartIso(s.fromDate, tz),
    to: dayStartIso(addDays(s.toDate, 1), tz),
    userIds: s.userIds.join(","),
  });
  if (s.minMembers !== null && s.minMembers < s.userIds.length) params.set("minMembers", String(s.minMembers));
  if (s.hours) {
    params.set("startHour", String(s.hours.startHour));
    params.set("endHour", String(s.hours.endHour));
    params.set("tz", tz);
  }
  return params;
}

export default function FindTime({
  group,
  presenceOf,
  onCreateSession,
}: {
  group: GroupDetailData;
  presenceOf: (m: Member) => Presence | null;
  onCreateSession: (w: OverlapWindow, category?: string) => void;
}) {
  const tz = useTimezone();
  const today = useMemo(() => todayInZone(tz), [tz]);
  const membersLegend = useId();
  const allIds = useMemo(() => group.members.map((m) => m.userId), [group.members]);
  const nameOf = useMemo(() => new Map(group.members.map((m) => [m.userId, m.user.username])), [group.members]);

  const [category, setCategory] = useState("ALL");
  const [minMinutes, setMinMinutes] = useState(DEFAULT_MIN_MINUTES);
  const [fromDate, setFromDate] = useState(today);
  const [toDate, setToDate] = useState(() => addDays(today, DEFAULT_RANGE_DAYS - 1));
  const [checked, setChecked] = useState<Set<string>>(() => new Set(allIds));
  const [minMembers, setMinMembers] = useState<number | null>(null);
  const [useHours, setUseHours] = useState(false);
  const [startHour, setStartHour] = useState(18);
  const [endHour, setEndHour] = useState(24);

  const [windows, setWindows] = useState<OverlapWindow[] | null>(null);
  const [error, setError] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  // The search the current results came from (for the session category and labels)
  const [searched, setSearched] = useState<Search | null>(null);

  // "At least N" can't exceed the number of people selected
  const effectiveMin = minMembers !== null && minMembers < checked.size ? minMembers : null;

  // Everyone, any category, 30+ minutes, next two weeks: shown as soon as the tab opens
  useEffect(() => {
    let cancelled = false;
    const initial: Search = {
      category: "ALL",
      minMinutes: DEFAULT_MIN_MINUTES,
      fromDate: today,
      toDate: addDays(today, DEFAULT_RANGE_DAYS - 1),
      userIds: allIds,
      minMembers: null,
      hours: null,
    };
    api<OverlapWindow[]>(`/api/groups/${group.id}/overlaps?${toParams(initial, tz)}`).then(
      (data) => {
        if (cancelled) return;
        setWindows(data);
        setSearched(initial);
      },
      (err) => !cancelled && setError(errorMessage(err))
    );
    return () => {
      cancelled = true;
    };
  }, [group.id, allIds, today, tz]);

  function toggle(userId: string) {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  }

  async function search() {
    const s: Search = {
      category,
      minMinutes,
      fromDate,
      toDate,
      // Keep the group's member order
      userIds: allIds.filter((id) => checked.has(id)),
      minMembers: effectiveMin,
      hours: useHours ? { startHour, endHour } : null,
    };
    const errors = validate(s, today);
    setFieldErrors(errors);
    if (Object.keys(errors).length) return;

    setError("");
    try {
      setWindows(await api<OverlapWindow[]>(`/api/groups/${group.id}/overlaps?${toParams(s, tz)}`));
      setSearched(s);
    } catch (err) {
      // The form keeps what was entered so it can be adjusted and retried
      setError(errorMessage(err));
    }
  }

  const sessionCategory = searched && searched.category !== "ALL" ? searched.category : undefined;
  const partial = searched?.minMembers != null;
  const names = (ids: string[]) => ids.map((id) => nameOf.get(id) ?? "Former member").join(", ");

  return (
    <div className="page-stack">
      <Card
        title="Find shared free time"
        description="Windows when the selected members are free, with busy time left out. Times are in your timezone."
      >
        <form className="stack" onSubmit={(e) => e.preventDefault()}>
          <fieldset className="fieldset" aria-describedby={fieldErrors.members ? `${membersLegend}-error` : undefined}>
            <legend id={membersLegend}>Who to include</legend>
            <div className="chip-list">
              {group.members.map((m) => (
                <label key={m.userId} className="member-chip">
                  <input type="checkbox" checked={checked.has(m.userId)} onChange={() => toggle(m.userId)} />
                  <Avatar
                    src={userAvatarUrl(m.user.discordId, m.user.avatar, 48)}
                    name={m.user.username}
                    size={22}
                    badge={presenceOf(m) && <PresenceDot presence={presenceOf(m)} size={8} />}
                  />
                  <span className="truncate">{m.user.username}</span>
                  <StatusBadge status={m.user.status} compact />
                </label>
              ))}
            </div>
            <div className="cluster chip-actions">
              <Button variant="ghost" size="sm" onClick={() => setChecked(new Set(allIds))}>
                Select all
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setChecked(new Set())}>
                Clear
              </Button>
            </div>
            {fieldErrors.members && (
              <span id={`${membersLegend}-error`} className="field-error" role="alert">
                <CircleAlert size={13} aria-hidden />
                {fieldErrors.members}
              </span>
            )}
          </fieldset>

          <div className="form-row">
            <Field label="How many need to be free">
              {(props) => (
                <select
                  {...props}
                  className="select"
                  value={effectiveMin ?? "all"}
                  disabled={checked.size < 2}
                  onChange={(e) => setMinMembers(e.target.value === "all" ? null : Number(e.target.value))}
                >
                  <option value="all">Everyone selected ({checked.size})</option>
                  {Array.from({ length: Math.max(0, checked.size - 1) }, (_, i) => checked.size - 1 - i).map((n) => (
                    <option key={n} value={n}>
                      At least {n} of {checked.size}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Category">
              {(props) => (
                <select {...props} className="select" value={category} onChange={(e) => setCategory(e.target.value)}>
                  <option value="ALL">Any category</option>
                  {CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {CATEGORY_INFO[c].label}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Minimum length" hint="In minutes" error={fieldErrors.minMinutes}>
              {(props) => (
                <input
                  {...props}
                  className="input"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={MAX_MIN_MINUTES}
                  step={15}
                  value={minMinutes}
                  onChange={(e) => setMinMinutes(e.target.value)}
                />
              )}
            </Field>
          </div>

          <div className="form-row">
            <Field label="From" error={fieldErrors.range}>
              {(props) => (
                <input {...props} className="input" type="date" min={today} value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
              )}
            </Field>
            <Field label="To" hint={`Up to ${MAX_RANGE_DAYS} days, including both dates`}>
              {(props) => (
                <input {...props} className="input" type="date" min={fromDate || today} value={toDate} onChange={(e) => setToDate(e.target.value)} />
              )}
            </Field>
          </div>

          <div className="stack-sm">
            <label className="checkbox">
              <input type="checkbox" checked={useHours} onChange={(e) => setUseHours(e.target.checked)} />
              <Clock size={15} aria-hidden />
              Only certain hours of the day
            </label>
            {useHours && (
              <div className="form-row">
                <Field label="Between" error={fieldErrors.hours}>
                  {(props) => (
                    <select {...props} className="select" value={startHour} onChange={(e) => setStartHour(Number(e.target.value))}>
                      {START_HOURS.map((h) => (
                        <option key={h} value={h}>
                          {hourLabel(h)}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <Field label="And" hint={endHour <= startHour ? "Runs past midnight into the next day" : "Every day, in your timezone"}>
                  {(props) => (
                    <select {...props} className="select" value={endHour} onChange={(e) => setEndHour(Number(e.target.value))}>
                      {END_HOURS.map((h) => (
                        <option key={h} value={h}>
                          {endHourLabel(h)}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
              </div>
            )}
          </div>

          <div className="form-actions">
            <Button type="submit" variant="primary" icon={Search} onClick={search}>
              Find shared time
            </Button>
          </div>
        </form>

        <div className="results">
          {error && <Alert tone="danger" title="Couldn't search for shared time">{error}</Alert>}
          {!error && windows && windows.length === 0 && (
            <EmptyState icon={CalendarSearch} title="No shared time found" compact>
              Try a shorter minimum length, a wider date range or hours, another category, or needing fewer people
              free. Members need availability in the range for a window to appear.
            </EmptyState>
          )}
          {!error && windows && windows.length > 0 && (
            <>
              <h3 className="results-title">
                {windows.length >= MAX_RESULTS ? `Top ${MAX_RESULTS} windows` : `${windows.length} window${windows.length === 1 ? "" : "s"}`}
                {partial ? ", most people free first" : ", longest first"}
              </h3>
              <ul className="list">
                {windows.map((w) => (
                  <li key={w.startsAt} className="list-row">
                    <div className="list-row-main">
                      <div className="list-row-title">{formatRange(w.startsAt, w.endsAt, tz)}</div>
                      {partial && (
                        <div className="list-row-meta break-words">
                          Free: {names(w.freeUserIds)}
                          {w.missingUserIds.length > 0 && <> · Missing: {names(w.missingUserIds)}</>}
                        </div>
                      )}
                    </div>
                    {partial && (
                      <Badge icon={Users} tone={w.missingUserIds.length === 0 ? "success" : "warning"}>
                        {w.freeUserIds.length} of {w.freeUserIds.length + w.missingUserIds.length}
                      </Badge>
                    )}
                    <Badge>{formatDuration(Date.parse(w.endsAt) - Date.parse(w.startsAt))}</Badge>
                    <Button size="sm" icon={CalendarPlus} onClick={() => onCreateSession(w, sessionCategory)}>
                      Create session
                    </Button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </Card>

      <GroupCalendar
        members={group.members}
        blocks={group.blocks}
        windows={windows ?? []}
        onWindowClick={(w) => onCreateSession(w, sessionCategory)}
      />
    </div>
  );
}
