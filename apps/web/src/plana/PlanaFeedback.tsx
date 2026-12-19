import { useAtomValue } from "@effect/atom-react";
import { useRouterState } from "@tanstack/react-router";
import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  WS_METHODS,
  type EnvironmentId,
  type PlanaFeedbackInput,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon, MessageSquareTextIcon, XIcon } from "lucide-react";
import {
  createContext,
  use,
  useState,
  useRef,
  useImperativeHandle,
  type Ref,
  type ReactNode,
} from "react";

import { randomUUID } from "../lib/utils";
import { APP_VERSION } from "../branding";
import { Button } from "../components/ui/button";
import {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../components/ui/popover";
import { Textarea } from "../components/ui/textarea";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useServerConfigs } from "../state/entities";
import { globalEnvironmentIdAtom } from "../state/server";
import {
  useEnvironmentScope,
  useEnvironmentScopeDenied,
  useEnvironmentSessionId,
} from "../state/session";

const submitFeedback = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-command:plana:submit-feedback",
  tag: WS_METHODS.planaSubmitFeedback,
});

type Answer = { ref: NonNullable<PlanaFeedbackInput["answer"]>; preview: string };
type SelectAnswer = (answer: Answer) => void;
const FeedbackContext = createContext<{
  environmentId: EnvironmentId;
  select: SelectAnswer;
} | null>(null);

export function AnswerFeedback({
  environmentId,
  answer,
  preview,
}: {
  environmentId: EnvironmentId;
  answer: Answer["ref"];
  preview: string;
}) {
  const target = use(FeedbackContext);
  const gt = useGT();
  if (!target || target.environmentId !== environmentId) return null;
  return (
    <Button
      variant="ghost"
      size="icon-sm-pill"
      aria-label={gt`Give feedback`}
      title={gt`Give feedback`}
      onClick={() => target.select({ ref: answer, preview: preview.slice(0, 160) })}
    >
      <MessageSquareTextIcon />
    </Button>
  );
}

export function PlanaFeedback({ children }: { children: ReactNode }) {
  const environmentId = useAtomValue(globalEnvironmentIdAtom);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const sessionId = useEnvironmentSessionId(environmentId);
  const select = useRef<SelectAnswer | null>(null);
  const servers = useServerConfigs();
  const capabilities = environmentId
    ? servers.get(environmentId)?.environment.capabilities
    : undefined;
  const supported = capabilities?.planaFeedbackAnswer;
  const scope = capabilities?.planaFeedbackScope;
  const [draftScope, setDraftScope] = useState(scope);
  // A missing binding hides the form while policy refreshes. Only a known assignment can replace a draft.
  if (capabilities?.planaSubmitFeedback && scope !== draftScope) setDraftScope(scope);
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return (
    <FeedbackContext
      value={
        environmentId && allowed && supported
          ? { environmentId, select: (answer) => select.current?.(answer) }
          : null
      }
    >
      {children}
      {environmentId && !denied ? (
        <FeedbackForm
          ref={select}
          feedbackScope={draftScope}
          key={JSON.stringify([environmentId, sessionId, draftScope])}
          environmentId={environmentId}
        />
      ) : null}
    </FeedbackContext>
  );
}

function FeedbackForm({
  feedbackScope,
  environmentId,
  ref,
}: {
  environmentId: EnvironmentId;
  feedbackScope: string | undefined;
  ref: Ref<SelectAnswer>;
}) {
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const supported =
    useServerConfigs().get(environmentId)?.environment.capabilities.planaSubmitFeedback;
  const gt = useGT();
  const page = useRouterState({
    select: ({ matches }) => {
      const route = matches.at(-1)?.routeId ?? "";
      if (route.includes("/pages/")) return "app" as const;
      if (route.includes("/settings")) return "settings" as const;
      if (route.includes("$threadId") || route.includes("$draftId") || route.endsWith("/new"))
        return "chat" as const;
      return "dashboard" as const;
    },
  });
  const [category, setCategory] = useState<PlanaFeedbackInput["category"]>("other");
  const [message, setMessage] = useState("");
  const [status, setStatus] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const [answer, setAnswer] = useState<Answer>();
  const [open, setOpen] = useState(false);
  useImperativeHandle(
    ref,
    () => (selected) => {
      if (status === "sending") return;
      setStatus("idle");
      setAnswer(selected);
      setOpen(true);
    },
    [status],
  );
  const retry = useRef<{ key: string; id: string } | null>(null);
  // Hide the form during a failed session refresh without discarding the draft.
  if (!allowed || !supported) return null;
  const sending = status === "sending";
  async function send() {
    if (!message.trim() || sending) return;
    setStatus("sending");
    const input = {
      ...(feedbackScope ? { feedbackScope } : {}),
      ...(answer ? { answer: answer.ref } : {}),
      category,
      message: message.trim(),
      page,
      version: APP_VERSION,
    };
    const key = JSON.stringify(input);
    if (retry.current?.key !== key) retry.current = { key, id: randomUUID() };
    const result = await runAtomCommand(
      appAtomRegistry,
      submitFeedback,
      {
        environmentId,
        input: { ...input, submissionId: retry.current.id },
      },
      { reportFailure: false },
    );
    if (result._tag !== "Success" || !result.value) {
      setStatus("failed");
      return;
    }
    setAnswer(undefined);
    retry.current = null;
    setMessage("");
    setCategory("other");
    setStatus("sent");
  }
  return (
    <div className="fixed right-4 bottom-20 z-40 lg:bottom-4">
      <Popover
        open={open}
        onOpenChange={(open) => {
          setOpen(open);
          if (!open && status === "sent") setStatus("idle");
        }}
      >
        <PopoverTrigger
          render={<Button size="sm-pill" variant="outline" aria-label={gt`Give feedback`} />}
        >
          <MessageSquareTextIcon />
          <span className="hidden lg:inline">{gt`Give feedback`}</span>
        </PopoverTrigger>
        <PopoverPopup side="top" align="end" sideOffset={10} width="md">
          <div className="flex items-center justify-between">
            <PopoverTitle>{gt`Give feedback`}</PopoverTitle>
            <PopoverClose
              render={<Button variant="ghost" size="icon-sm-pill" aria-label={gt`Close`} />}
            >
              <XIcon />
            </PopoverClose>
          </div>
          {status === "sent" ? (
            <div className="mt-3 grid gap-3">
              <p role="status" className="flex items-center gap-2 text-sm">
                <CheckIcon className="size-4" />
                {gt`Thanks for your feedback!`}
              </p>
              <Button
                variant="outline"
                onClick={() => setStatus("idle")}
              >{gt`Send more feedback`}</Button>
            </div>
          ) : (
            <form
              className="mt-3 grid gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void send();
              }}
            >
              <div className="flex gap-1.5">
                {(
                  [
                    ["problem", gt`Problem`],
                    ["idea", gt`Suggestion`],
                    ["other", gt`Other`],
                  ] as const
                ).map(([id, label]) => (
                  <Button
                    key={id}
                    type="button"
                    disabled={sending}
                    size="sm-pill"
                    variant={category === id ? "default" : "outline"}
                    aria-pressed={category === id}
                    onClick={() => setCategory(id)}
                  >
                    {label}
                  </Button>
                ))}
              </div>
              {answer && (
                <div className="flex items-center gap-2 rounded-md bg-muted p-2 text-sm">
                  <blockquote className="line-clamp-2 flex-1">{answer.preview}</blockquote>
                  <Button
                    variant="ghost"
                    type="button"
                    size="icon-sm-pill"
                    disabled={sending}
                    aria-label={gt`Remove`}
                    onClick={() => setAnswer(undefined)}
                  >
                    <XIcon />
                  </Button>
                </div>
              )}
              <Textarea
                rows={4}
                maxLength={2000}
                disabled={sending}
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                aria-label={gt`Your feedback`}
                placeholder={gt`What would you like to tell us?`}
              />
              <p className="text-xs text-muted-foreground">{gt`Sent to the Plana team. Leave out sensitive information.`}</p>
              {status === "failed" && (
                <p
                  role="alert"
                  className="text-sm text-destructive"
                >{gt`Could not send your feedback. Please try again.`}</p>
              )}
              <Button type="submit" disabled={!message.trim() || sending}>
                {sending ? gt`Sending…` : gt`Send feedback`}
              </Button>
            </form>
          )}
        </PopoverPopup>
      </Popover>
    </div>
  );
}
