# Gmail Reschedule Helper

A Manifest V3 Chrome extension that lets you edit a scheduled Gmail message and send it again at the original date and time.

It runs only on `https://mail.google.com/*`. There is no background script and no external dependency. The saved time is stored in `chrome.storage.local` until a reschedule succeeds.

## Install

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked**.
4. Choose this folder.

After you change these files, click the reload icon on the extension card, then refresh the Gmail tab. Reloading the extension without refreshing Gmail stops the helper until the tab is refreshed.

## Use

1. Open a message in Gmail's **Scheduled** folder.
2. Click **Edit (Keep Time)** next to **Cancel send**.
3. The draft opens with the original send time saved.
4. Edit the message, then click **Reschedule** to the right of **Send**. Hover **Reschedule** to see the saved date and time.
5. The extension opens the send menu and tries to click **Schedule send**. If that click does not register, click **Schedule send** yourself within 60 seconds. The extension fills the date and time and confirms.

The saved time stays in place if you close the draft. A newer **Edit (Keep Time)** click replaces it. It is cleared after Gmail confirms the message is scheduled.

## Banner text

Times are read as shown and resolved in `Asia/Manila`. The value written back into Gmail's picker looks like `Jan 7, 2027` and `12:57 PM`.

| Banner | Saved value |
|---|---|
| `Send scheduled for 10:00 PM` | today at 10:00 PM |
| `Send scheduled for Tomorrow, 1:00 AM` | tomorrow at 1:00 AM |
| `Send scheduled for Thu, Dec 3, 12:55 PM` | Dec 3 of the current year, 12:55 PM |
| `Send scheduled for Thu, Jan 7, 2027, 12:57 PM` | Jan 7, 2027, 12:57 PM |

A missing year uses the current year in Manila. If that calendar day is already before today, the year moves forward once.

## Files

- `manifest.json` — extension name, storage permission, and the Gmail content script
- `content.js` — banner detection, saved time, and the schedule-send steps
- `styles.css` — **Edit (Keep Time)** and **Reschedule**

## Debugging

Open DevTools on the Gmail tab and filter the console for `GRH`. Checkpoints are logged as each step runs. Selectors use `aria-label`, `data-tooltip`, `role`, and visible text so they are not tied to Gmail's generated class names.
