import { SettingsManager } from "@earendil-works/pi-coding-agent";

const ORIGINAL = Symbol.for("ypi:original-compaction-settings");

type GetCompactionSettings = SettingsManager["getCompactionSettings"];

interface PatchablePrototype {
  [ORIGINAL]?: GetCompactionSettings;
  getCompactionSettings: GetCompactionSettings;
}

export function leaveThresholdToOptChat(isActive: () => boolean): void {
  const prototype: PatchablePrototype = SettingsManager.prototype;
  const original = prototype[ORIGINAL] ?? prototype.getCompactionSettings;
  prototype[ORIGINAL] = original;
  prototype.getCompactionSettings = function getCompactionSettings(
    this: SettingsManager,
    ...args: Parameters<GetCompactionSettings>
  ) {
    const settings = original.apply(this, args);
    return isActive() ? { ...settings, reserveTokens: 0 } : settings;
  };
}
