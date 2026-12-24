"use client";

import { useCallback, useRef, useState } from "react";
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

/** Show why a request for a run or for a thread's history failed. */
function showError(error: unknown): void {
  const unchecked =
    loginEnabled && (error as { status?: number }).status === 503;
  const reason = error instanceof Error ? error.message : String(error);
  toast.error(
    unchecked
      ? "The server can't check your sign-in right now. Try again in a few minutes."
      : `The request failed: ${reason}`,
    // A failed run can report more than one error.
    { id: "run-error" }
  );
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
  const runStarted = useRef(false);
  const runFailed = useRef(false);
  const runStopped = useRef(false);

  const markRunStarted = () => {
    runStarted.current = true;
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
    onError: (error) => {
      onHistoryRevalidate?.();
      runFailed.current = true;
      // A refused user and a page that is being left show their own screen.
      if (runStopped.current || getRefusal() !== null || isLeavingPage())
        return;
      showError(error);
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

  const submit = useCallback(
    (...parameters: Parameters<typeof stream.submit>) => {
      runStarted.current = false;
      runFailed.current = false;
      runStopped.current = false;
      return stream.submit(...parameters);
    },
    [stream]
  );

  /** Send a question. Resolve to false if the server didn't start a run for it. */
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
      await run;
      if (!runFailed.current || runStarted.current) return true;
      // The stream keeps its optimistic values after an error.
      setUnsentMessageId(newMessage.id);
      return false;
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
    runStopped.current = true;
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
