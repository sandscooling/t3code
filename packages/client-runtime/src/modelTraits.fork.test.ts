// Fork-owned tests for modelTraits.ts.
import { describe, expect, it } from "vite-plus/test";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { buildTraitsTriggerDisplay } from "./modelTraits.ts";

function selectDescriptor(
  id: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
  currentValue: string,
): Extract<ProviderOptionDescriptor, { type: "select" }> {
  return { id, label: id, type: "select", options: [...options], currentValue };
}

const EFFORT = selectDescriptor(
  "reasoningEffort",
  [
    { id: "high", label: "High" },
    { id: "max", label: "Max" },
  ],
  "high",
);
const CONTEXT_WINDOW = selectDescriptor(
  "contextWindow",
  [
    { id: "200k", label: "200k" },
    { id: "1m", label: "1M" },
  ],
  "1m",
);

function outputStyleDescriptor(currentValue: string) {
  return selectDescriptor(
    "outputStyle",
    [
      { id: "default", label: "Default", isDefault: true },
      { id: "Explanatory", label: "Explanatory" },
    ],
    currentValue,
  );
}

function display(descriptors: ReadonlyArray<ProviderOptionDescriptor>) {
  return buildTraitsTriggerDisplay({
    descriptors,
    primarySelectDescriptorId: "reasoningEffort",
    ultrathinkPromptControlled: false,
  });
}

describe("buildTraitsTriggerDisplay", () => {
  it("omits the output style from the label while it is the default", () => {
    // The Claude trigger never truncates, so the near-universal default must
    // not spend horizontal space the way a deliberate style does.
    expect(display([EFFORT, CONTEXT_WINDOW, outputStyleDescriptor("default")])).toEqual({
      label: "High · 1M",
      speedIcon: null,
      ultracode: false,
    });
  });

  it("shows the output style once it is set to something deliberate", () => {
    expect(display([EFFORT, CONTEXT_WINDOW, outputStyleDescriptor("Explanatory")])).toEqual({
      label: "High · 1M · Explanatory",
      speedIcon: null,
      ultracode: false,
    });
  });

  it("keeps a deliberate output style separate from fast mode paired with reasoning", () => {
    const fastMode: ProviderOptionDescriptor = {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
      currentValue: true,
    };
    expect(
      display([EFFORT, fastMode, CONTEXT_WINDOW, outputStyleDescriptor("Explanatory")]),
    ).toEqual({
      label: "High Fast · 1M · Explanatory",
      speedIcon: "fast",
      ultracode: false,
    });
  });

  it("omits an output style that resolves to its default without an explicit value", () => {
    // A thread that never touched the trait resolves through isDefault rather
    // than a stored currentValue, and must read the same as an explicit default.
    const unset: Extract<ProviderOptionDescriptor, { type: "select" }> = {
      id: "outputStyle",
      label: "Output Style",
      type: "select",
      options: [
        { id: "default", label: "Default", isDefault: true },
        { id: "Learning", label: "Learning" },
      ],
    };
    expect(display([EFFORT, unset])).toEqual({
      label: "High",
      speedIcon: null,
      ultracode: false,
    });
  });
});
