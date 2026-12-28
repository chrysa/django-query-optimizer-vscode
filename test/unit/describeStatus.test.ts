import * as assert from "assert";
import { describeStatus, type ReportState } from "../../src/extension";

const loaded = (part: Partial<Extract<ReportState, { kind: "loaded" }>>): ReportState => ({
  kind: "loaded",
  findings: 0,
  reports: 1,
  unreadable: [],
  ...part,
});

suite("describeStatus", () => {
  test("shows the check mark only when reports were read and hold no finding", () => {
    assert.ok(describeStatus(loaded({})).text.includes("$(check)"));
    const others: ReportState[] = [
      { kind: "loading" },
      { kind: "cleared" },
      loaded({ reports: 0 }),
      loaded({ findings: 2 }),
      loaded({ unreadable: ["a.sarif"] }),
    ];
    for (const state of others) {
      assert.ok(!describeStatus(state).text.includes("$(check)"), JSON.stringify(state));
    }
  });

  test("names the unreadable report and keeps the count of the others", () => {
    const view = describeStatus(loaded({ findings: 3, unreadable: ["out/bad.sarif"] }));
    assert.strictEqual(view.error, true);
    assert.ok(view.tooltip.includes("out/bad.sarif"));
    assert.strictEqual(view.label, "Django Query Optimizer, 1 unreadable report, 3 findings in the others");
    const alone = describeStatus(loaded({ reports: 0, unreadable: ["bad.sarif"] }));
    assert.strictEqual(alone.label, "Django Query Optimizer, 1 unreadable report");
  });

  test("gives screen readers the full name and the count, and shows the age of the report", () => {
    const view = describeStatus(loaded({ findings: 1, oldest: "28/12/2026 10:00" }));
    assert.strictEqual(view.label, "Django Query Optimizer, 1 finding");
    assert.ok(view.tooltip.includes("Report from 28/12/2026 10:00"));
  });
});
