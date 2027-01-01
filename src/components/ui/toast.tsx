import { Overlay, View, type ViewStyle } from "nsh";
import {
  Toast,
  ToastStack,
  type Anchor,
  type ToastTransitionStatus,
} from "nsh/base";
import { CircleAlert, CircleCheck, Info, TriangleAlert } from "nsh-icon-lucide";
import { Icon, type IconColor } from "./icon";
import { cx } from "./cx";
import { Label } from "./text";

export type ToastTone = "success" | "error" | "warning" | "info";

/** The window edge the stack is anchored to; see `ToastStack`'s `placement`. */
export type ToastPlacement = Anchor;

export interface ToastMessage {
  id: string;
  tone: ToastTone;
  message: string;
  status: ToastTransitionStatus;
}

/** A narrower stack than the old 360px host. */
export const TOAST_WIDTH = 320;

/** Layers shown while the stack is collapsed, and the store's on-screen limit. */
export const MAX_TOASTS = 3;

const toastLook: Record<
  ToastTone,
  { accent: string; icon: string; color: IconColor; iconBox: string }
> = {
  success: {
    accent: "bg-success",
    icon: CircleCheck,
    color: "success",
    iconBox: "bg-success/12",
  },
  error: {
    accent: "bg-destructive",
    icon: CircleAlert,
    color: "destructive",
    iconBox: "bg-destructive/12",
  },
  warning: {
    accent: "bg-warning",
    icon: TriangleAlert,
    color: "warning",
    iconBox: "bg-warning/12",
  },
  info: {
    accent: "bg-muted-foreground",
    icon: Info,
    color: "muted-foreground",
    iconBox: "bg-muted",
  },
};

/** Where the Overlay puts the stack for each of the eight anchors. */
const alignment: Record<
  ToastPlacement,
  { cross: ViewStyle["alignItems"]; main: ViewStyle["justifyContent"] }
> = {
  topLeft: { cross: "flex-start", main: "flex-start" },
  topCenter: { cross: "center", main: "flex-start" },
  topRight: { cross: "flex-end", main: "flex-start" },
  bottomLeft: { cross: "flex-start", main: "flex-end" },
  bottomCenter: { cross: "center", main: "flex-end" },
  bottomRight: { cross: "flex-end", main: "flex-end" },
  leftCenter: { cross: "flex-start", main: "center" },
  rightCenter: { cross: "flex-end", main: "center" },
};

function overlayStyle(placement: ToastPlacement): ViewStyle {
  const { cross, main } = alignment[placement];
  return {
    pointerEvents: "box-none",
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 16,
    alignItems: cross,
    justifyContent: main,
  };
}

export interface ToastHostProps {
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
  /** The window edge to appear at (default: top right). */
  placement?: ToastPlacement;
  /** The stack was expanded or collapsed by the pointer. */
  onExpandedChange?: (expanded: boolean) => void;
  /** Escape or the back button while it holds toasts. */
  onCancel?: () => void;
}

/** The app's toasts: nsh/base's stack of layers at one window edge. */
export function ToastHost(props: ToastHostProps) {
  const placement = props.placement ?? "topRight";
  const upward = placement.startsWith("bottom");
  const leftward = placement.endsWith("Left") || placement === "leftCenter";

  return (
    <Overlay style={overlayStyle(placement)}>
      <ToastStack
        placement={placement}
        motion={{ collapsedVisible: MAX_TOASTS, duration: 380, exitDuration: 220 }}
        style={{ width: TOAST_WIDTH, maxWidth: "100%" }}
        closeOnEscape={props.onCancel !== undefined}
        onExpandedChange={(event) => props.onExpandedChange?.(event.expanded)}
        onCancel={props.onCancel}
      >
        <Each of={props.toasts} key={(toast) => toast.id}>
          {(toast) => (
            <Toast
              transitionStatus={toast().status}
              class="overflow-hidden rounded-(--radius-lg) border border-border bg-popover shadow-raised transition-all duration-200 ease-out"
              startingClass={
                upward
                  ? "opacity-0 translate-y-4"
                  : "opacity-0 -translate-y-4"
              }
              endingClass="opacity-0 scale-95"
              swipingClass="transition-none"
              swipeDirection={leftward ? "left" : "right"}
              accessibilityLabel={toast().message}
              onDismissRequest={() => props.onDismiss(toast().id)}
            >
              <View
                class="flex-row items-start gap-2.5 px-3 py-2.5"
                onPress={() => props.onDismiss(toast().id)}
                testID={`toast-${toast().tone}`}
              >
                <View
                  class={cx(
                    "h-6 w-6 items-center justify-center rounded-full",
                    toastLook[toast().tone].iconBox,
                  )}
                >
                  <Icon
                    icon={toastLook[toast().tone].icon}
                    color={toastLook[toast().tone].color}
                    size={14}
                  />
                </View>
                <Label class="flex-1">{toast().message}</Label>
              </View>
              <View
                class={cx(
                  "pointer-events-none absolute inset-y-0 left-0 w-0.5",
                  toastLook[toast().tone].accent,
                )}
              />
            </Toast>
          )}
        </Each>
      </ToastStack>
    </Overlay>
  );
}
