import { View } from "nsh";
import { Icon } from "../../../components/icon";
import { Card, Label } from "../../../components/ui";
import type { InstalledSkill } from "../../../lib/types";
import type { TextFn } from "../../../store";

/** One member of a Preset: a read-only card that opens a SKILL.md preview. */
export function PresetSkillCard(props: {
  text: TextFn;
  skill: InstalledSkill;
  description?: string;
  onOpen: (skill: InstalledSkill) => void;
}) {
  return (
    <Card
      class="min-h-[110px] flex-1 gap-1 px-4 py-2.5"
      interactive
      onPress={() => props.onOpen(props.skill)}
      testID={`preset-skill-${props.skill.id}`}
    >
      <Label lines={1}>{props.skill.display_name}</Label>
      <Label variant="caption" tone="muted" lines={2}>
        {props.description ?? "\u00A0"}
      </Label>
      <View class="flex-1" />
      <View class="flex-row items-center gap-1.5">
        <View class="flex-1" />
        <Icon name="layers" size={12} color="muted-foreground" />
      </View>
    </Card>
  );
}
