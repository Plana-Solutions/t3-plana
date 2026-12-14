import "apps/theme.css";
import "./style.css";
import { RegistryProvider, useAtomSet } from "@effect/atom-react";
import { client } from "apps/page";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Api, type Command, type Status } from "../../api.ts";

const mutation = client(Api).mutation("operations", "command");

function Onboarding() {
  const execute = useAtomSet(mutation, { mode: "promise" });
  const [state, setState] = useState<typeof Status.Type>();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const identity = { name: name.trim(), slug: slug.trim() };
  const id = state?.organizationId;
  const progress = state?.progress;
  const ready = progress?.step === "ready" && !progress.blocked && !!progress.verifiedAt;
  const reset = () => {
    setState(undefined);
    setError("");
    setConfirm(false);
    setEmail("");
  };
  const run = async (payload: Command) => {
    setBusy(true);
    setError("");
    setConfirm(false);
    try {
      const result = await execute({ payload });
      if ("error" in result) {
        setState(undefined);
        setError(result.error);
      } else setState(result);
    } catch {
      setState(undefined);
      setError("Request interrupted. Check status before trying again.");
    } finally {
      setBusy(false);
    }
  };
  const checkpoints = [
    ["Better Auth organization", Boolean(id)],
    ["EU storage and scoped credentials", state?.files],
    ["Executor Next bot and property app", state?.executor],
    ["Access and isolation checks", ready],
  ] as const;
  return (
    <main>
      <header>
        <span>Plana Operations</span>
        <span>{state?.stage ?? "Maintainers"}</span>
      </header>
      <h1>Company onboarding</h1>
      <p>Check a company before starting or resuming setup. Invitations are sent separately.</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void run({ ...identity, action: "status", ...(id ? { organizationId: id } : {}) });
        }}
      >
        <fieldset disabled={busy}>
          <label>
            Company name
            <input
              required
              value={name}
              onChange={(event) => {
                reset();
                setName(event.target.value);
              }}
              placeholder="Example AB"
            />
          </label>
          <label>
            Slug
            <input
              required
              pattern="[a-z0-9\-]+"
              value={slug}
              onChange={(event) => {
                reset();
                setSlug(event.target.value);
              }}
              placeholder="example-ab"
            />
          </label>
          <button className="primary" type="submit">
            {busy ? "Checking…" : "Check status"}
          </button>
        </fieldset>
      </form>
      {error && <p role="alert">{error}</p>}
      <div aria-live="polite">
        {state && (
          <section>
            <header>
              <h2>
                {state.organizationId
                  ? state.owner === "active"
                    ? "Owner active"
                    : ready
                      ? "Verified"
                      : progress?.blocked
                        ? "Setup paused"
                        : "Company setup"
                  : "New company"}
              </h2>
              {progress && (
                <span>
                  Run {progress.generation} · {progress.step}
                </span>
              )}
            </header>
            {id && <code>{id}</code>}
            <ol>
              {checkpoints.map(([label, done]) => (
                <li key={label} data-done={done === true}>
                  <b>{done ? "✓" : "○"}</b>
                  {label}
                </li>
              ))}
            </ol>
            {progress?.blocked && (
              <p role="alert">
                Blocked at {progress.blocked}.{" "}
                {progress.blocked === "consent"
                  ? "Start the interactive runner and authorize the dedicated bot through Executor Next."
                  : "Resolve the issue on the trusted runner before resuming."}
              </p>
            )}
            {progress?.executor && (
              <p>
                Connection <code>{progress.executor.connection}</code>
              </p>
            )}
            {progress?.reportingId && (
              <p>
                Report ID <code>{progress.reportingId}</code> · {progress.outcomeProfile} outcomes
              </p>
            )}
            {!progress && (
              <form
                key={identity.slug}
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  const reportKey = String(data.get("reportKey") ?? "").trim();
                  void run({
                    ...identity,
                    action: "start",
                    ...(id ? { organizationId: id } : {}),
                    ...(reportKey && { reportKey }),
                    outcomeProfile: data.get("outcomes") === "property" ? "property" : "standard",
                  });
                }}
              >
                <p>
                  Leave the report key blank for a new report. These choices are fixed at setup.
                </p>
                <fieldset disabled={busy}>
                  <label>
                    Assessment outcomes
                    <select name="outcomes">
                      <option value="standard">Active time only</option>
                      <option value="property">Property and leasing</option>
                    </select>
                  </label>
                  <label>
                    Reserved report key
                    <input
                      name="reportKey"
                      placeholder="Optional UUID"
                      pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}"
                    />
                  </label>
                  <button className="primary" type="submit">
                    Start setup
                  </button>
                </fieldset>
              </form>
            )}
            {progress && id && (
              <button
                disabled={busy}
                onClick={() =>
                  void run({ ...identity, organizationId: id, action: ready ? "verify" : "resume" })
                }
              >
                {ready ? "Verify again" : "Resume setup"}
              </button>
            )}
            {progress && !ready && !progress.blocked && (
              <p>The trusted runner processes each step. Check status for updates.</p>
            )}
          </section>
        )}
        {state && id && (
          <section>
            <header>
              <h2>Initial owner</h2>
              <span>{state.owner}</span>
            </header>
            {state.invited && <p>Invitation submitted. Check delivery before resending.</p>}
            {state.owner === "active" ? (
              <p>Manage employees in Plana Settings → Organization.</p>
            ) : !ready || !state.email ? (
              <p>
                {!ready
                  ? "Finish verification to enable invitations."
                  : "Email delivery is disabled on this stage."}
              </p>
            ) : (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!confirm) {
                    setConfirm(true);
                    return;
                  }
                  void run({
                    ...identity,
                    organizationId: id,
                    action: state.owner === "pending" ? "resend" : "invite",
                    adminEmail: email,
                    confirmSend: true,
                  });
                }}
              >
                <fieldset disabled={busy}>
                  <label>
                    Owner email
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(event) => {
                        setConfirm(false);
                        setEmail(event.target.value);
                      }}
                    />
                  </label>
                  <button type="submit" className="primary">
                    {confirm
                      ? state.owner === "pending"
                        ? "Resend invitation"
                        : "Send invitation"
                      : "Review invitation"}
                  </button>
                </fieldset>
                {confirm && (
                  <p>
                    Confirm delivery to {email} for {name} on {state.stage}.{" "}
                    <button type="button" onClick={() => setConfirm(false)}>
                      Cancel
                    </button>
                  </p>
                )}
              </form>
            )}
          </section>
        )}
      </div>
    </main>
  );
}
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <RegistryProvider>
      <Onboarding />
    </RegistryProvider>,
  );
