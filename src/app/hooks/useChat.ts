"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { useStream } from "@langchain/langgraph-sdk/react";
import {
  type Message,
  type Assistant,
  type Checkpoint,
} from "@langchain/langgraph-sdk";
import { v4 as uuidv4 } from "uuid";
import { toast } from "sonner";
import type { UseStreamThread } from "@langchain/langgraph-sdk/react";
import type { TodoItem } from "@/app/types/types";
import { useClient } from "@/providers/ClientProvider";
import { getRefusal, isLeavingPage, loginEnabled } from "@/lib/login";
import { useQueryState } from "nuqs";

export type StateType = {
  messages: Message[];
  todos: TodoItem[];
  files: Record<string, string>;
  email?: {
    id?: string;
    subject?: string;
    page_content?: string;
  };
  ui?: any;
};

const MAXIMUM_REASON_LENGTH = 200;

/**
 * Show why a request for a run or for a thread's history failed. Show nothing
 * for a refused user or on a page that is being left, which have their own
 * screen.
 */
function showError(error: unknown): void {
  if (getRefusal() !== null || isLeavingPage()) return;
  const unchecked =
    loginEnabled && (error as { status?: number }).status === 503;
  let reason = error instanceof Error ? error.message : String(error);
  if (reason.length > MAXIMUM_REASON_LENGTH) {
    reason = `${reason.slice(0, MAXIMUM_REASON_LENGTH)}...`;
  }
  toast.error(
    unchecked
      ? "The server can't check your sign-in right now. Try again in a few minutes."
      : `The request failed: ${reason}`,
    // A failed run can report more than one error.
    { id: "run-error" }
  );
}

/**
 * Tell the server's error event apart from an HTTP error and from a lost
 * connection. The SDK doesn't export the event's error class.
 */
function isErrorEvent(error: unknown): boolean {
  return !(error instanceof TypeError) && !("status" in (error as object));
}

export function useChat({
  activeAssistant,
  onHistoryRevalidate,
  thread,
}: {
  activeAssistant: Assistant | null;
  onHistoryRevalidate?: () => void;
  thread?: UseStreamThread<StateType>;
}) {
  const [threadId, setThreadId] = useQueryState("threadId");
  const client = useClient();
  const [unsentMessageId, setUnsentMessageId] = useState<string>();
  // One object for each visit to a chat, which tells two new chats apart.
  const chat = useMemo(() => ({ threadId }), [threadId]);
  const chatOnScreen = useRef(chat);
  chatOnScreen.current = chat;
  const latestSend = useRef({ started: false, stopped: false });
  const latestError = useRef<{ error: unknown; started: boolean }>(undefined);

  // An aborted stream doesn't report a run, so this is the latest send, or a run
  // that the SDK rejoins.
  const markRunStarted = () => {
    latestSend.current.started = true;
  };

  const stream = useStream<StateType>({
    assistantId: activeAssistant?.assistant_id || "",
    client: client ?? undefined,
    reconnectOnMount: true,
    threadId: threadId ?? null,
    onThreadId: setThreadId,
    defaultHeaders: loginEnabled ? undefined : { "x-auth-scheme": "langsmith" },
    // Enable fetching state history when switching to existing threads
    fetchStateHistory: true,
    // Revalidate thread list when stream finishes, errors, or creates new thread
    onFinish: onHistoryRevalidate,
    onError: (error, run) => {
      onHistoryRevalidate?.();
      // The SDK would rejoin the failed run, and report its error again.
      if (run && isErrorEvent(error)) {
        window.sessionStorage.removeItem(`lg:stream:${run.thread_id}`);
      }
      const report = { error, started: run !== undefined };
      latestError.current = report;
      // A submit takes its own error before this timeout. The other errors come
      // from loading a thread's history or from rejoining a run.
      setTimeout(() => {
        if (latestError.current !== report) return;
        latestError.current = undefined;
        showError(error);
      });
    },
    onCreated: () => {
      markRunStarted();
      onHistoryRevalidate?.();
    },
    // The server's first event, for when the browser can't read the header that
    // onCreated depends on.
    onMetadataEvent: markRunStarted,
    experimental_thread: thread,
  });

  /**
   * Submit to the stream, and show a failure only if the chat that it came from
   * is still on screen. Resolve to false if it is, and the server started no run.
   */
  const submit = useCallback(
    async (...[values, options]: Parameters<typeof stream.submit>) => {
      const origin = chatOnScreen.current;
      const send = { started: false, stopped: false };
      latestSend.current = send;
      // Choosing a new thread's id here ties this send to it.
      const newThreadId = origin.threadId ? undefined : uuidv4();
      await stream.submit(values, { ...options, threadId: newThreadId });
      // The SDK reports a submit's error just before the submit resolves, with
      // no event in between.
      const report = latestError.current;
      latestError.current = undefined;

      const current = chatOnScreen.current;
      const onScreen =
        current === origin ||
        current.threadId === (origin.threadId ?? newThreadId);
      if (!onScreen) return true;
      if (report && !send.stopped) showError(report.error);
      // A submit that is aborted, by a stop or a change of chat, can resolve
      // without an error.
      return send.started || report?.started === true;
    },
    [stream]
  );

  /** Send a question. Resolve as `submit` does. */
  const sendMessage = useCallback(
    async (content: string) => {
      const newMessage: Message = { id: uuidv4(), type: "human", content };
      const run = submit(
        { messages: [newMessage] },
        {
          optimisticValues: (prev) => ({
            messages: [...(prev.messages ?? []), newMessage],
          }),
          config: { ...(activeAssistant?.config ?? {}), recursion_limit: 100 },
        }
      );
      // Update thread list immediately when sending a message
      onHistoryRevalidate?.();
      const sent = await run;
      // The stream keeps its optimistic values after an error or a stop.
      if (!sent) setUnsentMessageId(newMessage.id);
      return sent;
    },
    [submit, activeAssistant?.config, onHistoryRevalidate]
  );

  const runSingleStep = useCallback(
    (
      messages: Message[],
      checkpoint?: Checkpoint,
      isRerunningSubagent?: boolean,
      optimisticMessages?: Message[]
    ) => {
      if (checkpoint) {
        submit(undefined, {
          ...(optimisticMessages
            ? { optimisticValues: { messages: optimisticMessages } }
            : {}),
          config: activeAssistant?.config,
          checkpoint: checkpoint,
          ...(isRerunningSubagent
            ? { interruptAfter: ["tools"] }
            : { interruptBefore: ["tools"] }),
        });
      } else {
        submit(
          { messages },
          { config: activeAssistant?.config, interruptBefore: ["tools"] }
        );
      }
    },
    [submit, activeAssistant?.config]
  );

  const setFiles = useCallback(
    async (files: Record<string, string>) => {
      if (!threadId) return;
      // TODO: missing a way how to revalidate the internal state
      // I think we do want to have the ability to externally manage the state
      await client.threads.updateState(threadId, { values: { files } });
    },
    [client, threadId]
  );

  const continueStream = useCallback(
    (hasTaskToolCall?: boolean) => {
      submit(undefined, {
        config: {
          ...(activeAssistant?.config || {}),
          recursion_limit: 100,
        },
        ...(hasTaskToolCall
          ? { interruptAfter: ["tools"] }
          : { interruptBefore: ["tools"] }),
      });
      // Update thread list when continuing stream
      onHistoryRevalidate?.();
    },
    [submit, activeAssistant?.config, onHistoryRevalidate]
  );

  const markCurrentThreadAsResolved = useCallback(() => {
    submit(null, { command: { goto: "__end__", update: null } });
    // Update thread list when marking thread as resolved
    onHistoryRevalidate?.();
  }, [submit, onHistoryRevalidate]);

  const resumeInterrupt = useCallback(
    (value: any) => {
      submit(null, { command: { resume: value } });
      // Update thread list when resuming from interrupt
      onHistoryRevalidate?.();
    },
    [submit, onHistoryRevalidate]
  );

  const stopStream = useCallback(() => {
    latestSend.current.stopped = true;
    stream.stop();
  }, [stream]);

  return {
    stream,
    todos: stream.values.todos ?? [],
    files: stream.values.files ?? {},
    email: stream.values.email,
    ui: stream.values.ui,
    setFiles,
    messages: unsentMessageId
      ? stream.messages.filter((message) => message.id !== unsentMessageId)
      : stream.messages,
    isLoading: stream.isLoading,
    isThreadLoading: stream.isThreadLoading,
    interrupt: stream.interrupt,
    getMessagesMetadata: stream.getMessagesMetadata,
    sendMessage,
    runSingleStep,
    continueStream,
    stopStream,
    markCurrentThreadAsResolved,
    resumeInterrupt,
  };
}
