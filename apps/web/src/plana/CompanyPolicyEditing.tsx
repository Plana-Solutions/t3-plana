import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ManagedPolicyDocument } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { createContext, useContext, useRef, useState, type ReactNode } from "react";

import { authClient, getPlanaToken } from "../auth/planaAuthClient";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import {
  ManagedPolicyEditorProvider,
  type ManagedPolicyEditor,
} from "../components/settings/managedPolicyEdit";
import {
  policyDraftSettings,
  settingForKey,
  settingForRow,
} from "../components/settings/managedPolicyEdit.logic";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { useAtomCommand } from "../state/use-atom-command";
import {
  policyDocumentProblem,
  type CompanyPolicyState,
  type ControlPlaneConnection,
} from "./companyPolicy.logic";
import { companyPolicyCommands, PolicyControlPlaneError } from "./companyPolicyState";
import { resolvePolicyApiUrl } from "./policyApiUrl";

interface AdminOrganization {
  readonly id: string;
  readonly name: string;
}

interface CompanyPolicySession {
  readonly organization: AdminOrganization;
  readonly conn: ControlPlaneConnection;
  readonly saved: CompanyPolicyState;
  readonly document: ManagedPolicyDocument;
}

interface CompanyPolicyController {
  readonly session: CompanyPolicySession | null;
  readonly problem: string | undefined;
  readonly busy: boolean;
  readonly open: (organization: AdminOrganization, conn: ControlPlaneConnection) => Promise<void>;
  readonly close: () => void;
  readonly update: (change: (document: ManagedPolicyDocument) => ManagedPolicyDocument) => void;
  readonly save: () => Promise<void>;
}

const CompanyPolicyContext = createContext<CompanyPolicyController | null>(null);
const isPolicyControlPlaneError = Schema.is(PolicyControlPlaneError);
const COMMAND_OPTS = { reportFailure: false, reportDefect: false } as const;

export function useCompanyPolicy(): CompanyPolicyController {
  const controller = useContext(CompanyPolicyContext);
  if (controller === null) throw new Error("useCompanyPolicy needs CompanyPolicyEditingProvider");
  return controller;
}

const reportError = (
  title: string,
  error: unknown,
  action?: { readonly label: string; readonly onClick: () => void },
) =>
  toastManager.add({
    type: "error",
    title,
    description: error instanceof Error ? error.message : String(error),
    data: { fullDescription: true },
    ...(action ? { actionProps: { children: action.label, onClick: action.onClick } } : {}),
  });

/** Lets an organization admin edit the organization's policy directly inside Settings. */
export function CompanyPolicyEditingProvider(props: { readonly children: ReactNode }) {
  const gt = useGT();
  const [session, setSession] = useState<CompanyPolicySession | null>(null);
  const [busy, setBusy] = useState(false);
  const requestGeneration = useRef(0);
  const fetchPolicy = useAtomCommand(companyPolicyCommands.fetchCompanyPolicy, COMMAND_OPTS);
  const savePolicy = useAtomCommand(companyPolicyCommands.saveCompanyPolicy, COMMAND_OPTS);

  const runSessionRequest = async (
    organization: AdminOrganization,
    conn: ControlPlaneConnection,
    run: () => ReturnType<typeof fetchPolicy>,
    onFailure: (error: unknown) => void,
    onSuccess?: () => void,
  ) => {
    const generation = ++requestGeneration.current;
    setBusy(true);
    const result = await run();
    if (requestGeneration.current !== generation) return;
    setBusy(false);
    if (result._tag !== "Success") {
      onFailure(squashAtomCommandFailure(result));
      return;
    }
    setSession({ organization, conn, saved: result.value, document: result.value.document });
    onSuccess?.();
  };

  const load = (organization: AdminOrganization, conn: ControlPlaneConnection) =>
    runSessionRequest(
      organization,
      conn,
      () => fetchPolicy(conn),
      (error) => reportError(gt`Could not load the company policy`, error),
    );

  // A save reloads the draft when it ends, so edits made meanwhile would be lost.
  const update: CompanyPolicyController["update"] = (change) => {
    if (busy) return;
    setSession((current) =>
      current === null ? null : { ...current, document: change(current.document) },
    );
  };

  const problem = session === null ? undefined : policyDocumentProblem(session.document);
  const controller: CompanyPolicyController = {
    session,
    problem,
    busy,
    open: load,
    close: () => {
      requestGeneration.current += 1;
      setBusy(false);
      setSession(null);
    },
    update,
    save: async () => {
      if (session === null) return;
      const { organization, conn, saved, document } = session;
      await runSessionRequest(
        organization,
        conn,
        () =>
          savePolicy({
            conn,
            document,
            etag: saved.etag,
            previousAuditEntries: saved.auditEntries,
          }),
        (error) =>
          reportError(
            gt`Policy not saved`,
            error,
            isPolicyControlPlaneError(error) && error.conflict === true
              ? { label: gt`Reload`, onClick: () => void load(organization, conn) }
              : undefined,
          ),
        () =>
          toastManager.add({
            type: "success",
            title: gt`Saved the policy for ${{ organization: organization.name }}`,
          }),
      );
    },
  };

  const editor: ManagedPolicyEditor | null = session && {
    document: session.document,
    settings: policyDraftSettings(session.document),
    update,
    settingForRow,
    settingForKey,
  };

  return (
    <CompanyPolicyContext value={controller}>
      <ManagedPolicyEditorProvider value={editor}>{props.children}</ManagedPolicyEditorProvider>
    </CompanyPolicyContext>
  );
}

/** The Settings header's way in and out of editing the company policy; only admins see it. */
export function CompanyPolicyEditButton(): ReactNode {
  const apiUrl = resolvePolicyApiUrl();
  return apiUrl === null || !hasCloudPublicConfig() ? null : (
    <PlanaCompanyPolicyEditButton apiUrl={apiUrl} />
  );
}

const isAdminRole = (role: string | undefined) =>
  role?.split(",").some((part) => part.trim() === "owner" || part.trim() === "admin") === true;

export function useAdminOrganization(apiUrl: string) {
  const activeOrganization = authClient.useActiveOrganization();
  const activeMember = authClient.useActiveMember();
  const organization: AdminOrganization | null =
    activeOrganization.data && isAdminRole(activeMember.data?.role)
      ? { id: activeOrganization.data.id, name: activeOrganization.data.name }
      : null;

  // The token carries the session's organization, the one the policy service checks.
  const connect = (target: AdminOrganization): ControlPlaneConnection => ({
    apiUrl,
    orgId: target.id,
    getBearerToken: getPlanaToken,
  });

  return { organization, connect };
}

function PlanaCompanyPolicyEditButton(props: { readonly apiUrl: string }): ReactNode {
  const gt = useGT();
  const controller = useCompanyPolicy();
  const { organization, connect } = useAdminOrganization(props.apiUrl);
  if (organization === null) return null;

  const { session, problem, busy } = controller;
  if (session === null) {
    return (
      <Button
        size="xs"
        variant="outline"
        disabled={busy}
        onClick={() => void controller.open(organization, connect(organization))}
      >
        <ShieldCheckIcon className="size-3.5" />
        <span className="max-sm:sr-only">
          <T>Edit company policy</T>
        </span>
      </Button>
    );
  }

  const dirty = JSON.stringify(session.document) !== JSON.stringify(session.saved.document);
  return (
    <div className="flex items-center gap-1.5">
      <Button size="xs" variant="ghost" disabled={busy} onClick={controller.close}>
        {dirty ? gt`Discard changes` : gt`Done`}
      </Button>
      <Button
        size="xs"
        disabled={busy || !dirty || problem !== undefined}
        onClick={() => void controller.save()}
      >
        <T>Save policy</T>
      </Button>
    </div>
  );
}

/** Says what the page is doing while the company policy is being edited. */
export function CompanyPolicyBanner(): ReactNode {
  const controller = useContext(CompanyPolicyContext);
  const session = controller?.session ?? null;
  if (session === null) return null;
  return (
    <div className="shrink-0 border-b border-info/24 bg-info/8 px-5 py-2 text-xs text-foreground">
      <T>
        Editing the policy for <Var>{session.organization.name}</Var> (version{" "}
        <Var>{session.saved.version}</Var>). Saved changes reach everyone in the organization. Rows
        the policy can't set are dimmed.
      </T>
      {controller?.problem ? (
        <p className="pt-1 text-destructive-foreground">{controller.problem}</p>
      ) : null}
    </div>
  );
}
