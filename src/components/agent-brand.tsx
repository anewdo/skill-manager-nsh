import { Image, View } from "nsh";
import type { ImageAsset } from "nsh";

import antigravity from "../../assets/agents/antigravity.svg";
import claudeCode from "../../assets/agents/claude-code.svg";
import codex from "../../assets/agents/codex.svg";
import cursor from "../../assets/agents/cursor.svg";
import deepseekHarness from "../../assets/agents/deepseek-harness.svg";
import geminiCli from "../../assets/agents/gemini-cli.svg";
import pi from "../../assets/agents/pi.svg";
import qoder from "../../assets/agents/qoder.svg";
import trae from "../../assets/agents/trae.svg";
import { Bot } from "nsh-icon-lucide";
import { Icon } from "./ui";

const BRANDS: Record<string, ImageAsset> = {
  antigravity,
  claude_code: claudeCode,
  codex,
  cursor,
  deepseek_harness: deepseekHarness,
  gemini_cli: geminiCli,
  pi,
  qoder,
  trae,
  trae_cn: trae,
};

/** One shared presentation for built-in Agent logos and the fallback mark. */
export function AgentBrand(props: { agentKey: string; size?: number; class?: string }) {
  const size = props.size ?? 28;
  return (
    <View
      class={`items-center justify-center rounded-md border border-border bg-brand-tile ${props.class ?? ""}`}
      style={{ width: size, height: size }}
      testID={`agent-brand-${props.agentKey}`}
    >
      <If
        when={BRANDS[props.agentKey]}
        else={<Icon icon={Bot} size={Math.round(size * 0.6)} color="muted-foreground" />}
      >
        {(asset) => (
          <Image
            src={asset()}
            style={{
              width: Math.round(size * 0.7),
              height: Math.round(size * 0.7),
              objectFit: "contain",
            }}
          />
        )}
      </If>
    </View>
  );
}
