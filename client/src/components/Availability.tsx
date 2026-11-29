import { useId, useMemo, useState } from "react";
import { CalendarCheck, CalendarPlus, LoaderCircle, MousePointerClick, Plus, Repeat, Trash2 } from "lucide-react";
import { api, errorMessage, useResource } from "../api";
import { addDays, dayLabels, startOfWeek, todayInZone, weekDays, weekRangeIso } from "../calendar";
import { BUSY_INFO, CATEGORIES, CATEGORY_INFO, categoryInfo, type BlockKind, type Category } from "../categories";
import { formatDateTime, formatTime, inputZoneLabel, useTimezone, zonedInputToIso } from "../time";
import WeekGrid, { type Anchor, type GridSelection } from "./calendar/WeekGrid";
import Popover from "./calendar/Popover";
import { CategoryLegend, WeekToolbar } from "./calendar/CalendarParts";
import Alert from "./ui/Alert";
import Button from "./ui/Button";
import Card from "./ui/Card";
import Field from "./ui/Field";
import { useToast } from "./ui/toast-context";

type Block = {
  id: string;
  kind: BlockKind;
  // Meaningless for BUSY blocks
  category: string;
  startsAt: string;
  endsAt: string;
  note: string | null;
  seriesId: string | null;
};

// Which part of a weekly series a delete applies to
type Scope = "one" | "future" | "series";

const MAX_WEEKS = 12;
const BUSY_NOTE_HINT = "Only you can see this. Your groups just see that you're busy.";
const WEEKS_ERROR = `Enter a whole number from 2 to ${MAX_WEEKS}.`;
const pad = (n: number) => String(n).padStart(2, "0");
const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function addedMessage(kind: BlockKind, count: number) {
  if (count > 1) return `Added ${plural(count, "block")}`;
  return kind === "BUSY" ? "Busy time added" : "Availability added";
}

// Total weeks to create (1 without repeat), or null if the entered number is out of range
function parseWeeks(repeat: boolean, weeks: string) {
  if (!repeat) return 1;
  const n = Number(weeks);
  return Number.isInteger(n) && n >= 2 && n <= MAX_WEEKS ? n : null;
}

function CategorySelect({ value, onChange }: { value: Category; onChange: (c: Category) => void }) {
  return (
    <Field label="Category">
      {(props) => (
        <select {...props} className="select" value={value} onChange={(e) => onChange(e.target.value as Category)}>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {CATEGORY_INFO[c].label}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}

const KIND_OPTIONS = [
  { value: "AVAILABLE", label: "Free", icon: CalendarCheck },
  { value: "BUSY", label: "Busy", icon: BUSY_INFO.icon },
] as const;

// Free/Busy switch, styled like the status picker (green icon for free, amber for busy)
function KindToggle({ value, onChange }: { value: BlockKind; onChange: (k: BlockKind) => void }) {
  const legendId = useId();
  return (
    <fieldset className="fieldset">
      <legend id={legendId}>Type</legend>
      <div className="segmented" role="group" aria-labelledby={legendId}>
        {KIND_OPTIONS.map(({ value: kind, label, icon: Icon }) => (
          <button
            key={kind}
            type="button"
            className={`segment status-segment status-${kind}`}
            aria-pressed={value === kind}
            onClick={() => onChange(kind)}
          >
            <Icon size={15} aria-hidden />
            {label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

// "Repeat weekly for N weeks"; weeks is kept as typed so it can be validated on submit
function RepeatFields({
  repeat,
  weeks,
  error,
  onRepeatChange,
  onWeeksChange,
}: {
  repeat: boolean;
  weeks: string;
  error: string;
  onRepeatChange: (repeat: boolean) => void;
  onWeeksChange: (weeks: string) => void;
}) {
  return (
    <div className="stack-sm">
      <label className="checkbox">
        <input type="checkbox" checked={repeat} onChange={(e) => onRepeatChange(e.target.checked)} />
        <Repeat size={15} aria-hidden />
        Repeat weekly
      </label>
      {repeat && (
        <Field label="For how many weeks" hint="Including this week" error={error || undefined}>
          {(props) => (
            <input
              {...props}
              className="input"
              type="number"
              inputMode="numeric"
              min={2}
              max={MAX_WEEKS}
              value={weeks}
              onChange={(e) => onWeeksChange(e.target.value)}
            />
          )}
        </Field>
      )}
    </div>
  );
}

// Popover body for a new selection: free/busy, category, exact times, note, weekly repeat
function NewBlockForm({
  days,
  selection,
  defaultCategory,
  defaultKind,
  tz,
  onCreated,
  onCancel,
}: {
  days: string[];
  selection: GridSelection;
  defaultCategory: Category;
  defaultKind: BlockKind;
  tz: string;
  onCreated: (kind: BlockKind, category: Category, count: number) => void;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<BlockKind>(defaultKind);
  const [category, setCategory] = useState<Category>(defaultCategory);
  const [start, setStart] = useState(`${pad(selection.startHour)}:00`);
  // 00:00 as an end time means midnight at the end of the day
  const [end, setEnd] = useState(`${pad(selection.endHour % 24)}:00`);
  const [note, setNote] = useState("");
  const [repeat, setRepeat] = useState(false);
  const [weeks, setWeeks] = useState("4");
  const [timeError, setTimeError] = useState("");
  const [weeksError, setWeeksError] = useState("");
  const [error, setError] = useState("");

  const busy = kind === "BUSY";
  const selectedDays = days.slice(selection.startDay, selection.endDay + 1);
  const totalWeeks = parseWeeks(repeat, weeks);
  const first = dayLabels(selectedDays[0]).long;
  const last = dayLabels(selectedDays[selectedDays.length - 1]).long;
  const count = selectedDays.length * (totalWeeks ?? 1);

  async function create() {
    setError("");
    const endMinutes = end === "00:00" ? 1440 : toMinutes(end);
    const badTime = !start || !end || endMinutes <= toMinutes(start);
    setTimeError(badTime ? "End time must be after the start time." : "");
    setWeeksError(totalWeeks === null ? WEEKS_ERROR : "");
    if (badTime || totalWeeks === null) return;

    const slots = selectedDays.map((d) => ({
      startsAt: zonedInputToIso(`${d}T${start}`, tz),
      endsAt: end === "00:00" ? zonedInputToIso(`${addDays(d, 1)}T00:00`, tz) : zonedInputToIso(`${d}T${end}`, tz),
    }));
    try {
      const created = await api<Block[]>("/api/availability/bulk", {
        method: "POST",
        body: { kind, category: busy ? undefined : category, note, slots, weeks: totalWeeks, timezone: tz },
      });
      onCreated(kind, category, created.length);
    } catch (err) {
      // Keep everything entered so the user can fix it and retry
      setError(errorMessage(err));
    }
  }

  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
      }}
    >
      <div>
        <h2 className="popover-title">{busy ? "Add busy time" : "Add availability"}</h2>
        <p className="subtle">
          {selectedDays.length === 1 ? first : `${first} – ${last} · ${plural(selectedDays.length, "day")}`}
        </p>
      </div>
      <KindToggle value={kind} onChange={setKind} />
      {!busy && <CategorySelect value={category} onChange={setCategory} />}
      <div className="form-row">
        <Field label="From" error={timeError || undefined}>
          {(props) => (
            <input {...props} className="input" type="time" step={900} value={start} onChange={(e) => setStart(e.target.value)} />
          )}
        </Field>
        <Field label="To" hint={`Times in ${inputZoneLabel(`${selectedDays[0]}T${start}`, tz)}`}>
          {(props) => (
            <input {...props} className="input" type="time" step={900} value={end} onChange={(e) => setEnd(e.target.value)} />
          )}
        </Field>
      </div>
      <Field label="Note" optional hint={busy ? BUSY_NOTE_HINT : undefined}>
        {(props) => (
          <input
            {...props}
            className="input"
            maxLength={200}
            placeholder={busy ? "e.g. dentist" : "e.g. ranked only"}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        )}
      </Field>
      <RepeatFields repeat={repeat} weeks={weeks} error={weeksError} onRepeatChange={setRepeat} onWeeksChange={setWeeks} />
      {error && <Alert tone="danger">{error}</Alert>}
      <div className="form-actions">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" icon={Plus} onClick={create}>
          {count > 1 ? `Add ${plural(count, "block")}` : busy ? "Add busy time" : "Add availability"}
        </Button>
      </div>
    </form>
  );
}

// The original exact date/time form, for blocks the hourly grid can't express
// (e.g. spanning midnight) and for keyboard-only use
function ExactTimeForm({ tz, onCreated }: { tz: string; onCreated: () => void }) {
  const toast = useToast();
  const [kind, setKind] = useState<BlockKind>("AVAILABLE");
  const [category, setCategory] = useState<Category>("GAMING");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [note, setNote] = useState("");
  const [repeat, setRepeat] = useState(false);
  const [weeks, setWeeks] = useState("4");
  const [weeksError, setWeeksError] = useState("");
  const [error, setError] = useState("");
  const busy = kind === "BUSY";

  async function add() {
    setError("");
    const totalWeeks = parseWeeks(repeat, weeks);
    setWeeksError(totalWeeks === null ? WEEKS_ERROR : "");
    if (!start || !end) {
      setError("Choose a start and end date and time.");
      return;
    }
    if (totalWeeks === null) return;
    try {
      const created = await api<Block[]>("/api/availability/bulk", {
        method: "POST",
        body: {
          kind,
          category: busy ? undefined : category,
          note,
          slots: [{ startsAt: zonedInputToIso(start, tz), endsAt: zonedInputToIso(end, tz) }],
          weeks: totalWeeks,
          timezone: tz,
        },
      });
      setNote("");
      toast.success(addedMessage(kind, created.length));
      onCreated();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <details className="disclosure">
      <summary>Add with exact dates and times</summary>
      <form className="stack disclosure-body" onSubmit={(e) => e.preventDefault()}>
        <KindToggle value={kind} onChange={setKind} />
        <div className="form-row">
          {!busy && <CategorySelect value={category} onChange={setCategory} />}
          <Field label="Starts">
            {(props) => (
              <input {...props} className="input" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
            )}
          </Field>
          <Field label="Ends" hint={`Times in ${inputZoneLabel(start || end, tz)}`}>
            {(props) => (
              <input {...props} className="input" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
            )}
          </Field>
          <Field label="Note" optional hint={busy ? BUSY_NOTE_HINT : undefined}>
            {(props) => <input {...props} className="input" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />}
          </Field>
        </div>
        <RepeatFields repeat={repeat} weeks={weeks} error={weeksError} onRepeatChange={setRepeat} onWeeksChange={setWeeks} />
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="form-actions">
          <Button type="submit" variant="secondary" icon={CalendarPlus} onClick={add}>
            {busy ? "Add busy time" : "Add availability"}
          </Button>
        </div>
      </form>
    </details>
  );
}

// Popover body for deleting a block; a series block asks which part of the series to delete
function DeleteBlock({
  block,
  tz,
  onDelete,
  onCancel,
}: {
  block: Block;
  tz: string;
  onDelete: (scope: Scope) => Promise<void>;
  onCancel: () => void;
}) {
  const [pending, setPending] = useState<Scope | null>(null);
  const label = block.kind === "BUSY" ? BUSY_INFO.label : categoryInfo(block.category).label;

  async function run(scope: Scope) {
    setPending(scope);
    await onDelete(scope);
    setPending(null);
  }
  const action = (scope: Scope, text: string, variant: "danger" | "secondary", block = false) => (
    <Button
      variant={variant}
      icon={variant === "danger" ? Trash2 : undefined}
      block={block}
      loading={pending === scope}
      disabled={pending !== null && pending !== scope}
      onClick={() => run(scope)}
    >
      {text}
    </Button>
  );

  return (
    <div className="stack">
      <div>
        <h2 className="popover-title">{block.seriesId ? "Delete a repeating block" : "Delete this block?"}</h2>
        <p className="muted">
          {label} · {formatDateTime(block.startsAt, tz)} – {formatTime(block.endsAt, tz)}
        </p>
        {block.note && <p className="subtle break-words">{block.note}</p>}
      </div>
      {block.seriesId ? (
        <>
          <p className="wg-hint">
            <Repeat size={14} aria-hidden />
            This block repeats weekly. What should be deleted?
          </p>
          <div className="stack-sm">
            {action("one", "Only this one", "secondary", true)}
            {action("future", "This and following", "secondary", true)}
            {action("series", "All in series", "danger", true)}
          </div>
          <div className="form-actions">
            <Button variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          </div>
        </>
      ) : (
        <div className="form-actions">
          <Button variant="ghost" onClick={onCancel}>
            Keep it
          </Button>
          {action("one", "Delete", "danger")}
        </div>
      )}
    </div>
  );
}

type PopoverState =
  | { kind: "create"; selection: GridSelection; anchor: Anchor }
  | { kind: "delete"; block: Block; anchor: Anchor }
  | null;

export default function Availability() {
  const tz = useTimezone();
  const toast = useToast();
  const today = useMemo(() => todayInZone(tz), [tz]);
  const currentWeek = startOfWeek(today);
  const [weekStart, setWeekStart] = useState(currentWeek);
  const days = useMemo(() => weekDays(weekStart), [weekStart]);
  const [popover, setPopover] = useState<PopoverState>(null);
  const [lastCategory, setLastCategory] = useState<Category>("GAMING");
  const [lastKind, setLastKind] = useState<BlockKind>("AVAILABLE");

  const path = useMemo(() => {
    const { from, to } = weekRangeIso(weekStart, tz);
    return `/api/availability?${new URLSearchParams({ from, to })}`;
  }, [weekStart, tz]);
  const { data, error, loading, reload } = useResource<Block[]>(path);
  const blocks = data ?? [];
  const close = () => setPopover(null);

  async function remove(block: Block, scope: Scope) {
    try {
      const { deleted } = await api<{ deleted: number }>(`/api/availability/${block.id}?scope=${scope}`, {
        method: "DELETE",
      });
      toast.success(deleted > 1 ? `Deleted ${plural(deleted, "block")}` : "Block deleted");
      close();
      reload();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  const gridBlocks = blocks.map((b) => {
    const busy = b.kind === "BUSY";
    const category = categoryInfo(b.category);
    const info = busy ? BUSY_INFO : category;
    const range = `${formatTime(b.startsAt, tz)} – ${formatTime(b.endsAt, tz)}`;
    return {
      id: b.id,
      startsAt: b.startsAt,
      endsAt: b.endsAt,
      busy,
      repeat: !!b.seriesId,
      ...(!busy && { color: category.color, textColor: category.text }),
      icon: info.icon,
      label: b.note ? `${info.label}: ${b.note}` : info.label,
      title: `${info.label}, ${range}${b.note ? `, ${b.note}` : ""}${b.seriesId ? ", repeats weekly" : ""}. Select to delete.`,
    };
  });

  return (
    <Card
      title="Weekly availability"
      description="Drag across the calendar to add free or busy time. On a touch screen, tap a start cell, then an end cell. Select a block to delete it. Busy time is left out when your groups look for a shared slot."
    >
      <div className="stack">
        <div className="cluster-between">
          <WeekToolbar
            weekStart={weekStart}
            currentWeekStart={currentWeek}
            onChange={setWeekStart}
            status={
              loading && (
                <span className="wg-hint">
                  <LoaderCircle size={14} className="spin" aria-hidden />
                  Loading
                </span>
              )
            }
          />
          <CategoryLegend />
        </div>

        {error && (
          <Alert
            tone="danger"
            title="Couldn't load this week's availability"
            action={
              <Button size="sm" onClick={reload}>
                Try again
              </Button>
            }
          >
            {error.message}
          </Alert>
        )}

        <WeekGrid
          days={days}
          tz={tz}
          today={today}
          blocks={gridBlocks}
          selection={popover?.kind === "create" ? popover.selection : null}
          onSelect={(selection, anchor) => setPopover({ kind: "create", selection, anchor })}
          onBlockClick={(id, anchor) => {
            const block = blocks.find((b) => b.id === id);
            if (block) setPopover({ kind: "delete", block, anchor });
          }}
        />

        {!loading && !error && blocks.length === 0 && (
          <p className="wg-hint">
            <MousePointerClick size={15} aria-hidden />
            Nothing this week yet. Drag across the hours you're free to add them.
          </p>
        )}

        <ExactTimeForm tz={tz} onCreated={reload} />
      </div>

      {popover?.kind === "create" && (
        <Popover anchor={popover.anchor} label="Add availability" onClose={close}>
          <NewBlockForm
            days={days}
            selection={popover.selection}
            defaultCategory={lastCategory}
            defaultKind={lastKind}
            tz={tz}
            onCancel={close}
            onCreated={(kind, category, count) => {
              setLastKind(kind);
              if (kind === "AVAILABLE") setLastCategory(category);
              toast.success(addedMessage(kind, count));
              close();
              reload();
            }}
          />
        </Popover>
      )}
      {popover?.kind === "delete" && (
        <Popover anchor={popover.anchor} label="Delete block" onClose={close}>
          <DeleteBlock block={popover.block} tz={tz} onDelete={(scope) => remove(popover.block, scope)} onCancel={close} />
        </Popover>
      )}
    </Card>
  );
}
