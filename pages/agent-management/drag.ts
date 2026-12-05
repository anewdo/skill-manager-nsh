import {
  cleanup,
  computed,
  createAnimatedValue,
  LayoutAnimation,
  signal,
  type ListRef,
} from "nsh";
import type { AgentSummary } from "../../lib/types";
import {
  dragScrollSpeed,
  dragSlot,
  DRAG_CARD_GAP,
  DRAG_PADDING_BOTTOM,
  DRAG_PADDING_X,
} from "./model";

export interface DragPoint {
  x: number;
  y: number;
}

/** The card's frame in the window, where a drag starts it. */
export interface DragCardRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The window box the grid occupies, fixed while a drag is held. */
interface DragViewport {
  left: number;
  top: number;
  height: number;
}

/** A drag in progress: the card, where the pointer pressed and the card's frame. */
interface DragSession {
  key: string;
  /** The card's place in the order when the drag began, which a cancel restores. */
  index: number;
  columns: number;
  start: DragPoint;
  rect: DragCardRect;
  viewport: DragViewport;
}

/** Everything a card hands over when it lifts off its slot. */
export interface DragStart {
  key: string;
  /** Its place in the order on screen. */
  index: number;
  columns: number;
  /** Where the pointer pressed, which the card keeps under it. */
  start: DragPoint;
  /** Where the pointer is at the moment the drag begins. */
  current: DragPoint;
  rect: DragCardRect;
}

/** The copy under the pointer, which outlives the gesture while it lands. */
export interface DragGhost {
  key: string;
  width: number;
}

export interface CardDragOptions {
  /** The order on screen, which a drag previews and a drop saves. */
  agents: () => AgentSummary[];
  saveOrder: (keys: string[]) => Promise<void>;
}

/** How long a card takes to slide into the slot a drag puts it in. */
const DRAG_MOVE_MS = 150;

/**
 * One card's drag: the copy that follows the pointer, the order it previews
 * and the list scrolling at the viewport's edges. The page reads it; only the
 * drag itself moves its values.
 */
export function createCardDrag(options: CardDragOptions) {
  const drag = signal<DragSession | null>(null);
  const ghost = signal<DragGhost | null>(null);
  const dragOrder = signal<string[] | null>(null);
  const ghostX = createAnimatedValue(0);
  const ghostY = createAnimatedValue(0);
  const draggedAgent = computed(() => {
    const key = ghost()?.key;
    if (key === undefined) {
      return null;
    }
    return options.agents().find((agent) => agent.key === key) ?? null;
  });

  let list: ListRef | null = null;
  let scrollOffset = 0;
  let maxScroll = 0;
  let pointer: DragPoint = { x: 0, y: 0 };
  let frame = 0;
  let frameTime = 0;
  let attempt = 0;

  /** The list a drag scrolls, handed over once it mounts. */
  function attachList(node: ListRef | null): void {
    list = node;
  }

  /** The list's scroll position, which a drag reads while it scrolls. */
  function reportScroll(offset: number, contentHeight: number, viewportHeight: number): void {
    scrollOffset = offset;
    if (contentHeight > 0 && viewportHeight > 0) {
      maxScroll = Math.max(0, contentHeight - viewportHeight);
    }
    if (drag() !== null) {
      updateTarget();
    }
  }

  function draggingKey(): string | null {
    return ghost()?.key ?? null;
  }

  /** Whether a drag gesture is held right now. */
  function dragActive(): boolean {
    return drag() !== null;
  }

  /** Where the card at `index` sits in the window at the current scroll. */
  function slotPoint(index: number, session: DragSession): DragPoint {
    const column = index % session.columns;
    const row = Math.floor(index / session.columns);
    return {
      x:
        session.viewport.left +
        DRAG_PADDING_X +
        column * (session.rect.width + DRAG_CARD_GAP),
      y:
        session.viewport.top -
        scrollOffset +
        row * (session.rect.height + DRAG_CARD_GAP),
    };
  }

  /** Moves the previewed order's gap to the slot under the floating card. */
  function updateTarget(): void {
    const session = drag();
    const order = dragOrder();
    if (session === null || order === null) {
      return;
    }
    const centerX =
      pointer.x + (session.rect.left - session.start.x) + session.rect.width / 2;
    const centerY =
      pointer.y + (session.rect.top - session.start.y) + session.rect.height / 2;
    const target = dragSlot(centerX, centerY, {
      viewportLeft: session.viewport.left,
      viewportTop: session.viewport.top,
      scrollOffset,
      columns: session.columns,
      cardWidth: session.rect.width,
      cardHeight: session.rect.height,
      count: order.length,
    });
    if (target === order.indexOf(session.key)) {
      return;
    }
    const next = order.filter((key) => key !== session.key);
    next.splice(target, 0, session.key);
    // The cells keep their identity, so the reorder can slide instead of jumping.
    LayoutAnimation.configureNext(LayoutAnimation.create(DRAG_MOVE_MS, "easeInEaseOut"));
    dragOrder.set(next);
  }

  /** Scrolls at the viewport's edges while the pointer rests there. */
  function tick(now: number): void {
    frame = 0;
    const session = drag();
    if (session === null) {
      return;
    }
    if (frameTime === 0) {
      frameTime = now;
    }
    const dt = Math.min(Math.max(now - frameTime, 0), 50) / 1000;
    frameTime = now;
    const speed = dragScrollSpeed(
      pointer.y,
      session.viewport.top,
      session.viewport.top + session.viewport.height,
    );
    if (speed !== 0) {
      const next = Math.min(Math.max(scrollOffset + speed * dt, 0), maxScroll);
      if (Math.abs(next - scrollOffset) > 0.5) {
        scrollOffset = next;
        list?.scrollToOffset({ offset: next, animated: false });
        updateTarget();
      }
    }
    frame = requestAnimationFrame(tick);
  }

  function stopScroll(): void {
    if (frame !== 0) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    frameTime = 0;
  }

  /** Lifts the card and starts following the pointer from where it was pressed. */
  async function beginDrag(start: DragStart): Promise<void> {
    if (drag() !== null || ghost() !== null) {
      return;
    }
    const ticket = ++attempt;
    const measured = list === null ? null : await list.measure();
    if (ticket !== attempt || drag() !== null || ghost() !== null || measured === null) {
      return;
    }
    const viewport: DragViewport = {
      left: measured.pagePosition.x,
      top: measured.pagePosition.y,
      height: measured.bounds.size.height,
    };
    pointer = start.current;
    const agents = options.agents();
    const rows = Math.ceil(agents.length / Math.max(1, start.columns));
    // Until the list's first scroll event, the content's height is estimated
    // from the card grid; `reportScroll` replaces it with the list's own.
    const content =
      rows * start.rect.height +
      Math.max(rows - 1, 0) * DRAG_CARD_GAP +
      DRAG_PADDING_BOTTOM;
    maxScroll = Math.max(0, content - measured.bounds.size.height);
    ghostX.set(start.rect.left + (start.current.x - start.start.x));
    ghostY.set(start.rect.top + (start.current.y - start.start.y));
    drag.set({ ...start, viewport });
    dragOrder.set(agents.map((agent) => agent.key));
    ghost.set({ key: start.key, width: start.rect.width });
    frameTime = 0;
    frame = requestAnimationFrame(tick);
    updateTarget();
  }

  /** Keeps the floating card's grabbed point under the pointer. */
  function dragTo(point: DragPoint): void {
    const session = drag();
    if (session === null) {
      return;
    }
    pointer = point;
    ghostX.set(session.rect.left + (point.x - session.start.x));
    ghostY.set(session.rect.top + (point.y - session.start.y));
    updateTarget();
  }

  /** Drops the card onto the slot its copy points at and saves that order. */
  async function finishDrag(): Promise<void> {
    attempt += 1;
    const session = drag();
    const order = dragOrder();
    if (session === null || order === null || ghost() === null) {
      return;
    }
    stopScroll();
    drag.set(null);
    const landing = slotPoint(order.indexOf(session.key), session);
    await Promise.all([
      ghostX.timing(landing.x, { duration: DRAG_MOVE_MS, easing: "easeOut" }),
      ghostY.timing(landing.y, { duration: DRAG_MOVE_MS, easing: "easeOut" }),
    ]);
    ghost.set(null);
    LayoutAnimation.configureNext(LayoutAnimation.create(DRAG_MOVE_MS, "easeInEaseOut"));
    dragOrder.set(null);
    const before = options.agents().map((agent) => agent.key);
    if (before.length === order.length && before.every((key, index) => order[index] === key)) {
      return;
    }
    await options.saveOrder(order);
  }

  /** Esc or a cancelled gesture: the copy returns and the order stays as it was. */
  async function cancelDrag(): Promise<void> {
    attempt += 1;
    const session = drag();
    if (session === null) {
      return;
    }
    stopScroll();
    drag.set(null);
    const origin = slotPoint(session.index, session);
    LayoutAnimation.configureNext(LayoutAnimation.create(DRAG_MOVE_MS, "easeInEaseOut"));
    dragOrder.set(null);
    await Promise.all([
      ghostX.timing(origin.x, { duration: DRAG_MOVE_MS, easing: "easeOut" }),
      ghostY.timing(origin.y, { duration: DRAG_MOVE_MS, easing: "easeOut" }),
    ]);
    ghost.set(null);
  }

  cleanup(() => {
    stopScroll();
  });

  return {
    ghost,
    draggedAgent,
    ghostX,
    ghostY,
    dragOrder,
    attachList,
    reportScroll,
    draggingKey,
    dragActive,
    beginDrag,
    dragTo,
    finishDrag,
    cancelDrag,
  };
}
