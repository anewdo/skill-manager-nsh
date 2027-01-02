import { cleanup, context, untracked, type ViewRef } from "nsh";

export const FloatingFeedbackArea = context<{
  update: (owner: object, bottom: number | null) => void;
} | null>(null);

/** Measures protected controls in the current root view for passive feedback. */
export function useFeedbackBoundary(enabled = true) {
  const area = FloatingFeedbackArea();
  const owner = {};
  let view: ViewRef | undefined;
  let alive = true;
  cleanup(() => {
    alive = false;
    untracked(() => area?.update(owner, null));
  });
  return {
    ref: (value: ViewRef) => { view = value; },
    onLayout: () => {
      if (!area || !enabled) return;
      void view?.measure().then((frame) => {
        if (alive && frame) area.update(owner, frame.pagePosition.y + frame.bounds.size.height + 8);
      });
    },
  };
}
