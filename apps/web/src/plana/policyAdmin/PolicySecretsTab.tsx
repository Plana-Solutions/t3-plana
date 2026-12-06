import { T, useGT, Var } from "gt-react";
import { KeyRoundIcon, Trash2Icon } from "lucide-react";
import type { ReactNode } from "react";

import { SettingsSection } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import type { PolicyAdminScope, RemoteSecretMeta } from "../planaPolicyAdmin.logic";

export function PolicySecretsTab(props: {
  readonly scope: PolicyAdminScope;
  readonly orgId: string;
  readonly previewUserId: string;
  readonly isRemoteConfigured: boolean;
  readonly isTargetLoaded: boolean;
  readonly busy: boolean;
  readonly secrets: ReadonlyArray<RemoteSecretMeta>;
  readonly secretName: string;
  readonly secretKind: "encrypted" | "reference";
  readonly secretValue: string;
  readonly secretProvider: string;
  readonly secretRef: string;
  readonly onSecretNameChange: (value: string) => void;
  readonly onSecretKindChange: (value: "encrypted" | "reference") => void;
  readonly onSecretValueChange: (value: string) => void;
  readonly onSecretProviderChange: (value: string) => void;
  readonly onSecretRefChange: (value: string) => void;
  readonly onSaveSecret: () => void;
  readonly onDeleteSecret: (name: string) => void;
}): ReactNode {
  const gt = useGT();
  const targetLabel = props.scope === "user" ? props.previewUserId : props.orgId;

  return (
    <SettingsSection
      title={
        props.scope === "user"
          ? gt`User Secrets (${{ userId: props.previewUserId }})`
          : gt`Organization Secrets (${{ orgId: props.orgId }})`
      }
      headerAction={<KeyRoundIcon className="size-4 text-muted-foreground" />}
    >
      <div className="flex flex-col gap-3 p-3 sm:p-4">
        <p className="text-xs text-muted-foreground">
          <T>
            Write-only AES-256-GCM encrypted rows in PlanetScale, or external 1Password
            SecretReferences. Plaintext values are never returned to clients.
          </T>
        </p>

        <div className="grid gap-2 rounded-md border border-border/60 p-3 sm:grid-cols-2">
          <Input
            aria-label={gt`Secret name`}
            onChange={(event) => props.onSecretNameChange(event.target.value)}
            // oxlint-disable-next-line t3code/no-untranslated-copy -- environment variable key placeholder
            placeholder="OPENAI_API_KEY"
            value={props.secretName}
          />
          <Select
            onValueChange={(value) => {
              if (value === "encrypted" || value === "reference") props.onSecretKindChange(value);
            }}
            value={props.secretKind}
          >
            <SelectTrigger aria-label={gt`Secret storage mode`}>
              <SelectValue>
                {props.secretKind === "encrypted"
                  ? gt`Encrypted in PlanetScale (AES-GCM)`
                  : gt`External SecretReference (1Password)`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="encrypted">
                <T>Encrypted in PlanetScale (AES-GCM)</T>
              </SelectItem>
              <SelectItem value="reference">
                <T>External SecretReference (1Password)</T>
              </SelectItem>
            </SelectPopup>
          </Select>
          {props.secretKind === "encrypted" ? (
            <Input
              aria-label={gt`Secret value`}
              onChange={(event) => props.onSecretValueChange(event.target.value)}
              placeholder={gt`Write-only secret value`}
              type="password"
              value={props.secretValue}
            />
          ) : (
            <>
              <Input
                aria-label={gt`Secret provider slug`}
                onChange={(event) => props.onSecretProviderChange(event.target.value)}
                placeholder="1password"
                value={props.secretProvider}
              />
              <Input
                aria-label={gt`Secret reference path`}
                onChange={(event) => props.onSecretRefChange(event.target.value)}
                placeholder="op://Vault/Item/credential"
                value={props.secretRef}
              />
            </>
          )}
          <div className="flex justify-end sm:col-span-2">
            <Button
              disabled={props.busy || !props.secretName.trim()}
              onClick={props.onSaveSecret}
              size="sm"
              type="button"
            >
              <T>Save / Rotate Secret</T>
            </Button>
          </div>
        </div>

        {props.isRemoteConfigured && !props.isTargetLoaded ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Target or scope changed. Click refresh above to load secrets for{" "}
              <Var>{targetLabel}</Var>.
            </T>
          </p>
        ) : props.secrets.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {props.isRemoteConfigured ? (
              <T>No secrets stored in this scope yet.</T>
            ) : (
              <T>Connect the Policy Worker URL above to list and rotate encrypted secrets.</T>
            )}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {props.secrets.map((secret) => (
              <div
                className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2"
                key={secret.id}
              >
                <div className="flex flex-col">
                  <span className="font-mono text-xs font-medium text-foreground">
                    {secret.name}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {secret.kind === "reference" && secret.providerRef ? (
                      `${secret.providerRef.provider}: ${secret.providerRef.reference}`
                    ) : (
                      <T>
                        AES-256-GCM · updated by <Var>{secret.updatedBy}</Var>
                      </T>
                    )}
                  </span>
                </div>
                <Button
                  aria-label={gt`Delete ${{ name: secret.name }}`}
                  disabled={props.busy}
                  onClick={() => props.onDeleteSecret(secret.name)}
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
    </SettingsSection>
  );
}
