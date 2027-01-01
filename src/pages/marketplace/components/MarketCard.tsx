import { View } from "nsh";
import { Check, Download, Eye } from "nsh-icon-lucide";
import { Button, Card, Icon, Label } from "../../../components/ui";
import type { MessageKey } from "../../../i18n";
import { formatCount } from "../../../lib/format";
import type { InstallStatus, MarketplaceSkill } from "../../../lib/types";
import type { TextFn } from "../../../store";
import type { MarketAvatars } from "../avatars";
import { MarketAvatar } from "./MarketAvatar";

const statusKeys: Record<InstallStatus, MessageKey> = {
  available: "marketplace.card.install",
  queued: "operation.waiting",
  installing: "marketplace.card.installing",
  installed: "marketplace.card.installed",
};

export interface InstallButtonProps {
  status: InstallStatus;
  text: TextFn;
  onPress: () => void;
  testID?: string;
}

/** The button that installs an entry, and says where the install is once started. */
export function InstallButton(props: InstallButtonProps) {
  return (
    <Button
      label={props.text(statusKeys[props.status])}
      icon={props.status === "installed" ? Check : Download}
      variant={props.status === "installed" ? "ghost" : "primary"}
      size="sm"
      busy={props.status === "queued" || props.status === "installing"}
      disabled={props.status !== "available"}
      onPress={props.onPress}
      testID={props.testID}
    />
  );
}

export interface MarketCardProps {
  entry: MarketplaceSkill;
  status: InstallStatus;
  /** Whether the entry has an owner, so the card always holds the avatar's place. */
  avatarOwner: string | null;
  avatars: MarketAvatars;
  text: TextFn;
  onPreview: (entry: MarketplaceSkill) => void;
  onInstall: (entry: MarketplaceSkill) => void;
}

/** One Marketplace Entry of the grid: it stays put under the pointer. */
export function MarketCard(props: MarketCardProps) {
  return (
    <Card class="flex-1 gap-3 p-4" testID={`market-entry-${props.entry.name}`}>
      <View class="flex-row items-center gap-3">
        <If when={props.avatarOwner}>
          {(owner) => (
            <View class="relative">
              <MarketAvatar
                owner={owner()}
                avatars={props.avatars}
                testID={`market-avatar-${props.entry.name}`}
                placeholderTestID={`market-avatar-placeholder-${props.entry.name}`}
              />
              {/* Once installed, the avatar says so before the button is read. */}
              <If when={props.status === "installed"}>
                {() => (
                  <View class="absolute -right-1 -bottom-1 h-4 w-4 items-center justify-center rounded-full border border-card bg-success">
                    <Icon icon={Check} size={10} color="primary-foreground" />
                  </View>
                )}
              </If>
            </View>
          )}
        </If>
        <View class="flex-1 gap-0.5">
          <Label variant="strong" lines={1}>
            {props.entry.name}
          </Label>
          <Label variant="caption" tone="muted" lines={1}>
            {props.entry.source}
          </Label>
        </View>
      </View>
      <View class="flex-1" />
      <View class="flex-row items-center gap-2">
        <View class="flex-row items-center gap-1 rounded-full bg-muted px-2 py-0.5">
          <Icon icon={Download} size={12} />
          <Label variant="caption" tone="muted">
            {formatCount(props.entry.installs)}
          </Label>
        </View>
        <View class="flex-1" />
        <Button
          label={props.text("marketplace.card.preview")}
          icon={Eye}
          variant="ghost"
          size="sm"
          onPress={() => props.onPreview(props.entry)}
          testID={`market-preview-${props.entry.name}`}
        />
        <InstallButton
          status={props.status}
          text={props.text}
          onPress={() => props.onInstall(props.entry)}
          testID={`market-install-${props.entry.name}`}
        />
      </View>
    </Card>
  );
}
