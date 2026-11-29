import { useState } from "react";
import { api, errorMessage } from "../api";
import { browserTimeZone, timeZoneLabel } from "../time";
import type { User } from "../types";
import Alert from "./ui/Alert";
import Button from "./ui/Button";
import { useToast } from "./ui/toast-context";

const DISMISS_KEY = "timezone-banner-dismissed";

function wasDismissed() {
  try {
    return localStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * New accounts start in UTC, so every time the user types or reads would be off by their
 * UTC offset until they change it. Shown on every page while the account is still on that
 * default and the device is somewhere else; one click switches to the device's zone.
 */
export default function TimezoneBanner({ user, onUserChange }: { user: User; onUserChange: (u: User) => void }) {
  const toast = useToast();
  const device = browserTimeZone();
  const [dismissed, setDismissed] = useState(wasDismissed);

  if (user.timezone !== "UTC" || device === "UTC" || dismissed) return null;

  async function useDevice() {
    try {
      const saved = await api<User>("/api/me/settings", { method: "PUT", body: { timezone: device } });
      onUserChange({ ...user, timezone: saved.timezone });
      toast.success(`Timezone set to ${timeZoneLabel(saved.timezone)}`);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  function keepUtc() {
    try {
      localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      // Private mode etc.: it just shows again next visit
    }
    setDismissed(true);
  }

  return (
    <div className="timezone-banner">
      <Alert
        tone="warning"
        title="Your times are in UTC"
        action={
          <div className="cluster">
            <Button size="sm" variant="ghost" onClick={keepUtc}>
              Keep UTC
            </Button>
            <Button size="sm" variant="primary" onClick={useDevice}>
              Use {timeZoneLabel(device)}
            </Button>
          </div>
        }
      >
        Your device is set to {timeZoneLabel(device)}, so times you enter and see here won't match your clock.
      </Alert>
    </div>
  );
}
