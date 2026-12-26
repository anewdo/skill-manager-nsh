import { ToastHost, type ToastPlacement } from "../components/ui";
import type { AppStore } from "../store";

/** The store's toast stack, drawn at one window edge. */
export function Toasts(props: { store: AppStore; placement: ToastPlacement }) {
  return (
    <ToastHost
      toasts={props.store.toasts()}
      onDismiss={props.store.dismissToast}
      placement={props.placement}
      onExpandedChange={props.store.setToastsExpanded}
      onCancel={props.store.dismissNewestToast}
    />
  );
}
