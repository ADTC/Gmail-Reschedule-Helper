(() => {
  'use strict';

  const LOG = '[GRH]';
  const TIMEZONE = 'Asia/Manila';
  const STORAGE_KEY = 'pendingReschedule';
  const CLICK_PAUSE_MS = 300;
  const WAIT_TIMEOUT_MS = 5000;
  // Time allowed for a manual click on the Schedule send row if the scripted press does not land.
  const SCHEDULE_SEND_WAIT_MS = 60000;
  const POLL_MS = 100;
  const SCAN_DEBOUNCE_MS = 200;
  // Gmail removes the compose window before the "Scheduled for …" snackbar is painted.
  const COMPOSE_CLOSE_GRACE_MS = 2000;
  // How long a compose window opened right after Cancel send counts as the target.
  const ARMED_WINDOW_MS = 15000;
  // Gmail wraps the banner in many anonymous divs, so the button can sit well above the text node.
  const BANNER_WALK_DEPTH = 20;

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const MONTH_INDEX = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
  };

  // Set just before Cancel send. Survives only for this page load.
  let armedUntil = 0;
  let armedClaimed = false;
  let scanTimer = null;
  let domObserver = null;
  let scanStopped = false;

  function log(...args) {
    console.log(LOG, ...args);
  }

  function warn(...args) {
    console.warn(LOG, ...args);
  }

  function fail(...args) {
    console.error(LOG, ...args);
  }

  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function normalizeText(text) {
    return String(text || '')
      .replace(/[\u202F\u00A0\u2007\u2009]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function visibleText(el) {
    if (!el) return '';
    return normalizeText(el.innerText || el.textContent || '');
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isScheduledHash() {
    return /#scheduled\b/i.test(location.hash);
  }

  function storageGet() {
    return new Promise((resolve) => {
      chrome.storage.local.get(STORAGE_KEY, (result) => {
        resolve(result[STORAGE_KEY] || null);
      });
    });
  }

  function storageSet(value) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.set({ [STORAGE_KEY]: value }, () => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message));
          return;
        }
        resolve();
      });
    });
  }

  function storageClear() {
    return new Promise((resolve, reject) => {
      chrome.storage.local.remove(STORAGE_KEY, () => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message));
          return;
        }
        resolve();
      });
    });
  }

  function manilaParts(date) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TIMEZONE,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    }).formatToParts(date);
    const read = (type) => Number(parts.find((part) => part.type === type).value);
    return { year: read('year'), month: read('month'), day: read('day') };
  }

  /** Add calendar days in Asia/Manila. Manila has no daylight-saving shift. */
  function addManilaDays(parts, days) {
    const utc = Date.UTC(parts.year, parts.month - 1, parts.day) + days * 86400000;
    const shifted = new Date(utc);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
    };
  }

  function formatGmailDate(year, month, day) {
    return `${MONTHS[month - 1]} ${day}, ${year}`;
  }

  function normalizeTimeString(raw) {
    const match = normalizeText(raw).match(/^(\d{1,2}):(\d{2})\s*([AP]M)$/i);
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    const ampm = match[3].toUpperCase();
    if (hour < 1 || hour > 12 || minute > 59) return null;
    return `${hour}:${String(minute).padStart(2, '0')} ${ampm}`;
  }

  function extractBannerSentence(text) {
    const normalized = normalizeText(text);
    const match = normalized.match(/Send scheduled for\s+.+?\d{1,2}:\d{2}\s*[AP]M/i);
    return match ? normalizeText(match[0]) : null;
  }

  /**
   * Turn a scheduled banner into the strings Gmail's custom picker accepts.
   * Examples:
   *   "Send scheduled for 10:00 PM"                  -> today, 10:00 PM
   *   "Send scheduled for Tomorrow, 1:00 AM"         -> tomorrow
   *   "Send scheduled for Thu, Dec 3, 12:55 PM"      -> Dec 3, <current year>
   *   "Send scheduled for Thu, Jan 7, 2027, 12:57 PM" -> Jan 7, 2027
   * A missing year uses the current Manila year, then rolls forward once if
   * that calendar day is already before today.
   */
  function parseBanner(raw) {
    const text = normalizeText(raw);
    if (!/^Send scheduled for\b/i.test(text)) {
      throw new Error(`Banner did not start with "Send scheduled for": "${text}"`);
    }

    const rest = text.replace(/^Send scheduled for\s+/i, '').trim();
    const timeMatch = rest.match(/(\d{1,2}:\d{2}\s*[AP]M)\s*$/i);
    if (!timeMatch) {
      throw new Error(`No time found in banner: "${text}"`);
    }

    const timeText = normalizeTimeString(timeMatch[1]);
    if (!timeText) {
      throw new Error(`Could not normalize time: "${timeMatch[1]}"`);
    }

    const datePart = rest.slice(0, timeMatch.index).replace(/,\s*$/, '').trim();
    const today = manilaParts(new Date());
    let year;
    let month;
    let day;

    if (!datePart || /^today$/i.test(datePart)) {
      year = today.year;
      month = today.month;
      day = today.day;
    } else if (/^tomorrow$/i.test(datePart)) {
      const next = addManilaDays(today, 1);
      year = next.year;
      month = next.month;
      day = next.day;
    } else {
      const dateMatch = datePart.match(/^(?:[A-Za-z]{3,9},\s*)?([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,\s*(\d{4}))?$/);
      if (!dateMatch) {
        throw new Error(`Could not parse date portion: "${datePart}"`);
      }
      const monthIndex = MONTH_INDEX[dateMatch[1].toLowerCase()];
      if (monthIndex == null) {
        throw new Error(`Unknown month: "${dateMatch[1]}"`);
      }
      month = monthIndex + 1;
      day = Number(dateMatch[2]);
      if (dateMatch[3]) {
        year = Number(dateMatch[3]);
      } else {
        year = today.year;
        const candidate = Date.UTC(year, month - 1, day);
        const todayUtc = Date.UTC(today.year, today.month - 1, today.day);
        if (candidate < todayUtc) year += 1;
      }
    }

    if (day < 1 || day > 31) {
      throw new Error(`Invalid day: ${day}`);
    }

    return {
      dateText: formatGmailDate(year, month, day),
      timeText,
      bannerRaw: text,
    };
  }

  function readThreadSubject() {
    const heading = document.querySelector('h2[data-thread-perm-id]');
    return heading ? normalizeText(heading.textContent) : '';
  }

  function clickElement(el) {
    const opts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.click();
  }

  /**
   * Assign through the prototype setter so Gmail's listeners notice, then
   * fire the events the picker uses to commit a typed value.
   */
  function setNativeValue(input, value) {
    let desc = null;
    let proto = input;
    while (proto && !desc) {
      proto = Object.getPrototypeOf(proto);
      desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    }
    if (desc && desc.set) desc.set.call(input, value);
    else input.value = value;

    input.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      cancelable: true,
      inputType: 'insertText',
      data: value,
    }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
  }

  function pressEnter(el) {
    const opts = { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter' };
    for (const type of ['keydown', 'keypress', 'keyup']) {
      const event = new KeyboardEvent(type, opts);
      // Chrome's KeyboardEvent constructor leaves keyCode at 0. Gmail's time
      // field still checks the legacy property, so define it when allowed.
      try {
        Object.defineProperty(event, 'keyCode', { get: () => 13 });
        Object.defineProperty(event, 'which', { get: () => 13 });
      } catch (err) {
        // Some browsers expose keyCode as a non-configurable prototype value.
      }
      el.dispatchEvent(event);
    }
  }

  function commitInput(input, value, { enter = false } = {}) {
    input.focus();
    setNativeValue(input, value);
    if (enter) pressEnter(input);
    log('Input readback', input.getAttribute('aria-label') || input.name, input.value);
  }

  function findCancelSend(container) {
    const buttons = container.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      if (btn.dataset.grh) continue;
      const aria = normalizeText(btn.getAttribute('aria-label') || '');
      const text = visibleText(btn);
      if (/^cancel send$/i.test(text) || /^cancel send$/i.test(aria)) return btn;
    }
    return null;
  }

  /**
   * Scheduled banners live near a "Cancel send" control. Walk up from each
   * "scheduled" text node until both the sentence and that control are found.
   */
  function findBanners() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const found = [];
    const seenButtons = new Set();

    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!/scheduled/i.test(node.textContent || '')) continue;

      let el = node.parentElement;
      for (let depth = 0; el && depth < BANNER_WALK_DEPTH; depth += 1, el = el.parentElement) {
        const sentence = extractBannerSentence(el.textContent || '');
        if (!sentence) continue;
        const cancel = findCancelSend(el);
        // The sentence often sits in a child that does not yet contain the button.
        if (!cancel) continue;
        if (seenButtons.has(cancel)) break;
        seenButtons.add(cancel);
        found.push({ cancel, sentence });
        break;
      }
    }

    return found;
  }

  function getComposeRoot(subjectInput) {
    let node = subjectInput.parentElement;
    while (node && node !== document.body) {
      if (node.querySelector('[aria-label="More send options"]')) return node;
      const tips = node.querySelectorAll('[data-tooltip]');
      for (const tip of tips) {
        if (normalizeText(tip.getAttribute('data-tooltip')).toLowerCase().startsWith('more send options')) {
          return node;
        }
      }
      node = node.parentElement;
    }
    return subjectInput.closest('[role="dialog"]');
  }

  function findComposeRoots() {
    const roots = [];
    const seen = new Set();
    for (const input of document.querySelectorAll('input[name="subjectbox"]')) {
      const root = getComposeRoot(input);
      if (!root || seen.has(root)) continue;
      seen.add(root);
      roots.push({ root, input });
    }
    return roots;
  }

  function findSendButton(root) {
    const controls = root.querySelectorAll('button, [role="button"]');
    for (const el of controls) {
      if (el.dataset.grh) continue;
      const aria = normalizeText(el.getAttribute('aria-label') || '');
      const tooltip = normalizeText(el.getAttribute('data-tooltip') || '');
      const text = visibleText(el);
      if (/^send$/i.test(aria) || /^send$/i.test(text)) return el;
      if (/^send\b/i.test(tooltip) && !/feedback/i.test(tooltip)) return el;
    }
    return null;
  }

  function findMoreSendOptions(root) {
    const exact = root.querySelector('[aria-label="More send options"]');
    if (exact) return exact;
    for (const el of root.querySelectorAll('[data-tooltip]')) {
      if (normalizeText(el.getAttribute('data-tooltip')).toLowerCase().startsWith('more send options')) {
        return el;
      }
    }
    return null;
  }

  function matchesLabel(el, label) {
    const wanted = normalizeText(label).toLowerCase();
    const text = visibleText(el).toLowerCase();
    const aria = normalizeText(el.getAttribute('aria-label') || '').toLowerCase();
    return text === wanted || aria === wanted;
  }

  /** Menus are appended to document.body, so this search is page-wide. */
  function findVisibleControl(label, roles) {
    const selector = roles.map((role) => `[role="${role}"]`).join(', ');
    for (const el of document.querySelectorAll(selector)) {
      if (!isVisible(el) || el.dataset.grh) continue;
      if (matchesLabel(el, label)) return el;
    }
    return null;
  }

  function findLabeledInput(container, name) {
    const wanted = name.toLowerCase();
    for (const input of container.querySelectorAll('input')) {
      const aria = normalizeText(input.getAttribute('aria-label') || '').toLowerCase();
      const placeholder = normalizeText(input.getAttribute('placeholder') || '').toLowerCase();
      if (aria === wanted || placeholder === wanted) return input;
    }
    return null;
  }

  /**
   * The confirm control shares a dialog with the date field. Menu rows are
   * excluded so a still-open "Schedule send" item is not clicked again.
   * When several buttons match, pick the one nearest the date field.
   */
  function findConfirmButton(container, dateInput) {
    const root = container || document.body;
    const candidates = [];
    for (const el of root.querySelectorAll('button, [role="button"]')) {
      if (!isVisible(el) || el.dataset.grh) continue;
      const role = el.getAttribute('role');
      if (role === 'menuitem' || role === 'option') continue;
      if (matchesLabel(el, 'Schedule send')) candidates.push(el);
    }
    if (!candidates.length) return null;
    if (!dateInput || candidates.length === 1) return candidates[0];

    const ancestors = new Set();
    for (let node = dateInput; node; node = node.parentElement) ancestors.add(node);

    let best = candidates[0];
    let bestDepth = -1;
    for (const btn of candidates) {
      let depth = 0;
      let node = btn;
      while (node && !ancestors.has(node)) {
        node = node.parentElement;
        depth += 1;
      }
      // Smaller climb means the button sits closer to the date field.
      const score = node ? 1000 - depth : -1;
      if (score > bestDepth) {
        bestDepth = score;
        best = btn;
      }
    }
    return best;
  }

  /**
   * The custom picker is the visible dialog that holds Date and Time inputs.
   * Falls back to any visible pair of those inputs if Gmail omits role="dialog".
   */
  function findPicker() {
    const containers = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
    for (const dialog of containers) {
      if (!isVisible(dialog)) continue;
      const dateInput = findLabeledInput(dialog, 'Date');
      const timeInput = findLabeledInput(dialog, 'Time');
      if (dateInput && timeInput && isVisible(dateInput) && isVisible(timeInput)) {
        return { dialog, dateInput, timeInput };
      }
    }

    const dateInput = findVisibleLabeledInput('Date');
    const timeInput = findVisibleLabeledInput('Time');
    if (!dateInput || !timeInput) return null;
    return {
      dialog: dateInput.closest('[role="dialog"], [role="alertdialog"]') || dateInput.parentElement,
      dateInput,
      timeInput,
    };
  }

  function findVisibleLabeledInput(name) {
    for (const input of document.querySelectorAll('input')) {
      if (!isVisible(input)) continue;
      const aria = normalizeText(input.getAttribute('aria-label') || '').toLowerCase();
      const placeholder = normalizeText(input.getAttribute('placeholder') || '').toLowerCase();
      if (aria === name.toLowerCase() || placeholder === name.toLowerCase()) return input;
    }
    return null;
  }

  function pickerIsOpen() {
    return Boolean(findPicker());
  }

  function scheduleTooltip(pending) {
    return `${pending.dateText}, ${pending.timeText}`;
  }

  /**
   * Gmail's confirmation after a schedule is accepted.
   * The snackbar reads "Scheduled for …" or "Send scheduled for …" and offers Undo.
   * The thread banner uses the same sentence but sits beside Cancel send, and the
   * Scheduled folder label is the single word "Scheduled". Neither is a confirmation.
   */
  function looksLikeScheduleConfirmation(text) {
    if (!text || text.length > 220) return false;
    if (/\bcancel send\b/i.test(text)) return false;
    if (/^scheduled$/i.test(text)) return false;
    if (/message scheduled/i.test(text)) return true;
    if (!/\bscheduled for\b/i.test(text)) return false;
    if (/^send scheduled\b/i.test(text)) return /\bundo\b/i.test(text);
    return true;
  }

  function emailWasScheduled() {
    const nodes = document.querySelectorAll('[role="alert"], [role="status"], [aria-live]');
    for (const el of nodes) {
      if (!isVisible(el)) continue;
      const text = visibleText(el);
      if (looksLikeScheduleConfirmation(text)) return true;
      if (text.length <= 220) continue;
      for (const child of el.children) {
        if (looksLikeScheduleConfirmation(visibleText(child))) return true;
      }
    }

    // Undo is a role="link" in the snackbar, not always an aria-label.
    const undoControls = document.querySelectorAll(
      '[aria-label="Undo"], [data-tooltip="Undo"], [role="link"]'
    );
    for (const undo of undoControls) {
      if (!isVisible(undo)) continue;
      const label = normalizeText(
        undo.getAttribute('aria-label') || undo.getAttribute('data-tooltip') || undo.textContent || ''
      );
      if (!/^undo$/i.test(label)) continue;
      let parent = undo.parentElement;
      for (let depth = 0; parent && depth < 6; depth += 1, parent = parent.parentElement) {
        const text = normalizeText(parent.textContent || '');
        if (text.length > 220) continue;
        if (looksLikeScheduleConfirmation(text)) return true;
      }
    }
    return false;
  }

  /** The open thread shows "Send scheduled for …" again once Gmail has accepted the time. */
  function pendingBannerIsBack(pending) {
    if (!pending) return false;
    for (const { cancel, sentence } of findBanners()) {
      if (!isVisible(cancel)) continue;
      try {
        const parsed = parseBanner(sentence);
        if (parsed.dateText === pending.dateText && parsed.timeText === pending.timeText) return true;
      } catch (err) {
        // A different banner shape is not this confirmation.
      }
    }
    return false;
  }

  /**
   * Poll until predicate is truthy, the message is scheduled, or the compose
   * window closes. A scheduled confirmation ends the wait immediately.
   * Boolean true still counts after the compose node is gone, so the final
   * "dialog closed" check can succeed when Gmail removes the window with it.
   */
  function waitForStep(predicate, timeoutMs, root) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      let composeClosedAt = 0;
      const tick = () => {
        let found = null;
        let rootGone = false;
        try {
          if (emailWasScheduled()) {
            resolve({ scheduled: true });
            return;
          }
          rootGone = Boolean(root && !root.isConnected);
          if (rootGone) {
            if (!composeClosedAt) composeClosedAt = Date.now();
          } else {
            composeClosedAt = 0;
          }
          found = predicate();
          // A leftover menu row is not usable once this compose node is gone.
          if (found && rootGone && found !== true) found = null;
        } catch (err) {
          reject(err);
          return;
        }
        if (found) {
          resolve(found);
          return;
        }
        if (rootGone && Date.now() - composeClosedAt >= COMPOSE_CLOSE_GRACE_MS) {
          resolve({ composeClosed: true });
          return;
        }
        if (Date.now() - start >= timeoutMs) {
          const error = new Error(`Timed out after ${timeoutMs}ms`);
          error.timedOut = true;
          reject(error);
          return;
        }
        setTimeout(tick, POLL_MS);
      };
      tick();
    });
  }

  function subjectsMatch(saved, current) {
    return normalizeText(saved) !== '' && normalizeText(saved) === normalizeText(current);
  }

  function markPreexistingComposes() {
    for (const { root } of findComposeRoots()) {
      root.dataset.grhPreexisting = '1';
    }
  }

  function armCompose() {
    armedUntil = Date.now() + ARMED_WINDOW_MS;
    armedClaimed = false;
    markPreexistingComposes();
    log('Armed next compose window');
  }

  function clearArmed() {
    armedUntil = 0;
    armedClaimed = false;
  }

  function isArmed() {
    return Date.now() < armedUntil;
  }

  function readBannerNear(cancelBtn, fallback) {
    let el = cancelBtn.parentElement;
    for (let depth = 0; el && depth < BANNER_WALK_DEPTH; depth += 1, el = el.parentElement) {
      const sentence = extractBannerSentence(el.textContent || '');
      if (sentence) return sentence;
    }
    return fallback || null;
  }

  async function onEditClick(btn, cancelBtn, capturedSentence) {
    btn.disabled = true;
    try {
      const sentenceText = readBannerNear(cancelBtn, capturedSentence);
      log('Banner text', sentenceText);
      if (!sentenceText) throw new Error('Scheduled banner text disappeared before it could be read');

      const parsed = parseBanner(sentenceText);
      const subject = readThreadSubject();
      log('Parsed schedule', parsed.dateText, parsed.timeText, 'subject:', subject || '(empty)');

      const record = {
        dateText: parsed.dateText,
        timeText: parsed.timeText,
        subject,
        savedAt: Date.now(),
        bannerRaw: parsed.bannerRaw,
      };
      await storageSet(record);
      log('Saved pendingReschedule', record);

      armCompose();
      log('Clicking Cancel send', cancelBtn);
      clickElement(cancelBtn);
    } catch (err) {
      fail('Edit (Keep Time) failed. Cancel send was not clicked.', err);
      btn.disabled = false;
    }
  }

  function injectEditButton(cancelBtn, sentence) {
    const next = cancelBtn.nextElementSibling;
    if (next && next.dataset.grh === 'edit') return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'grh-edit-btn';
    btn.dataset.grh = 'edit';
    btn.textContent = 'Edit (Keep Time)';
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      onEditClick(btn, cancelBtn, sentence);
    });
    cancelBtn.insertAdjacentElement('afterend', btn);
    log('Scheduled banner found', sentence);
    log('Injected Edit (Keep Time)');
  }

  function injectEditButtons() {
    for (const { cancel, sentence } of findBanners()) injectEditButton(cancel, sentence);
  }

  async function finishScheduled(btn, root) {
    log('Message scheduled. Stopping. Cleared saved time.');
    await storageClear();
    clearArmed();
    if (btn.isConnected) btn.remove();
    if (root.isConnected) delete root.dataset.grhCompose;
  }

  /** Place the button after the Send split control (Send + the arrow). */
  function placeRescheduleButton(btn, root, sendBtn) {
    const more = findMoreSendOptions(root);
    let anchor = sendBtn;
    if (more && sendBtn) {
      let node = more.parentElement;
      while (node && node !== root && node !== document.body) {
        if (node.contains(sendBtn)) {
          anchor = node;
          break;
        }
        node = node.parentElement;
      }
      if (anchor === sendBtn) anchor = more;
    }
    anchor.insertAdjacentElement('afterend', btn);
  }

  function applyRescheduleLabel(btn, pending) {
    const when = scheduleTooltip(pending);
    btn.textContent = 'Reschedule';
    btn.title = when;
    btn.setAttribute('aria-label', `Reschedule: ${when}`);
  }

  async function runReschedule(btn, root) {
    btn.disabled = true;
    const pending = await storageGet();
    if (!pending) {
      warn('No saved schedule. Nothing to reschedule.');
      btn.disabled = false;
      return;
    }

    const stop = { stop: true };
    const step = async (predicate, timeoutMs, { doneIfComposeCloses = false } = {}) => {
      const result = await waitForStep(predicate, timeoutMs, root);
      if (result && result.scheduled) {
        await finishScheduled(btn, root);
        return stop;
      }
      if (result && result.composeClosed) {
        // Closing the draft early keeps the saved time. Closing it after Gmail
        // has accepted Schedule send, or after the thread banner returns, does not.
        const finished = emailWasScheduled()
          || pendingBannerIsBack(pending)
          || (doneIfComposeCloses && !pickerIsOpen());
        if (finished) {
          await finishScheduled(btn, root);
          return stop;
        }
        warn('Compose closed before scheduling finished. Saved time was kept.');
        if (btn.isConnected) btn.disabled = false;
        return stop;
      }
      return result;
    };

    log('Reschedule started', pending.dateText, pending.timeText);
    try {
      const more = findMoreSendOptions(root);
      if (!more) throw new Error('More send options control not found in this compose window');
      log('Clicking More send options', more);
      clickElement(more);
      await delay(CLICK_PAUSE_MS);

      const scheduleItem = await step(
        () => findVisibleControl('Schedule send', ['menuitem', 'button']),
        WAIT_TIMEOUT_MS
      );
      if (scheduleItem === stop) return;
      log('Clicking Schedule send menu item', scheduleItem);
      clickElement(scheduleItem);
      await delay(CLICK_PAUSE_MS);

      let pickItem;
      try {
        pickItem = await step(
          () => findVisibleControl('Pick date & time', ['menuitem', 'button']),
          SCHEDULE_SEND_WAIT_MS
        );
      } catch (err) {
        if (err.timedOut) {
          warn('Schedule send did not open after 60s. Saved time was kept.');
          if (btn.isConnected) btn.disabled = false;
          return;
        }
        throw err;
      }
      if (pickItem === stop) return;
      log('Clicking Pick date & time', pickItem);
      clickElement(pickItem);
      await delay(CLICK_PAUSE_MS);

      const picker = await step(() => findPicker(), WAIT_TIMEOUT_MS);
      if (picker === stop) return;
      log('Date/time dialog found', picker.dialog);

      commitInput(picker.dateInput, pending.dateText);
      commitInput(picker.timeInput, pending.timeText, { enter: true });
      await delay(CLICK_PAUSE_MS);

      const confirm = await step(() => {
        const current = findPicker();
        if (!current) return null;
        return findConfirmButton(current.dialog, current.dateInput);
      }, WAIT_TIMEOUT_MS);
      if (confirm === stop) return;
      log('Clicking Schedule send confirm', confirm);
      clickElement(confirm);

      const closed = await step(() => !pickerIsOpen(), WAIT_TIMEOUT_MS, { doneIfComposeCloses: true });
      if (closed === stop) return;
      log('Date/time dialog closed');

      await finishScheduled(btn, root);
    } catch (err) {
      fail('Reschedule failed. Saved time was kept so you can retry.', err);
      if (btn.isConnected) btn.disabled = false;
    }
  }

  function shouldAttach(root, input, pending) {
    if (root.dataset.grhCompose === '1') return false;
    if (subjectsMatch(pending.subject, input.value)) return true;
    // The compose that opens immediately after Cancel send, not one already on screen.
    if (isArmed() && !armedClaimed && root.dataset.grhPreexisting !== '1') return true;
    return false;
  }

  async function scanComposes() {
    const pending = await storageGet();
    if (!pending) return;

    for (const { root, input } of findComposeRoots()) {
      const existing = root.querySelector('[data-grh="reschedule"]');
      if (existing) {
        if (!existing.disabled) applyRescheduleLabel(existing, pending);
        continue;
      }
      if (!shouldAttach(root, input, pending)) continue;

      const sendBtn = findSendButton(root);
      if (!sendBtn) {
        warn('Compose matched but Send button was not found yet');
        continue;
      }

      if (isArmed() && root.dataset.grhPreexisting !== '1') armedClaimed = true;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'grh-reschedule-btn';
      btn.dataset.grh = 'reschedule';
      applyRescheduleLabel(btn, pending);
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        runReschedule(btn, root);
      });
      placeRescheduleButton(btn, root, sendBtn);
      root.dataset.grhCompose = '1';
      log('Injected reschedule button', btn.textContent, 'subject:', normalizeText(input.value) || '(empty)');
    }
  }

  function contextInvalidated(err) {
    const message = String((err && err.message) || err || '');
    if (/extension context invalidated/i.test(message)) return true;
    try {
      return !chrome.runtime || !chrome.runtime.id;
    } catch (checkError) {
      return true;
    }
  }

  /** Drop the observer after a reload so Gmail is not scanned until the tab is refreshed. */
  function stopScanning(message) {
    if (scanStopped) return;
    scanStopped = true;
    if (scanTimer) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
    if (domObserver) domObserver.disconnect();
    if (message) log(message);
  }

  async function scan() {
    if (scanStopped) return;
    scanTimer = null;
    try {
      if (contextInvalidated()) {
        stopScanning('Extension reloaded. Refresh Gmail to keep using Reschedule Helper.');
        return;
      }
      if (isScheduledHash()) injectEditButtons();
      await scanComposes();
    } catch (err) {
      if (contextInvalidated(err)) {
        stopScanning('Extension reloaded. Refresh Gmail to keep using Reschedule Helper.');
        return;
      }
      log('Scan failed', err);
    }
  }

  function scheduleScan() {
    if (scanStopped) return;
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, SCAN_DEBOUNCE_MS);
  }

  function boot() {
    if (typeof document === 'undefined' || !document.body) {
      warn('document.body missing; observer not started');
      return;
    }
    log('Observer started', location.href);
    domObserver = new MutationObserver(() => scheduleScan());
    domObserver.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('hashchange', () => {
      log('Hash changed', location.hash);
      scheduleScan();
    });
    scheduleScan();
  }

  boot();
})();
