import type { JSX } from "nsh";
import { Collapsible as BaseCollapsible } from "nsh/base";

export interface CollapsibleProps {
  open: boolean;
  children?: JSX.Element;
  content?: JSX.Element;
  class?: string;
}

export function Collapsible(props: CollapsibleProps) {
  return (
    <BaseCollapsible open={props.open} class={props.class} content={props.content}>
      {props.children}
    </BaseCollapsible>
  );
}
