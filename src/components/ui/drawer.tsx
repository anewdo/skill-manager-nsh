import { View, type JSX } from "nsh";
import { Sheet } from "nsh/base";
import { X } from "nsh-icon-lucide";
import { IconButton } from "./button";
import { Label } from "./text";

export interface DrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  /** The label of the close button in its header. */
  closeLabel: string;
  /** The user asked to close it: set `open` to false. */
  onClose: () => void;
  onClosed?: () => void;
  /** Its content, under the header. */
  children?: JSX.Element;
  footer?: JSX.Element;
}

/** A right-side panel over the page, for work that keeps the page in sight. */
export function Drawer(props: DrawerProps) {
  return (
    <Sheet
      open={props.open}
      side="right"
      closeOnEscape
      closeOnBackdropPress
      accessibilityLabel={props.title}
      popupClass="h-full w-[460px] border-l border-border bg-popover shadow-overlay"
      popupStyle={{ maxWidth: "100%" }}
      backdropClass="bg-overlay"
      footerClass="border-t border-border bg-popover px-4 py-3"
      footer={props.footer}
      onOpenChange={(event) => {
        if (!event.open) {
          props.onClose();
        }
      }}
      onClose={props.onClosed}
    >
      <View class="h-full gap-3 p-4">
        <View class="flex-row items-start gap-3">
          <View class="flex-1 gap-0.5">
            <Label variant="heading">{props.title}</Label>
            <If when={props.subtitle}>
              {(subtitle) => (
                <Label variant="caption" tone="muted" lines={1}>
                  {subtitle()}
                </Label>
              )}
            </If>
          </View>
          <IconButton
            icon={X}
            label={props.closeLabel}
            onPress={props.onClose}
            testID="drawer-close"
          />
        </View>
        <View class="flex-1 overflow-hidden">{props.children}</View>
      </View>
    </Sheet>
  );
}
