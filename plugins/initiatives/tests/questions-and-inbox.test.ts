import { expect, test } from "vitest";
import { harness } from "./helpers";
test("ask, answer, withdraw and count open questions", async () => {
  const h = harness();
  try {
    const id = await h.create(),
      ask = () =>
        h.life.question(
          id,
          {
            question: "Proceed?",
            context: "Review finished",
            options: [{ label: "Ship", consequences: "Deploy" }],
          },
          "lead",
        );
    const q = ask();
    expect(h.reads.tree().projects[0].needsYou).toBe(1);
    h.life.question(id, { answered: q.ref, text: "Go", choice: "Ship" }, null);
    expect(h.reads.tree().projects[0].needsYou).toBe(0);
    const second = ask();
    h.life.question(id, { withdraw: second.ref, reason: "Obsolete" }, "lead");
    expect(h.reads.overview(id).questions).toHaveLength(0);
    expect(() => h.life.question(id, { answered: second.ref, text: "Go" }, null)).toThrow();
  } finally {
    h.db.close();
  }
});
