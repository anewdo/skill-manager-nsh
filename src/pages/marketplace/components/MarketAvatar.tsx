import { Image, resource, token, View } from "nsh";
import { Package } from "nsh-icon-lucide";
import { Icon } from "../../../components/ui";
import type { MarketAvatars } from "../avatars";

export function MarketAvatar(props: {
  owner: string;
  avatars: MarketAvatars;
  size?: "sm" | "md";
  testID: string;
  placeholderTestID?: string;
}) {
  const loaded = resource(() => ({ owner: props.owner, version: props.avatars.generation() }),
    async (source, { signal }) => ({ ...source, url: await props.avatars.load(source.owner, signal) }));
  const image = () => {
    const result = loaded();
    return result?.owner === props.owner && result.version === props.avatars.generation()
      && result.url !== null && !props.avatars.isFailed(props.owner) ? [{ ...result, url: result.url }] : [];
  };
  const diameter = () => props.size === "sm" ? 20 : 36;
  const shape = () => ({
    width: diameter(),
    height: diameter(),
    borderRadius: diameter() / 2,
    backgroundColor: token("muted"),
    borderWidth: 1,
    borderColor: token("border"),
    flexShrink: 0,
  });
  return (
    <View>
      <If when={image().length === 0}>
        <View class="items-center justify-center" style={shape()} testID={props.placeholderTestID ?? `${props.testID}-placeholder`}>
          <Icon icon={Package} size={props.size === "sm" ? 12 : 16} />
        </View>
      </If>
      <Each of={image()} key={(item) => `${item.owner}:${item.version}`}>
        {(item) => {
          const current = item();
          return <Image
            src={current.url}
            style={shape()}
            onError={() => props.avatars.failed(current.owner, current.version)}
            testID={props.testID}
          />;
        }}
      </Each>
    </View>
  );
}
