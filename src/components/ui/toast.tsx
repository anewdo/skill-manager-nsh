import { effect, Overlay, signal, untracked } from "nsh";
import { Toast, type ToastTransitionStatus } from "nsh/base";
import { CircleCheck, Info } from "nsh-icon-lucide";
import { Icon } from "./icon";
import { Label } from "./text";

export interface ToastMessage {
  id: string;
  tone: "success" | "info";
  message: string;
}

export interface ToastHostProps {
  message: ToastMessage | null;
  /** Distance from the root view's top; callers avoid their own toolbars. */
  top?: number;
}

/** A single passive capsule; its complete subtree passes pointer events through. */
export function ToastHost(props: ToastHostProps) {
  const shown = signal<ToastMessage | null>(null);
  const status = signal<ToastTransitionStatus>("starting");
  effect(() => {
    const next = props.message;
    let timer: ReturnType<typeof setTimeout>;
    untracked(() => {
      if (next) {
        const replaced = shown()?.id !== next.id;
        shown.set(next);
        status.set(replaced ? "starting" : "present");
        timer = setTimeout(() => status.set("present"), 16);
      } else {
        status.set("ending");
        timer = setTimeout(() => shown.set(null), 160);
      }
    });
    return () => clearTimeout(timer);
  });

  return (
    <If when={shown()}>
      {(message) => (
        <Overlay class="inset-x-0 items-center px-4" style={{ top: props.top ?? 14, pointerEvents: "none", maxWidth: "100%" }}>
          <Toast
            transitionStatus={status()}
            swipeDirection={null}
            role="status"
            accessibilityLabel={message().message}
            class="max-w-[360px] min-h-9 flex-row items-center gap-2 rounded-full bg-foreground px-3.5 py-2 shadow-raised transition-all duration-150 ease-out"
            style={{ pointerEvents: "none" }}
            startingClass="opacity-0 -translate-y-1"
            endingClass="opacity-0 -translate-y-1"
          >
            <Icon icon={message().tone === "success" ? CircleCheck : Info} color="background" size={15} />
            <Label variant="caption" tone="inverse" lines={2} class="min-w-0 shrink">
              {message().message}
            </Label>
          </Toast>
        </Overlay>
      )}
    </If>
  );
}
