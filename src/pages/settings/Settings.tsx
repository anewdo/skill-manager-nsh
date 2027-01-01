import { Scroll, View } from "nsh";
import { CircleAlert, CircleCheck, Database, Globe, Palette, X } from "nsh-icon-lucide";
import {
  Banner,
  Button,
  Icon,
  IconButton,
  Label,
  Modal,
  Page,
  Section,
  Segmented,
  SelectField,
  SettingRow,
  Switch,
  TextField,
} from "../../components/ui";
import type { MessageKey } from "../../i18n";
import type { ConnectivityTarget, DeployMode, Language, ProxyMode, Theme } from "../../lib/types";
import type { AppStore } from "../../store";
import { createSettingsController } from "./controller";
import {
  connectivityFailureText,
  DEPLOY_MODES,
  MIRROR_OPTIONS,
  UPDATE_CHECK_INTERVALS,
  updateCheckIntervalHours,
} from "./model";

const languages: Language[] = ["zh_cn", "en"];
const themes: Theme[] = ["system", "light", "dark"];
const proxyModes: ProxyMode[] = ["system", "none", "custom"];

const languageKeys: Record<Language, MessageKey> = {
  zh_cn: "settings.language.zh_cn",
  en: "settings.language.en",
};

const themeKeys: Record<Theme, MessageKey> = {
  system: "settings.theme.system",
  light: "settings.theme.light",
  dark: "settings.theme.dark",
};

const syncModeKeys: Record<DeployMode, MessageKey> = {
  link: "settings.sync.link",
  copy: "settings.sync.copy",
};

const proxyModeKeys: Record<ProxyMode, MessageKey> = {
  system: "settings.proxy.mode.system",
  none: "settings.proxy.mode.none",
  custom: "settings.proxy.mode.custom",
};

const targetKeys: Record<ConnectivityTarget, MessageKey> = {
  github: "settings.proxy.target.github",
  skills_sh: "settings.proxy.target.skills_sh",
};

export function SettingsPage(props: { store: AppStore }) {
  const text = props.store.text;
  const c = createSettingsController(props.store);

  return (
    <Page>
      <Scroll class="flex-1">
        <View class="flex-row justify-center">
          <View class="flex-1 max-w-[720px] gap-4 px-6 pt-5 pb-6">
            <If when={c.saveError()}>
              {(message) => (
                <Banner tone="danger" message={message()} testID="settings-save-error">
                  <IconButton
                    icon={X}
                    label={text("common.close")}
                    onPress={c.dismissSaveError}
                  />
                </Banner>
              )}
            </If>

            <Section icon={Palette} title={text("settings.appearance.title")}>
              <SettingRow label={text("settings.language")}>
                <Segmented
                  options={languages}
                  value={c.language()}
                  label={(option) => text(languageKeys[option])}
                  onChange={(option) => void c.setLanguage(option)}
                  testID="settings-language"
                />
              </SettingRow>
              <SettingRow label={text("settings.theme")}>
                <Segmented
                  options={themes}
                  value={c.theme()}
                  label={(option) => text(themeKeys[option])}
                  onChange={(option) => void c.setTheme(option)}
                  testID="settings-theme"
                />
              </SettingRow>
            </Section>

            <Section icon={Globe} title={text("settings.proxy.title")}>
              <SettingRow label={text("settings.proxy.mode")}>
                <Segmented
                  options={proxyModes}
                  value={c.proxyMode()}
                  label={(option) => text(proxyModeKeys[option])}
                  onChange={c.setProxyMode}
                  testID="settings-proxy"
                />
              </SettingRow>
              <If when={c.proxyMode() === "custom"}>
                {() => (
                  <SettingRow label={text("settings.proxy.url")}>
                    <View class="w-[320px] gap-1">
                      <TextField
                        class="w-full"
                        value={c.customUrl()}
                        placeholder={text("settings.proxy.urlPlaceholder")}
                        onChange={c.editCustomUrl}
                        onBlur={() => void c.saveCustomUrl()}
                        onSubmit={() => void c.saveCustomUrl()}
                        testID="settings-proxy-url"
                      />
                      <Label variant="caption" tone="muted">
                        {text("settings.proxy.urlHint")}
                      </Label>
                    </View>
                  </SettingRow>
                )}
              </If>
              <SettingRow label={text("settings.mirror.title")} hint={text("settings.mirror.hint")}>
                <Switch
                  checked={c.mirrorEnabled()}
                  label={text("settings.mirror.title")}
                  onChange={(checked) => void c.setMirrorEnabled(checked)}
                  testID="settings-github-mirror"
                />
              </SettingRow>
              <If when={c.mirrorEnabled()}>
                {() => (
                  <SettingRow label={text("settings.mirror.url")}>
                    <SelectField
                      class="w-[320px]"
                      options={[{ value: "auto", label: text("settings.mirror.auto") }, ...MIRROR_OPTIONS]}
                      value={c.mirrorUrl()}
                      label={text("settings.mirror.url")}
                      onChange={(value) => void c.setMirrorUrl(value)}
                      testID="settings-github-mirror-url"
                    />
                  </SettingRow>
                )}
              </If>
              <SettingRow
                label={text("settings.proxy.connectivity")}
                end={
                  <View class="max-w-[260px] items-end gap-1">
                    <View class="flex-row gap-2">
                      <If when={!(c.mirrorEnabled() && c.mirrorUrl() === "auto")}>
                        {() => (
                          <Button
                            label={text("settings.proxy.test")}
                            icon={Globe}
                            busy={c.testBusy() && !c.testAll()}
                            disabled={c.testBusy() && c.testAll()}
                            onPress={() => void c.testConnectivity()}
                            testID="settings-test-connectivity"
                          />
                        )}
                      </If>
                      <Button
                        label={text("settings.proxy.testAll")}
                        variant="secondary"
                        busy={c.testBusy() && c.testAll()}
                        disabled={c.testBusy() && !c.testAll()}
                        onPress={() => void c.testConnectivity(true)}
                        testID="settings-test-all-routes"
                      />
                    </View>
                    <If when={c.testError()}>
                      {(error) => (
                        <Label variant="caption" tone="danger" testID="settings-connectivity-error">
                          {props.store.errorText(error())}
                        </Label>
                      )}
                    </If>
                  </View>
                }
              >
                <View class="flex-1 gap-2">
                  <Each of={c.testChecks()} key={(check) => check.mirrorUrl ?? check.target}>
                    {(check) => (
                      <View
                        class="flex-row items-center gap-1"
                        testID={`settings-connectivity-${check().mirrorUrl?.replace(/^https:\/\//, "") ?? check().target}`}
                      >
                        <Icon
                          icon={check().ok ? CircleCheck : CircleAlert}
                          color={check().ok ? "success" : "destructive"}
                        />
                        <Label variant="caption" tone={check().ok ? "default" : "danger"}>
                          {`${check().mirrorUrl?.replace(/^https:\/\//, "") ?? text(targetKeys[check().target])} · ${
                            check().ok
                              ? text("settings.proxy.test.ok", { latency: check().latencyMs })
                              : connectivityFailureText(text, check().error ?? "")
                          }`}
                        </Label>
                      </View>
                    )}
                  </Each>
                </View>
              </SettingRow>
            </Section>

            <Section icon={Database} title={text("settings.data.title")}>
              <SettingRow
                label={text("settings.sync.mode")}
                hint={text("settings.sync.hint")}
              >
                <Segmented
                  options={DEPLOY_MODES}
                  value={c.deployMode()}
                  label={(option) => text(syncModeKeys[option])}
                  onChange={(option) => void c.setDeployMode(option)}
                  testID="settings-deploy-mode"
                />
              </SettingRow>
              <SettingRow label={text("settings.data.directory")} stacked>
                <If when={props.store.dataDirectory()}>
                  {(directory) => (
                    <View class="gap-2">
                      <View class="flex-row items-center gap-3">
                        <Label class="flex-1" selectable testID="settings-data-directory">
                          {directory().current}
                        </Label>
                        <Button
                          label={text("settings.data.change")}
                          variant="secondary"
                          disabled={c.directoryBusy() || directory().relinkPending}
                          onPress={() => void c.chooseDirectory()}
                          testID="settings-change-directory"
                        />
                      </View>
                      <If when={directory().pending}>
                        {(path) => (
                          <Banner tone="info" message={text("settings.data.pending", { path: path() })}>
                            <Button
                              label={text("settings.data.cancel")}
                              variant="ghost"
                              size="sm"
                              disabled={c.directoryBusy()}
                              onPress={() => void c.scheduleDirectory(null)}
                              testID="settings-cancel-move"
                            />
                          </Banner>
                        )}
                      </If>
                      <If when={directory().relinkPending}>
                        {() => <Banner tone="warning" message={text("settings.data.relinkPending")} />}
                      </If>
                    </View>
                  )}
                </If>
              </SettingRow>
              <SettingRow label={text("settings.update.autoCheck")}>
                <Switch
                  checked={c.autoCheckUpdates()}
                  label={text("settings.update.autoCheck")}
                  onChange={(checked) => void c.setAutoCheckUpdates(checked)}
                  testID="settings-auto-check-updates"
                />
              </SettingRow>
              <If when={c.autoCheckUpdates()}>
                {() => (
                  <SettingRow label={text("settings.update.interval")}>
                    <Segmented
                      options={UPDATE_CHECK_INTERVALS}
                      value={c.updateCheckInterval()}
                      label={(option) => {
                        const hours = updateCheckIntervalHours(option);
                        return hours % 24 === 0 && hours > 24
                          ? text("settings.update.intervalDays", { count: hours / 24 })
                          : text("settings.update.intervalHours", { count: hours });
                      }}
                      onChange={(option) => void c.setUpdateCheckInterval(option)}
                      testID="settings-update-check-interval"
                    />
                  </SettingRow>
                )}
              </If>
            </Section>
          </View>
        </View>
      </Scroll>
      <Modal
        open={c.destination() !== null}
        title={text("settings.data.change")}
        closeLabel={text("common.close")}
        onClose={c.closeDirectory}
        footer={
          <View class="flex-row gap-2">
            <Button label={text("common.cancel")} variant="ghost" disabled={c.directoryBusy()} onPress={c.closeDirectory} />
            <Button
              label={text("settings.data.confirm")}
              busy={c.directoryBusy()}
              onPress={() => void c.scheduleDirectory(c.destination())}
              testID="settings-confirm-move"
            />
          </View>
        }
      >
        <Label selectable>{c.destination() ?? ""}</Label>
        <Label tone="muted">{text("settings.data.hint")}</Label>
        <If when={c.directoryError()}>
          {(message) => <Banner tone="danger" message={message()} />}
        </If>
      </Modal>
    </Page>
  );
}
