import type { ManagedPolicyDocument, UnifiedSettings } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { EyeOffIcon } from "lucide-react";
import { createContext, useContext } from "react";

import { Toggle } from "../ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  policyEntry,
  policyField,
  withPolicyEntry,
  type ManagedSettingRef,
} from "../../plana/companyPolicy.logic";
import {
  policyRule,
  withHiddenSetting,
  withPolicyValues,
  type PolicyRule,
} from "./managedPolicyEdit.logic";

export interface ManagedPolicyEditor {
  readonly document: ManagedPolicyDocument;
  readonly settings: UnifiedSettings;
  readonly update: (change: (document: ManagedPolicyDocument) => ManagedPolicyDocument) => void;
  readonly settingForRow: (rowId: string | undefined) => ManagedSettingRef | null;
  readonly settingForKey: (key: string) => ManagedSettingRef | null;
}

const ManagedPolicyEditorContext = createContext<ManagedPolicyEditor | null>(null);
export const ManagedPolicyEditorProvider = ManagedPolicyEditorContext.Provider;
export const useManagedPolicyEditor = () => useContext(ManagedPolicyEditorContext);

export function useManagedPolicyWrite():
  | ((patch: Readonly<Record<string, unknown>>) => void)
  | null {
  const editor = useManagedPolicyEditor();
  return (
    editor &&
    ((patch) => editor.update((doc) => withPolicyValues(doc, patch, editor.settingForKey)))
  );
}

export function ManagedPolicyRowControls({
  editor,
  setting,
}: {
  readonly editor: ManagedPolicyEditor;
  readonly setting: ManagedSettingRef;
}) {
  const gt = useGT();
  const choice = policyRule(editor.document, setting);
  const hidden = editor.document.ui?.hiddenSettings?.includes(setting.key) === true;
  const choose = (picked: PolicyRule) =>
    editor.update((doc) => {
      if (picked === "user") return withPolicyEntry(doc, setting, undefined);
      const hasNested = Object.keys(doc[policyField(setting.scope)] ?? {}).some((key) =>
        key.startsWith(`${setting.key}.`),
      );
      const seeded =
        policyEntry(doc, setting) === undefined || hasNested
          ? withPolicyValues(
              doc,
              {
                [setting.key]: (editor.settings as Readonly<Record<string, unknown>>)[setting.key],
              },
              () => setting,
            )
          : doc;
      const value = policyEntry(seeded, setting)?.value;
      return value === undefined
        ? doc
        : withPolicyEntry(seeded, setting, { value, locked: picked === "locked" });
    });

  return (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      <ToggleGroup
        aria-label={gt`Policy rule`}
        value={[choice]}
        onValueChange={([picked]) => {
          if (picked === "user" || picked === "default" || picked === "locked") choose(picked);
        }}
      >
        <ToggleGroupItem value="user">{gt`Users choose`}</ToggleGroupItem>
        <ToggleGroupItem value="default">{gt({ context: "policy rule" })`Default`}</ToggleGroupItem>
        <ToggleGroupItem value="locked">{gt({ context: "policy rule" })`Locked`}</ToggleGroupItem>
      </ToggleGroup>
      <Toggle
        size="compact"
        variant="outline"
        aria-label={gt`Hide from users`}
        pressed={hidden}
        onPressedChange={(pressed) =>
          editor.update((doc) => withHiddenSetting(doc, setting.key, pressed))
        }
      >
        <EyeOffIcon className="size-3" />
        {gt`Hide from users`}
      </Toggle>
    </div>
  );
}
