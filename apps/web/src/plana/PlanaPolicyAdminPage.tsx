import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ClientSettingsPatch } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, ShieldCheckIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useCustomThemes } from "../hooks/useCustomThemes";
import { useAtomCommand } from "../state/use-atom-command";
import { globalManagedPolicyAtom } from "../state/server";
import {
  controlPlaneTargetKey,
  createInitialPolicyDraft,
  draftToPolicyDocument,
  isAllowedControlPlaneApiUrl,
  resolvePreviewRows,
  validatePolicyDraft,
  type PolicyAdminDraft,
  type PolicyAdminScope,
  type PolicyAdminTab,
  type RemoteAuditRow,
  type RemoteSecretMeta,
} from "./planaPolicyAdmin.logic";
import { PolicyAuditTab } from "./policyAdmin/PolicyAuditTab";
import { PolicyConnectionBar } from "./policyAdmin/PolicyConnectionBar";
import { PolicyEffectivePreview } from "./policyAdmin/PolicyEffectivePreview";
import { PolicyLimitsTab } from "./policyAdmin/PolicyLimitsTab";
import { PolicyScopeBar } from "./policyAdmin/PolicyScopeBar";
import { PolicySecretsTab } from "./policyAdmin/PolicySecretsTab";
import { PolicyUiTab } from "./policyAdmin/PolicyUiTab";
import {
  deleteControlPlaneSecretCommand,
  fetchControlPlaneStateCommand,
  publishControlPlaneStateCommand,
  saveControlPlaneSecretCommand,
} from "./policyAdmin/policyAdminCommands";

function failureDetail(cause: { readonly cause: import("effect/Cause").Cause<unknown> }): string {
  const err = squashAtomCommandFailure(cause);
  return err instanceof Error ? err.message : String(err);
}

export function PlanaPolicyAdminPage(): ReactNode {
  const gt = useGT();
  const m = useMessages();
  const activePolicy = useAtomValue(globalManagedPolicyAtom);

  const [scope, setScope] = useState<PolicyAdminScope>("org");
  const [tab, setTab] = useState<PolicyAdminTab>("ui");

  // Optional live connection to `infra/plana/` Cloudflare Worker API.
  const [apiUrl, setApiUrl] = useState("");
  const [orgId, setOrgId] = useState("acme");
  const [adminToken, setAdminToken] = useState("");
  const [previewUserId, setPreviewUserId] = useState("anna@acme.se");

  const [draft, setDraft] = useState<PolicyAdminDraft>(() =>
    createInitialPolicyDraft(activePolicy),
  );
  const customThemes = useCustomThemes();
  const [userOverrides, setUserOverrides] = useState<ClientSettingsPatch>({});
  const [secrets, setSecrets] = useState<ReadonlyArray<RemoteSecretMeta>>([]);
  const [auditEntries, setAuditEntries] = useState<ReadonlyArray<RemoteAuditRow>>([]);

  // Write-only secret form state
  const [newSecretName, setNewSecretName] = useState("");
  const [newSecretKind, setNewSecretKind] = useState<"encrypted" | "reference">("encrypted");
  const [newSecretValue, setNewSecretValue] = useState("");
  const [newSecretProvider, setNewSecretProvider] = useState("1password");
  const [newSecretRef, setNewSecretRef] = useState("");

  const [loadedTargetKey, setLoadedTargetKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadState = useAtomCommand(fetchControlPlaneStateCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const publishState = useAtomCommand(publishControlPlaneStateCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const saveSecretCmd = useAtomCommand(saveControlPlaneSecretCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const deleteSecretCmd = useAtomCommand(deleteControlPlaneSecretCommand, {
    reportFailure: false,
    reportDefect: false,
  });

  const { copyToClipboard, isCopied: copied } = useCopyToClipboard({
    timeout: 1800,
    onError: () => {
      toastManager.add({
        type: "error",
        title: gt`Clipboard write failed`,
        description: gt`Copy the policy after granting clipboard access.`,
      });
    },
  });

  const trimmedApiUrl = apiUrl.trim().replace(/\/+$/, "");
  const isApiUrlValid = trimmedApiUrl.length === 0 || isAllowedControlPlaneApiUrl(trimmedApiUrl);
  const isRemoteConfigured =
    isAllowedControlPlaneApiUrl(trimmedApiUrl) && adminToken.trim().length > 0;
  const validationError = !isApiUrlValid
    ? gt`Policy Worker URL must use https:// before sending tokens or secrets.`
    : validatePolicyDraft(draft, m);
  const previewRows = resolvePreviewRows({ draft, userOverrides });
  const policyDocument = draftToPolicyDocument(draft);

  const conn = {
    apiUrl: trimmedApiUrl,
    orgId,
    adminToken,
    userId: previewUserId,
  };
  const currentTargetKey = controlPlaneTargetKey(conn, scope);
  const isTargetLoaded = loadedTargetKey === currentTargetKey;

  const clearSecretForm = () => {
    setNewSecretName("");
    setNewSecretKind("encrypted");
    setNewSecretValue("");
    setNewSecretProvider("1password");
    setNewSecretRef("");
  };

  const changeScope = (nextScope: PolicyAdminScope) => {
    if (nextScope !== scope) clearSecretForm();
    setScope(nextScope);
  };

  const changeApiUrl = (nextApiUrl: string) => {
    if (nextApiUrl !== apiUrl) clearSecretForm();
    setApiUrl(nextApiUrl);
  };

  const changeOrgId = (nextOrgId: string) => {
    if (nextOrgId !== orgId) clearSecretForm();
    setOrgId(nextOrgId);
  };

  const changePreviewUserId = (nextUserId: string) => {
    if (nextUserId !== previewUserId) clearSecretForm();
    setPreviewUserId(nextUserId);
  };

  const loadFromControlPlane = async (options?: { readonly silent?: boolean }) => {
    if (!isRemoteConfigured) {
      toastManager.add({
        type: "warning",
        title: !isApiUrlValid
          ? gt`Policy Worker URL must use https:// before connecting.`
          : gt`Enter an https:// Policy API URL and Admin Token to connect live.`,
      });
      return;
    }
    setBusy(true);
    const result = await loadState({ ...conn, scope });
    if (isAtomCommandInterrupted(result)) return;
    setBusy(false);
    if (result._tag === "Failure") {
      setLoadedTargetKey(null);
      toastManager.add({
        type: "error",
        title: gt`Could not load control plane state`,
        description: failureDetail(result),
      });
      return;
    }
    setDraft(result.value.draft);
    setUserOverrides(result.value.userOverrides);
    setSecrets(result.value.secrets);
    setAuditEntries(result.value.auditEntries);
    setLoadedTargetKey(result.value.targetKey);
    if (!options?.silent) {
      toastManager.add({
        type: "success",
        title: result.value.policyExists
          ? gt`Loaded live state for org "${{ orgId }}".`
          : gt`No policy exists yet for org "${{ orgId }}". Ready to create one.`,
      });
    }
  };

  const publishToControlPlane = async () => {
    if (scope === "defaults") {
      toastManager.add({
        type: "info",
        title: gt`Plana Defaults is read-only. Switch to Org or User scope to publish.`,
      });
      return;
    }
    if (validationError) {
      toastManager.add({ type: "error", title: validationError });
      return;
    }
    if (!isRemoteConfigured) {
      toastManager.add({
        type: "info",
        title: gt`Offline preview mode: copy policy.json or connect an https:// Policy API URL.`,
      });
      return;
    }
    if (!isTargetLoaded) {
      toastManager.add({
        type: "warning",
        title: gt`Load live state for org "${{ orgId }}" and user "${{ userId: previewUserId }}" before publishing so another target's draft is not overwritten.`,
      });
      return;
    }
    setBusy(true);
    const result = await publishState({
      conn,
      scope,
      policyDocument,
      expectedEtag: draft.baseEtag,
      userOverrides,
    });
    if (result._tag === "Failure") {
      setBusy(false);
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt`Publish failed`,
          description: failureDetail(result),
        });
      }
      return;
    }
    toastManager.add({ type: "success", title: result.value });
    await loadFromControlPlane({ silent: true });
  };

  const saveSecret = async () => {
    const name = newSecretName.trim();
    if (!name) return;
    if (!isRemoteConfigured) {
      toastManager.add({
        type: "warning",
        title: gt`Connect the Policy API URL + Admin Token to store encrypted secrets.`,
      });
      return;
    }
    if (!isTargetLoaded) {
      toastManager.add({
        type: "warning",
        title: gt`Reload live state for org "${{ orgId }}" (${{ scope }}) before modifying secrets.`,
      });
      return;
    }
    setBusy(true);
    const result = await saveSecretCmd({
      conn,
      scope,
      name,
      kind: newSecretKind,
      value: newSecretValue,
      provider: newSecretProvider,
      reference: newSecretRef,
    });
    if (result._tag === "Failure") {
      setBusy(false);
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt`Secret save failed`,
          description: failureDetail(result),
        });
      }
      return;
    }
    clearSecretForm();
    toastManager.add({
      type: "success",
      title:
        newSecretKind === "reference"
          ? gt`Stored reference secret "${{ name }}".`
          : gt`Stored encrypted secret "${{ name }}".`,
    });
    await loadFromControlPlane({ silent: true });
  };

  const deleteSecret = async (name: string) => {
    if (!isRemoteConfigured) return;
    if (!isTargetLoaded) {
      toastManager.add({
        type: "warning",
        title: gt`Reload live state for org "${{ orgId }}" (${{ scope }}) before deleting secrets.`,
      });
      return;
    }
    setBusy(true);
    const result = await deleteSecretCmd({ conn, scope, name });
    if (result._tag === "Failure") {
      setBusy(false);
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt`Could not remove secret`,
          description: failureDetail(result),
        });
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Removed secret "${{ name }}".`,
    });
    await loadFromControlPlane({ silent: true });
  };

  return (
    <SettingsPageContainer>
      <div className="flex flex-col gap-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <ShieldCheckIcon className="size-4 text-muted-foreground" />
              <h1 className="text-lg font-semibold text-foreground">
                <T>Organization Policy &amp; Settings</T>
              </h1>
              <Badge size="sm" variant={isRemoteConfigured ? "info" : "secondary"}>
                {isRemoteConfigured ? <T>Control plane</T> : <T>Local preview</T>}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>
                Manage Plana UI surfaces, client defaults/locks, server limits, and encrypted
                org/user secrets from one schema-validated console.
              </T>
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              onClick={() => copyToClipboard(`${JSON.stringify(policyDocument, null, 2)}\n`)}
              size="sm"
              type="button"
              variant="outline"
            >
              {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              {copied ? <T>Copied policy.json</T> : <T>Copy policy.json</T>}
            </Button>
            <Button
              disabled={busy || validationError !== undefined || scope === "defaults"}
              onClick={() => void publishToControlPlane()}
              size="sm"
              type="button"
            >
              {isRemoteConfigured ? <T>Save &amp; Push Live</T> : <T>Validate Draft</T>}
            </Button>
          </div>
        </header>

        <PolicyConnectionBar
          adminToken={adminToken}
          apiUrl={apiUrl}
          busy={busy}
          onAdminTokenChange={setAdminToken}
          onApiUrlChange={changeApiUrl}
          onLoad={() => void loadFromControlPlane()}
          onOrgIdChange={changeOrgId}
          orgId={orgId}
        />

        <PolicyScopeBar
          onPreviewUserIdChange={changePreviewUserId}
          onScopeChange={changeScope}
          onTabChange={setTab}
          organizationLabel={draft.organization || orgId}
          previewUserId={previewUserId}
          scope={scope}
          tab={tab}
        />

        {validationError ? (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {validationError}
          </p>
        ) : null}

        <div className="grid gap-5 lg:grid-cols-3">
          <div className="flex flex-col gap-6 lg:col-span-2">
            {tab === "ui" ? (
              <PolicyUiTab
                customThemes={customThemes}
                draft={draft}
                onDraftChange={setDraft}
                onUserOverridesChange={setUserOverrides}
                previewUserId={previewUserId}
                scope={scope}
                userOverrides={userOverrides}
              />
            ) : null}

            {tab === "limits" ? (
              <PolicyLimitsTab draft={draft} onDraftChange={setDraft} scope={scope} />
            ) : null}

            {tab === "secrets" ? (
              <PolicySecretsTab
                busy={busy}
                isRemoteConfigured={isRemoteConfigured}
                isTargetLoaded={isTargetLoaded}
                onDeleteSecret={(name) => void deleteSecret(name)}
                onSaveSecret={() => void saveSecret()}
                onSecretKindChange={setNewSecretKind}
                onSecretNameChange={setNewSecretName}
                onSecretProviderChange={setNewSecretProvider}
                onSecretRefChange={setNewSecretRef}
                onSecretValueChange={setNewSecretValue}
                orgId={orgId}
                previewUserId={previewUserId}
                scope={scope}
                secretKind={newSecretKind}
                secretName={newSecretName}
                secretProvider={newSecretProvider}
                secretRef={newSecretRef}
                secretValue={newSecretValue}
                secrets={secrets}
              />
            ) : null}

            {tab === "audit" ? (
              <PolicyAuditTab auditEntries={auditEntries} isRemoteConfigured={isRemoteConfigured} />
            ) : null}
          </div>

          <PolicyEffectivePreview
            draft={draft}
            previewRows={previewRows}
            previewUserId={previewUserId}
          />
        </div>
      </div>
    </SettingsPageContainer>
  );
}
