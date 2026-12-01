---
name: Gmail Reschedule Helper
overview: Build a dependency-free Manifest V3 extension that saves a scheduled Gmail send time, opens the draft via Cancel send, and writes that same date and time back through Gmail’s Schedule send dialog.
todos:
  - id: manifest
    content: Add MV3 manifest.json with storage permission and Gmail content script
    status: completed
  - id: styles
    content: Add styles.css for the edit button and prominent reschedule button
    status: completed
  - id: content
    content: "Implement content.js: observer, banner parser, storage, and schedule-send click sequence"
    status: completed
  - id: syntax
    content: Syntax-check content.js and summarize chrome://extensions load steps
    status: completed
isProject: false
---

# Gmail Reschedule Helper

A content-script-only extension for `https://mail.google.com/*`. No background service worker, no libraries. Three files: [manifest.json](manifest.json), [content.js](content.js), [styles.css](styles.css). Load instructions go in the final reply (no README).

## What your banners require

Saved clock time is used as displayed. No timezone conversion. “Today” and “Tomorrow” are resolved in `Asia/Manila` at the moment **Edit (Keep Time)** is clicked, then stored as concrete strings Gmail’s custom picker accepts:

- `Send scheduled for 10:00 PM` → today, `10:00 PM`
- `Send scheduled for Tomorrow, 1:00 AM` → tomorrow, `1:00 AM`
- `Send scheduled for Thu, Dec 3, 12:55 PM` → `Dec 3, 2026` (year omitted means the current Manila year), `12:55 PM`
- `Send scheduled for Thu, Jan 7, 2027, 12:57 PM` → `Jan 7, 2027`, `12:57 PM`

Whitespace is normalized first, including Gmail’s narrow no-break space before AM/PM. Weekday tokens are ignored. Date written into the picker is always `Mon D, YYYY` (example `Dec 3, 2026`). Time is `h:mm AM/PM` with no leading zero on the hour. If a month/day has no year and that calendar day is already before today in Manila, the year rolls forward once.

Saved state stays in `chrome.storage.local` until the final **Schedule send** click succeeds. Closing the draft does not clear it. A newer **Edit (Keep Time)** click overwrites the one saved slot.

## Flow

```mermaid
flowchart TD
  openThread[Open thread in Scheduled] --> banner[Banner text plus Cancel send]
  banner --> editBtn[Inject Edit Keep Time]
  editBtn --> parse[Parse date time and subject]
  parse --> save[chrome.storage.local]
  save --> cancel[Click Cancel send]
  cancel --> compose[Compose opens]
  compose --> reschedBtn["Inject Reschedule: date time"]
  reschedBtn --> more[More send options]
  more --> sched[Schedule send]
  sched --> pick[Pick date and time]
  pick --> fill[Set Date and Time inputs]
  fill --> confirm[Schedule send confirm]
  confirm --> clear[Clear saved state]
```

## Files

**[manifest.json](manifest.json)** — MV3, name `Gmail Reschedule Helper`, permission `storage` only. Content script `content.js` + `styles.css` on `https://mail.google.com/*`, `run_at: document_idle`, top frame only.

**[styles.css](styles.css)** — `.grh-edit-btn` sits inline beside Cancel send (compact outline). `.grh-reschedule-btn` is a filled button in the compose toolbar. Disabled state while the click sequence runs.

**[content.js](content.js)** — one IIFE, log prefix `[GRH]`.

## DOM rules

Selectors use `aria-label`, `data-tooltip`, `role`, `name`, and visible text. No Gmail class names such as `.T-I`.

- Scheduled context: `location.hash` matches `#scheduled`.
- Banner: a text node matching `Send scheduled for …`, then the nearest ancestor that also contains a `button` or `[role="button"]` whose label or text is `Cancel send`.
- Subject: `h2[data-thread-perm-id]` while reading the thread; compose subject is `input[name="subjectbox"]`.
- Compose root: walk up from that subject input until the ancestor also contains `[aria-label="More send options"]` (fallback `data-tooltip` starting with `More send options`).
- Menu rows: visible `[role="menuitem"]` (fallback `[role="button"]`) whose text is exactly `Schedule send` or `Pick date & time`. Menus render on `document.body`, so these queries are document-wide, after the click.
- Picker: visible `input[aria-label="Date"]` and `input[aria-label="Time"]` inside the dialog that opened. Confirm control is the `[role="button"]` labeled `Schedule send` inside that same dialog, not the earlier menu row.

A debounced `MutationObserver` on `document.body` plus a `hashchange` listener re-scans. Each injected control is marked `data-grh` so mutations do not duplicate buttons. Scanning is skipped when the hash is not the Scheduled folder, except the compose pass, which runs whenever a pending record exists.

## Edit (Keep Time)

Inject the button with `insertAdjacentElement('afterend', …)` on Cancel send. On click:

1. Log the raw banner text.
2. Parse and log `dateText`, `timeText`, and subject.
3. Write `pendingReschedule` to `chrome.storage.local` (`dateText`, `timeText`, `subject`, `savedAt`, `bannerRaw`).
4. Set an in-memory “armed” flag so the next compose window is treated as the target even before the subject field finishes populating.
5. Click Cancel send (`mousedown`, `mouseup`, `click`).

## Reschedule button

Show **Reschedule: Dec 3, 2026, 12:55 PM** (the stored strings) in the compose toolbar immediately before the Send button when either:

- this compose was the one that opened while armed, or
- `input[name="subjectbox"]` matches the saved subject (trimmed).

The node stays marked after injection, so editing the subject afterward does not remove the button. A later visit reattaches by subject. Unrelated compose windows are left alone when the saved subject is non-empty.

On click, disable the button and run, with `console.log` at every checkpoint:

1. Click **More send options** inside this compose.
2. `waitForElement` for **Schedule send**, then click it.
3. `waitForElement` for **Pick date & time**, then click it.
4. `waitForElement` for the Date and Time inputs.
5. Set each value with the native `HTMLInputElement` value setter (so Gmail’s listeners see the change), then dispatch bubbling `input` (`InputEvent`), `change`, and `blur`. Also send Enter on the time field so the picker commits. Log the value read back from each input.
6. Click the dialog’s **Schedule send** button.
7. Wait until that dialog closes, then `chrome.storage.local.remove('pendingReschedule')` and clear the armed flag. If a step times out or the dialog stays open, log the failure, re-enable the button, and keep storage so you can retry.

`waitForElement(predicate, timeoutMs)` polls every 100ms and rejects after 5s. About 300ms pause after each UI click before the next wait.

## Check after implementation

`node --check content.js` for syntax. Live Gmail clicks cannot be verified from this empty repo; after you load the unpacked folder, the `[GRH]` logs are the selector debug trail.