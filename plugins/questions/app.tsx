// Questions plugin frontend: the Questions side panel, a thread header
// control, and the `::questions{round="…"}` message directive.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { DIRECTIVE_NAME } from "./lib/model";
import { QuestionsPanel } from "./components/questions/QuestionsPanel";
import { QuestionsHeaderState, headerAction, QUESTIONS_TAB } from "./components/questions/HeaderControl";
import { QuestionsDirective, QuestionsInteraction } from "./components/questions/InlineRound";

export default definePluginApp((app) => {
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
