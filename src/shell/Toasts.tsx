import { cleanup, context, signal, View, type JSX, type Signal, type ViewRef } from "nsh";
import { ToastHost } from "../components/ui";
import type { AppStore } from "../store";

/** Sheet has a separate modal root; only its host is mounted while it is open. */
export const DrawerToastLayer = context<Signal<boolean> | null>(null);

/** Measures the drawer's search area in its modal root. */
export function DrawerToasts(props: { store: AppStore; children?: JSX.Element }) {
  const top = signal(132);
  let view: ViewRef | undefined;
  let alive = true;
  cleanup(() => { alive = false; });
  return (
    <View ref={(value) => { view = value; }} onLayout={() => {
      void view?.measure().then((frame) => {
        if (alive && frame) top.set(frame.pagePosition.y + frame.bounds.size.height + 8);
      });
    }}>
      {props.children}
      <Toasts store={props.store} top={top()} />
    </View>
  );
}

export function Toasts(props: { store: AppStore; top?: number }) {
  return (
    <ToastHost
      message={props.store.toastMessage()}
      top={props.top}
    />
  );
}
