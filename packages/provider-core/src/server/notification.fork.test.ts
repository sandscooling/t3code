import { assert, describe, it } from "@effect/vitest";

import { backgroundWorkNotification } from "./notification.ts";

describe("backgroundWorkNotification (fork)", () => {
  it("tells same-label reports apart by their task id", () => {
    assert.deepEqual(
      backgroundWorkNotification([
        { kind: "command", label: "sleep 30", outcome: "cancelled", taskId: "bstop1" },
        { kind: "command", label: "sleep 30", outcome: "completed", exitCode: 0, taskId: "bdone2" },
      ]),
      {
        source: { kind: "command", commandCount: 2 },
        outcome: "cancelled",
        summary:
          'Command "sleep 30" (task bstop1) was stopped and command "sleep 30" (task bdone2) finished (exit 0)',
      },
    );
  });
});
