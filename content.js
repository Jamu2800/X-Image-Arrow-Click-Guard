/**
 * Content script that prevents mis-clicks on unusable arrow regions in X image carousels.
 * See docs/ for the design specification and invariants.
 */

(function () {
  "use strict";
  if (window.__X_ARROW_GUARD__) return;
  window.__X_ARROW_GUARD__ = true;
  /**
   * Runtime tuning parameters; see docs/design-decisions.md before changing them.
   * @type {{DEBUG:boolean,DUMMY_PADDING:number,SELF_GRACE_MS:number,MUTATION_DEBOUNCE_MS:number,TICK_MS:number,PRUNE_MS:number,MIN_ICON_SIZE:number,MAX_ICON_SIZE:number}}
   */
  const CONFIG = {
    DEBUG: false, // true prints detection logs to the console
    DUMMY_PADDING: 4, // Make the dummy slightly larger than the arrow (px) so rapid clicks are not missed
    SELF_GRACE_MS: 800, // Keep the dummy for this long after the arrow disappears
    MUTATION_DEBOUNCE_MS: 60, // Re-scan delay after mutations
    TICK_MS: 400, // Re-evaluation interval to avoid missing state changes
    PRUNE_MS: 8000, // Cleanup for records whose carousel disappeared entirely
    MIN_ICON_SIZE: 12, // Minimum icon side considered by fallback detection
    MAX_ICON_SIZE: 96, // Maximum icon side
  };

  /**
   * Internal thresholds and sentinels; not user-facing configuration.
   * @type {Record<string, number>}
   */
  const INTERNAL = {
    SCROLL_OVERFLOW_EPSILON: 1,
    EDGE_MIN_TOLERANCE: 1,
    POINTER_THROTTLE_MS: 8,
    HOST_SEARCH_DEPTH: 4,
    BODY_POLL_MS: 50,
    POINTER_UNAVAILABLE: -1,
    KEYBOARD_CLICK_COORDINATE: 0,
    EDGE_EPS_PX: 160,
    EDGE_EPS_RATIO: 0.4,
    EDGE_GAP_FACTOR: 0.6,
    MIN_SNAP_CHILDREN: 2,
    ELEMENT_NODE_TYPE: 1,
    UNSET_TIMESTAMP: 0,
  };

  /** CSS class assigned exclusively to the click-absorbing overlay. */
  const DUMMY_CLASS = "x-arrow-guard-dummy";
  /** Overlay stacking order within the carousel layer. */
  const Z_INDEX = 2147483647;
  /** Primary selectors for timeline and expanded-image navigation controls. */
  const ARROW_SELECTORS = [
    ['[data-testid="ScrollSnap-prevButtonWrapper"]', "prev"],
    ['[data-testid="ScrollSnap-nextButtonWrapper"]', "next"],
    ['[data-testid="Carousel-NavLeft"]', "prev"],
    ['[data-testid="Carousel-NavRight"]', "next"],
  ];
  /** Accessible-name fallback for X variants without stable test IDs. */
  const FALLBACK_SELECTOR = [
    'article button[aria-label^="前"]',
    'article button[aria-label^="次"]',
    'article button[aria-label^="prev" i]',
    'article button[aria-label^="next" i]',
    'article button[aria-label^="previous" i]',
  ].join(",");

  /** Combined primary selector, used to avoid collecting nested fallback buttons twice. */
  const WRAPPER_SELECTOR = ARROW_SELECTORS.map(([s]) => s).join(",");

  /** Shared selectors for X page structures used during element resolution. */
  const SELECTORS = {
    DIALOG: '[role="dialog"]',
    NAV: "nav",
    CAROUSEL_CONTEXT: 'nav,[role="dialog"]',
    BUTTON: 'button, [role="button"]',
    SCROLL_SNAP: '[data-testid="ScrollSnap-List"],[data-testid="ScrollSnap-SwipeableList"]',
  };

  /** Events intercepted by the transparent guard element. */
  const DUMMY_EVENTS = ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup"];

  /** Page attributes that can affect arrow discovery or visibility. */
  const OBSERVED_ATTRIBUTES = [
    "class",
    "style",
    "aria-hidden",
    "hidden",
    "disabled",
    "aria-disabled",
  ];
  /**
   * @typedef {Object} ArrowGuardRecord
   * @property {'prev'|'next'} side Arrow side
   * @property {Element|null} el Arrow wrapper element (may become detached)
   * @property {Element} button Inner button (click hit target)
   * @property {Element} host Dummy placement target (nearest non-static ancestor)
   * @property {Element} media Carousel identity element (subject of scroll/edge checks)
   * @property {{left:number,top:number,width:number,height:number}|null} cachedRect Last measured rectangle (for detached state)
   * @property {number} lastVisibleAt Last visible timestamp (performance.now based; 0 = never visible)
   * @property {Element|null} dummy Created transparent dummy
   * @property {number} missingSince Time discover stopped finding it (0 = still found)
   */
  /** @type {Map<string, ArrowGuardRecord>} Active records keyed by media identity and direction. */
  const registry = new Map();
  /** @type {WeakMap<Element, number>} Stable identities without retaining detached elements. */
  const mediaIds = new WeakMap();
  /** @type {number} Monotonic identity source for mediaIds. */
  let mediaSeq = 0;

  /** @type {ReturnType<typeof setTimeout>|null} Pending mutation debounce timer. */
  let mutationTimer = null;
  /** @type {boolean} Whether a full synchronization is queued for the next frame. */
  let framePending = false;
  /** @type {boolean} Whether a lightweight evaluation is queued for the next frame. */
  let evalPending = false;
  /** @type {{x:number,y:number}} Last pointer coordinates; x sentinel means uninitialized. */
  const pointer = { x: INTERNAL.POINTER_UNAVAILABLE, y: INTERNAL.POINTER_UNAVAILABLE };
  /** Emit diagnostic output when debug mode is enabled.
   * @param {...unknown} args Values to log.
   */
  function log(...args) {
    if (CONFIG.DEBUG) console.log("[x-arrow-guard]", ...args);
  }

  /**
   * Assign a stable unique key to a media element via sequential IDs in a WeakMap.
   * @param {Element|null} media Carousel identity element
   * @returns {number|string} media ID ('orphan' defensively when null)
   */
  function mediaKeyOf(media) {
    if (!media) return "orphan";
    let id = mediaIds.get(media);
    if (id === undefined) {
      id = ++mediaSeq;
      mediaIds.set(media, id);
    }
    return id;
  }

  /**
   * Return the element's viewport rectangle, or null when width/height are zero (unmeasurable).
   * @param {Element} el
   * @returns {{left:number,top:number,width:number,height:number}|null}
   */
  function rectOf(el) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }

  /**
   * Track raw pointer coordinates (used for click-time checks without waiting for rAF).
   * @param {{clientX:number,clientY:number}} e
   */
  function trackPointer(e) {
    if (typeof e.clientX === "number" && typeof e.clientY === "number") {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
    }
  }

  /**
   * True when the pointer is inside the given rectangle. False when untracked (pointer.x < 0).
   * @param {{left:number,top:number,width:number,height:number}|null} r Return value of rectOf()
   * @returns {boolean}
   */
  function pointerInside(r) {
    if (!r || pointer.x === INTERNAL.POINTER_UNAVAILABLE) return false;
    return (
      pointer.x >= r.left &&
      pointer.x <= r.left + r.width &&
      pointer.y >= r.top &&
      pointer.y <= r.top + r.height
    );
  }
  /** Scroll-container selectors supported by the current X DOM contract. */
  const SCROLL_LIST_SELECTOR =
    '[data-testid="ScrollSnap-List"],[data-testid="ScrollSnap-SwipeableList"],[data-testid^="SwipeableList"]';

  /**
   * Whether the carousel is scrollable. Non-overflowing elements (tab bars, etc.) are excluded.
   * @param {Element|null} media Carousel identity element
   * @returns {boolean}
   */
  function isScrollable(media) {
    if (!media || !media.isConnected) return true;
    if (media.matches(SELECTORS.DIALOG)) return true;
    const nodes = [];
    if (media.matches(SCROLL_LIST_SELECTOR)) nodes.push(media);
    for (const n of media.querySelectorAll(SCROLL_LIST_SELECTOR)) nodes.push(n);
    if (nodes.length === 0) {
      return media.scrollWidth > media.clientWidth + INTERNAL.SCROLL_OVERFLOW_EPSILON;
    }
    return nodes.some((n) => n.scrollWidth > n.clientWidth + INTERNAL.SCROLL_OVERFLOW_EPSILON);
  }
  /** Cached scroll containers, validated against DOM connectivity before reuse. */
  const scrollLists = new WeakMap();

  /**
   * Find the element that actually scrolls inside the carousel.
   * @param {Element} media Carousel identity element
   * @returns {Element|null} Scroll element
   */
  function findScrollList(media) {
    if (!media || !media.isConnected) return null;
    const cached = scrollLists.get(media);
    if (cached && cached.isConnected) return cached;
    let found = null;
    let best = INTERNAL.SCROLL_OVERFLOW_EPSILON;
    const consider = (n) => {
      const overflow = n.scrollWidth - n.clientWidth;
      if (overflow > best) {
        best = overflow;
        found = n;
      }
    };
    if (media.matches(SCROLL_LIST_SELECTOR)) consider(media);
    for (const n of media.querySelectorAll(SCROLL_LIST_SELECTOR)) consider(n);
    if (!found) {
      for (const n of media.querySelectorAll(SCROLL_LIST_SELECTOR)) {
        found = n;
        break;
      }
    }
    scrollLists.set(media, found);
    return found;
  }
  /** Cached edge tolerances keyed by scroll-container geometry. */
  const edgeGeom = new WeakMap();

  /**
   * Compute the tolerable distance (px) at both ends. Cached by geometry (child count, overflow, width).
   * @param {Element} list Scroll element
   * @param {number} overflow Overflow amount (scrollWidth - clientWidth)
   * @returns {{key:string,tolStart:number,tolEnd:number}}
   */
  function edgeTolerances(list, overflow) {
    const cw = list.clientWidth;
    const n = list.childElementCount;
    const key = n + "|" + overflow + "|" + cw;
    const hit = edgeGeom.get(list);
    if (hit && hit.key === key) return hit;
    let gapStart = Infinity;
    let gapEnd = Infinity;
    if (n >= INTERNAL.MIN_SNAP_CHILDREN) {
      const clamp = (v) => (v < 0 ? 0 : v > overflow ? overflow : v);
      const padL = parseFloat(getComputedStyle(list).scrollPaddingLeft) || 0;
      const kids = list.children;
      const snapOf = (el) => clamp(el.offsetLeft - padL);
      gapStart = snapOf(kids[1]) - snapOf(kids[0]);
      gapEnd = snapOf(kids[n - 1]) - snapOf(kids[n - 2]);
    }
    const ratio = cw * INTERNAL.EDGE_EPS_RATIO;
    const info = {
      key,
      tolStart: Math.max(
        INTERNAL.EDGE_MIN_TOLERANCE,
        Math.min(INTERNAL.EDGE_EPS_PX, ratio, gapStart * INTERNAL.EDGE_GAP_FACTOR),
      ),
      tolEnd: Math.max(
        INTERNAL.EDGE_MIN_TOLERANCE,
        Math.min(INTERNAL.EDGE_EPS_PX, ratio, gapEnd * INTERNAL.EDGE_GAP_FACTOR),
      ),
    };
    edgeGeom.set(list, info);
    return info;
  }

  /**
   * Determine by itself whether the carousel has reached the start/end.
   * @param {Element} media Carousel identity element
   * @returns {{atStart:boolean,atEnd:boolean}|null} null when it does not overflow (out of scope)
   */
  function edgeState(media) {
    const list = findScrollList(media);
    if (!list || !list.isConnected) return null;
    const overflow = list.scrollWidth - list.clientWidth;
    if (overflow <= INTERNAL.SCROLL_OVERFLOW_EPSILON) return null;
    const tol = edgeTolerances(list, overflow);
    return {
      atStart: list.scrollLeft <= tol.tolStart,
      atEnd: list.scrollLeft >= overflow - tol.tolEnd,
    };
  }

  /**
   * Dummy placement target: nearest non-static ancestor of the arrow
   * (the positioning basis for position:absolute). Walks up at most 4 levels
   * and falls back to parentElement (or body if that fails).
   * @param {Element} el Arrow element
   * @returns {Element}
   */
  function findHost(el) {
    let node = el.parentElement;
    for (let i = 0; i < INTERNAL.HOST_SEARCH_DEPTH && node; i++) {
      if (getComputedStyle(node).position !== "static") return node;
      node = node.parentElement;
    }
    return el.parentElement || document.body;
  }

  /**
   * Return the element used for carousel identity/liveness checks (dialog > nav with ScrollSnap > parent).
   * @param {Element} el Arrow element
   * @returns {Element}
   */
  function findMedia(el) {
    const dialog = el.closest(SELECTORS.DIALOG);
    if (dialog) return dialog;
    const nav = el.closest(SELECTORS.NAV);
    if (nav && nav.querySelector(SELECTORS.SCROLL_SNAP)) {
      return nav;
    }
    return el.parentElement || el;
  }

  /**
   * Build a unit from an arrow element (resolve button / host / media).
   * @param {Element} el Arrow wrapper element
   * @param {'prev'|'next'} side Arrow side
   * @returns {{el:Element,button:Element,side:'prev'|'next',host:Element,media:Element}}
   */
  function buildUnit(el, side) {
    const isButton = el.tagName === "BUTTON" || el.getAttribute("role") === "button";
    const button = isButton ? el : el.querySelector(SELECTORS.BUTTON);
    return { el, button: button || el, side, host: findHost(el), media: findMedia(el) };
  }

  /**
   * Collect arrows identifiable by data-testid.
   * @returns {{units:Array<{el:Element,button:Element,side:'prev'|'next',host:Element,media:Element}>,seen:Set<Element>}}
   */
  function collectKnownArrowUnits() {
    const units = [];
    const seen = new Set();

    for (const [selector, side] of ARROW_SELECTORS) {
      for (const el of document.querySelectorAll(selector)) {
        if (seen.has(el)) continue;
        seen.add(el);
        units.push(buildUnit(el, side));
      }
    }
    return { units, seen };
  }

  /**
   * Collect fallback arrows using aria-label.
   * @param {Set<Element>} seen Elements already collected via known selectors
   * @returns {Array<{el:Element,button:Element,side:'prev'|'next',host:Element,media:Element}>}
   */
  function collectFallbackArrowUnits(seen) {
    const units = [];
    for (const el of document.querySelectorAll(FALLBACK_SELECTOR)) {
      if (seen.has(el) || el.closest(WRAPPER_SELECTOR)) continue;
      const size = Math.max(el.offsetWidth, el.offsetHeight);
      if (size < CONFIG.MIN_ICON_SIZE || size > CONFIG.MAX_ICON_SIZE) continue;

      const label = (el.getAttribute("aria-label") || "").trim();
      const side = /^(前|prev)/i.test(label) ? "prev" : "next";
      seen.add(el);
      units.push(buildUnit(el, side));
    }
    return units;
  }

  /**
   * Collect page arrows from primary selectors and the fallback.
   * @returns {Array<{el:Element,button:Element,side:'prev'|'next',host:Element,media:Element}>}
   */
  function collectUnits() {
    const { units, seen } = collectKnownArrowUnits();
    return units.concat(collectFallbackArrowUnits(seen));
  }
  /**
   * Determine whether the arrow is hidden (= clicks pass through it). The primary condition is pointer-events.
   * @param {Element|null} el Arrow wrapper element
   * @param {Element|null} button Inner button
   * @returns {boolean} true = hidden (clicks pass through)
   */
  function isHidden(el, button) {
    if (!el || !el.isConnected) return true;
    if (!rectOf(el)) return true;

    const nodes = button && button !== el ? [el, button] : [el];
    let clickable = false;
    for (const n of nodes) {
      if (!n || !n.isConnected) continue;
      const cs = getComputedStyle(n);
      if (cs.display === "none" || cs.visibility === "hidden") return true;
      if (cs.pointerEvents !== "none") clickable = true;
    }

    return !clickable;
  }

  /**
   * Return the topmost element receiving the click at the given coordinates,
   * excluding our own guards. Placed guards can be topmost, so without
   * excluding them the actual click target would be unknowable.
   * @param {number} x Viewport-relative X coordinate
   * @param {number} y Viewport-relative Y coordinate
   * @returns {Element|null} Topmost element (null when unavailable)
   */
  function topElementAt(x, y) {
    let stack;
    try {
      stack = document.elementsFromPoint(x, y);
    } catch (_) {
      stack = null;
    }
    if (!stack) return null;
    for (const node of stack) {
      if (node.nodeType !== INTERNAL.ELEMENT_NODE_TYPE) continue;
      if (isOwnNode(node)) continue;
      return node;
    }
    return null;
  }

  /**
   * Whether the element is part of the prev/next arrow control region. Even when
   * rec.el goes stale due to DOM re-creation, a new arrow node placed at the
   * same position is still recognized as the arrow.
   * @param {ArrowGuardRecord} rec Registry entry to check
   * @param {Element} node Element from the hit test
   * @returns {boolean} true = the arrow or an element inside it
   */
  function isArrowControl(rec, node) {
    if (rec.el && (node === rec.el || rec.el.contains(node))) return true;
    if (rec.button && (node === rec.button || rec.button.contains(node))) return true;
    return !!(node.closest && node.closest(WRAPPER_SELECTOR));
  }

  /**
   * Hit-test to verify whether clicks in the arrow region pass through the arrow
   * and reach behind it. Since the guard's purpose is only to prevent mis-operation
   * from pass-through clicks, do not place it where clicks actually reach an
   * operable arrow. Keep legacy behavior when the determination is impossible.
   * @param {ArrowGuardRecord} rec Registry entry to check
   * @param {{left:number,top:number,width:number,height:number}} rect Rectangle used for placement
   * @returns {boolean} true = pass-through (guard is needed)
   */
  function clickPassesThroughArrow(rec, rect) {
    const top = topElementAt(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!top) return true;
    return !isArrowControl(rec, top);
  }

  /**
   * Create the transparent dummy element. It has capture listeners
   * (stopPropagation + preventDefault) that absorb click / pointer events.
   * @returns {HTMLDivElement}
   */
  function createDummy() {
    const d = document.createElement("div");
    d.className = DUMMY_CLASS;
    d.setAttribute("aria-hidden", "true");
    d.style.cssText =
      "position:absolute;left:0;top:0;margin:0;padding:0;border:0;box-sizing:border-box;" +
      "pointer-events:auto;cursor:default;background:transparent;" +
      "z-index:" +
      Z_INDEX +
      ";";
    const absorb = (e) => {
      e.stopPropagation();
      if (e.cancelable) e.preventDefault();
    };
    for (const ev of DUMMY_EVENTS) {
      d.addEventListener(ev, absorb, true);
    }
    return d;
  }

  /**
   * Calculate overlay dimensions in the positioning container's coordinate space.
   * @param {Element} host Positioning container.
   * @param {{left:number,top:number,width:number,height:number}} rect Viewport rectangle.
   * @returns {{left:string,top:string,width:string,height:string}} CSS position values.
   */
  function getDummyPosition(host, rect) {
    const padding = CONFIG.DUMMY_PADDING;
    const hostRect = host.getBoundingClientRect();
    const hostStyle = getComputedStyle(host);
    const borderLeft = parseFloat(hostStyle.borderLeftWidth) || 0;
    const borderTop = parseFloat(hostStyle.borderTopWidth) || 0;

    return {
      left: rect.left - hostRect.left - borderLeft + host.scrollLeft - padding + "px",
      top: rect.top - hostRect.top - borderTop + host.scrollTop - padding + "px",
      width: rect.width + padding * 2 + "px",
      height: rect.height + padding * 2 + "px",
    };
  }

  /**
   * Apply only changed position properties to avoid unnecessary DOM mutations.
   * @param {HTMLDivElement} dummy Overlay element.
   * @param {{left:string,top:string,width:string,height:string}} position CSS position values.
   */
  function applyDummyPosition(dummy, position) {
    for (const property of Object.keys(position)) {
      if (dummy.style[property] !== position[property]) {
        dummy.style[property] = position[property];
      }
    }
  }

  /** Position the overlay without writing unchanged style values. */
  function positionDummy(dummy, host, rect) {
    applyDummyPosition(dummy, getDummyPosition(host, rect));
  }

  /**
   * Create the dummy if needed, and re-parent and position it when the host changed.
   * @param {ArrowGuardRecord} rec Registry entry to update
   * @param {{left:number,top:number,width:number,height:number}} rect Rectangle used for placement
   */
  function ensureDummy(rec, rect) {
    let host = rec.host;
    if (!host || !host.isConnected) {
      host = findHost(rec.el && rec.el.isConnected ? rec.el : rec.media);
      if (!host) return;
      rec.host = host;
    }
    if (rec.dummy && rec.dummy.parentElement !== host) {
      rec.dummy.remove();
      rec.dummy = null;
    }
    if (!rec.dummy) {
      rec.dummy = createDummy();
      host.appendChild(rec.dummy);
    }
    positionDummy(rec.dummy, host, rect);
  }

  /**
   * Remove the dummy (if present).
   * @param {ArrowGuardRecord} rec Registry entry to update
   */
  function removeDummy(rec) {
    if (rec.dummy) {
      rec.dummy.remove();
      rec.dummy = null;
    }
  }

  /**
   * Detect and absorb clicks on the guard via document capture.
   * @param {MouseEvent} e Click event
   */
  function onClickCapture(e) {
    if (registry.size === 0) return;
    const x = e.clientX;
    const y = e.clientY;
    if (x === INTERNAL.KEYBOARD_CLICK_COORDINATE && y === INTERNAL.KEYBOARD_CLICK_COORDINATE)
      return; // Synthetic click from the keyboard
    let candidate = null;
    for (const rec of registry.values()) {
      const dm = rec.dummy;
      if (!dm || !dm.isConnected) continue;
      const r = dm.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        candidate = dm;
        break;
      }
    }
    if (!candidate) return;

    let top;
    try {
      top = document.elementFromPoint(x, y);
    } catch (_) {
      top = null;
    }
    if (!top) return;
    if (top === candidate || candidate.contains(top)) {
      e.stopPropagation();
      if (e.cancelable) e.preventDefault();
    }
  }

  /**
   * Register or update a discovered arrow in the registry.
   * @param {{el:Element,button:Element,side:'prev'|'next',host:Element,media:Element}} unit
   * @returns {string} registry key
   */
  function registerUnit(unit) {
    const key = mediaKeyOf(unit.media) + ":" + unit.side;
    let rec = registry.get(key);

    if (!rec) {
      rec = {
        side: unit.side,
        el: null,
        button: null,
        host: unit.host,
        media: unit.media,
        cachedRect: null,
        lastVisibleAt: INTERNAL.UNSET_TIMESTAMP,
        dummy: null,
        missingSince: INTERNAL.UNSET_TIMESTAMP,
      };
      registry.set(key, rec);
      log("registered", unit.side);
    }

    rec.el = unit.el;
    rec.button = unit.button;
    rec.side = unit.side;
    if (!rec.media || !rec.media.isConnected) rec.media = unit.media;
    if (!rec.host || !rec.host.isConnected) rec.host = unit.host;
    rec.missingSince = INTERNAL.UNSET_TIMESTAMP;
    return key;
  }

  /**
   * Discard records not found in this scan after the grace period.
   * @param {Set<string>} seenKeys Registry keys found in this scan
   * @param {number} now performance.now() value
   */
  function pruneMissingUnits(seenKeys, now) {
    for (const [key, rec] of registry) {
      if (seenKeys.has(key)) continue;
      if (rec.missingSince === INTERNAL.UNSET_TIMESTAMP) rec.missingSince = now;

      const mediaAlive = !!(rec.media && rec.media.isConnected);
      if (!mediaAlive || now - rec.missingSince > CONFIG.PRUNE_MS) {
        removeDummy(rec);
        registry.delete(key);
        log("pruned", rec.side);
      }
    }
  }

  /** Discover page arrows and register, update, and prune registry entries. */
  function discover(now) {
    const seenKeys = new Set();
    for (const unit of collectUnits()) seenKeys.add(registerUnit(unit));
    pruneMissingUnits(seenKeys, now);
  }

  /**
   * Group records that belong to the same carousel.
   * @returns {Map<Element, ArrowGuardRecord[]>}
   */
  function groupRecordsByMedia() {
    const groups = new Map();
    for (const rec of registry.values()) {
      if (!rec.media) continue;
      let records = groups.get(rec.media);
      if (!records) groups.set(rec.media, (records = []));
      records.push(rec);
    }
    return groups;
  }

  /**
   * Decide whether a dummy is needed based on arrow state and user activity.
   * @param {ArrowGuardRecord} rec
   * @param {ArrowGuardRecord[]} siblings Records belonging to the same carousel
   * @param {number} now performance.now() value
   * @returns {{required:boolean,rect:Object|null}}
   */
  function getDummyRequirement(rec, siblings, now, edge) {
    const connected = !!(rec.el && rec.el.isConnected);
    const hidden = isHidden(rec.el, rec.button);
    const rect = connected ? rectOf(rec.el) : rec.cachedRect;
    if (rect) rec.cachedRect = rect;
    if (connected && !hidden) rec.lastVisibleAt = now;

    const atEdge =
      connected &&
      !!edge &&
      ((rec.side === "prev" && edge.atStart) || (rec.side === "next" && edge.atEnd));
    const arrowRemovedByPage = !connected && rec.missingSince > INTERNAL.UNSET_TIMESTAMP;
    if (arrowRemovedByPage || (!hidden && !atEdge) || !rect) {
      return { required: false, rect };
    }

    const siblingVisible = siblings.some(
      (sibling) => sibling !== rec && !isHidden(sibling.el, sibling.button),
    );
    const hovered = pointerInside(rectOf(rec.media));
    const recentlyVisible =
      rec.lastVisibleAt > INTERNAL.UNSET_TIMESTAMP &&
      now - rec.lastVisibleAt < CONFIG.SELF_GRACE_MS;

    if (!(siblingVisible || hovered || recentlyVisible)) {
      return { required: false, rect };
    }
    return { required: clickPassesThroughArrow(rec, rect), rect };
  }

  /**
   * Apply dummy creation/removal for a single registry entry.
   * @param {string} key registry key
   * @param {ArrowGuardRecord} rec
   * @param {ArrowGuardRecord[]} siblings Records belonging to the same carousel
   * @param {number} now performance.now() value
   */
  function evaluateRecord(key, rec, siblings, now, scrollable, edge) {
    if (!rec.media || !rec.media.isConnected) {
      removeDummy(rec);
      registry.delete(key);
      return;
    }
    if (!scrollable) {
      removeDummy(rec);
      return;
    }

    const requirement = getDummyRequirement(rec, siblings, now, edge);
    if (requirement.required) ensureDummy(rec, requirement.rect);
    else removeDummy(rec);
  }

  /** Decide dummy insertion/removal for all records from the current state. */
  function evaluate(now) {
    const groups = groupRecordsByMedia();
    const scrollability = new Map();
    const edgeStates = new Map();

    for (const [key, rec] of registry) {
      const media = rec.media;
      if (!scrollability.has(media)) {
        scrollability.set(media, isScrollable(media));
      }
      if (!edgeStates.has(media)) {
        const hasConnectedArrow = (groups.get(media) || []).some(
          (record) => record.el && record.el.isConnected,
        );
        edgeStates.set(
          media,
          scrollability.get(media) && hasConnectedArrow ? edgeState(media) : null,
        );
      }
      evaluateRecord(
        key,
        rec,
        groups.get(media) || [],
        now,
        scrollability.get(media),
        edgeStates.get(media),
      );
    }
  }

  /** Re-discover page state and synchronize the guard placement state. */
  function sync() {
    const now = performance.now();
    discover(now);
    evaluate(now);
  }
  /** Debounce synchronization after DOM mutations. */
  function scheduleSync() {
    if (mutationTimer) return;
    mutationTimer = setTimeout(() => {
      mutationTimer = null;
      sync();
    }, CONFIG.MUTATION_DEBOUNCE_MS);
  }

  /** Coalesce synchronization into the next animation frame. */
  function scheduleFrame() {
    if (framePending) return;
    framePending = true;
    requestAnimationFrame(() => {
      framePending = false;
      sync();
    });
  }

  /** Lightweight evaluation of existing records after pointer movement. */
  function scheduleEvaluate() {
    if (evalPending) return;
    evalPending = true;
    requestAnimationFrame(() => {
      evalPending = false;
      evaluate(performance.now());
    });
  }

  /**
   * Pointer move: record raw coordinates and schedule a lightweight evaluation.
   * @param {PointerEvent} e
   */
  function onPointerMove(e) {
    trackPointer(e);
    scheduleEvaluate();
  }
  /** @type {number} Last synchronous pointer-down evaluation timestamp. */
  let lastDownAt = INTERNAL.UNSET_TIMESTAMP;
  /**
   * Determine whether an event target belongs to a known or recognizable carousel.
   * @param {EventTarget|null} target Event target.
   * @returns {boolean} Whether the target is inside a carousel context.
   */
  function isCarouselTarget(target) {
    if (!target || target.nodeType !== INTERNAL.ELEMENT_NODE_TYPE) return false;
    for (const rec of registry.values()) {
      if (rec.media && rec.media.isConnected && rec.media.contains(target)) return true;
    }
    return !!(target.closest && target.closest(SELECTORS.CAROUSEL_CONTEXT));
  }

  /** Handle a press before the page's own click handlers run.
   * @param {PointerEvent|MouseEvent} e Pointer or mouse down event.
   */
  function onPointerDown(e) {
    trackPointer(e);
    if (registry.size === 0) return;

    const now = performance.now();
    if (now - lastDownAt < INTERNAL.POINTER_THROTTLE_MS) return;
    lastDownAt = now;
    if (isCarouselTarget(e.target)) sync();
  }
  /** @type {{t:number}} Timestamp used to throttle synchronous scroll evaluations. */
  const scrollSyncAt = { t: INTERNAL.UNSET_TIMESTAMP };
  /**
   * Scroll handler: evaluate synchronously inside registered carousels, otherwise join the rAF queue.
   * @param {Event} e
   */
  function onScroll(e) {
    const t = e.target;
    if (registry.size > 0 && t && t.nodeType === INTERNAL.ELEMENT_NODE_TYPE) {
      for (const rec of registry.values()) {
        if (rec.media && rec.media.isConnected && rec.media.contains(t)) {
          const now = performance.now();
          if (now - scrollSyncAt.t >= INTERNAL.POINTER_THROTTLE_MS) {
            scrollSyncAt.t = now;
            evaluate(now);
          }
          scheduleFrame();
          return;
        }
      }
    }
    scheduleFrame();
  }

  /**
   * CSS fade in/out produces neither mutations nor pointer movement, so
   * re-evaluate at a fixed interval (TICK_MS) to avoid missing state changes.
   * Does nothing when there are no records or the tab is hidden.
   */
  function startTicker() {
    setInterval(() => {
      if (registry.size > 0 && document.visibilityState !== "hidden") {
        evaluate(performance.now());
      }
    }, CONFIG.TICK_MS);
  }

  /**
   * Determine whether a mutation was caused by the dummies we inserted.
   * Ignoring this is required to avoid a re-scan chain of
   * "dummy added/positioned → observer → sync → reposition".
   * @param {Node} node
   * @returns {boolean}
   */
  function isOwnNode(node) {
    if (!node || node.nodeType !== INTERNAL.ELEMENT_NODE_TYPE) return false;
    return node.classList.contains(DUMMY_CLASS) || !!node.closest("." + DUMMY_CLASS);
  }

  /**
   * MutationObserver callback: schedule a re-scan for external changes
   * (ignoring changes caused by our own dummies).
   * @param {MutationRecord[]} records
   */
  function onMutations(records) {
    for (const m of records) {
      if (isOwnNode(m.target)) continue;
      const nodes = [].concat([...m.addedNodes], [...m.removedNodes]);
      const external = nodes.length === 0 || nodes.some((n) => !isOwnNode(n));
      if (external) return scheduleSync();
    }
  }

  /** @type {MutationObserver} Observes page changes affecting carousel controls. */
  const observer = new MutationObserver(onMutations);

  /** Wire up the observer and event listeners, then start the first sync and periodic evaluation. */
  function start() {
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: OBSERVED_ATTRIBUTES,
    });

    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", scheduleFrame);
    window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("click", onClickCapture, true);

    sync();
    startTicker();
    log("initialized");
  }
  /**
   * Entry point: wait for body via polling if missing, set the startup marker, and start.
   */
  function init() {
    if (!document.body) {
      const iv = setInterval(() => {
        if (document.body) {
          clearInterval(iv);
          init();
        }
      }, INTERNAL.BODY_POLL_MS);
      return;
    }
    try {
      document.documentElement.setAttribute("data-x-arrow-guard", "ready");
    } catch (_) {
      /* ignore */
    }

    start();
  }

  init();
})();
