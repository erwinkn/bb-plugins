// Questions plugin frontend: the Questions side panel, the global cross-thread
// Inbox navigation panel, a thread header control, and the
// `::questions{round="…"}` message directive.
import { useQuery } from "@tanstack/react-query";
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { DIRECTIVE_NAME } from "./lib/model";
import { inboxQuery, questionsQueryClient, useInboxSync, useQuestionsApi, withQueries } from "./lib/queries";
import { QuestionsPanel } from "./components/questions/QuestionsPanel";
import { InboxPanel } from "./components/questions/InboxPanel";
import { QuestionsHeaderState, headerAction, QUESTIONS_TAB } from "./components/questions/HeaderControl";
import { QuestionsDirective, QuestionsInteraction } from "./components/questions/InlineRound";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "inbox",
    path: "inbox",
    title: "Inbox",
    icon: "Inbox",
    component: withQueries(InboxPanel),
    experimental_useBadge: () => {
      const api = useQuestionsApi();
      const inbox = useQuery(inboxQuery(api), questionsQueryClient());
      useInboxSync();
      const count = inbox.data?.totalUnanswered ?? 0;
      return count > 0
        ? {
            count,
            label: `${count} unanswered question${count === 1 ? "" : "s"}`,
            tone: "critical",
          }
        : null;
    },
  });
  app.slots.pendingInteraction({ id: "round", component: QuestionsInteraction });
  app.slots.experimental_tab({
    ...QUESTIONS_TAB,
    title: "Questions",
    icon: "MessageQuestion",
    layout: "flush",
    component: QuestionsPanel,
  });
  app.slots.experimental_threadHeaderRow({ id: "review-state", component: QuestionsHeaderState });
  app.slots.experimental_threadAction(headerAction);
  app.slots.messageDirective({
    id: DIRECTIVE_NAME,
    component: QuestionsDirective,
  });
});
