import { expect, it } from "vitest";
import {
  appCapabilityFullAccess,
  requiresHumanApproval,
} from "../src/index.js";

it("a method asks a person when any capability it requires is human", () => {
  expect(appCapabilityFullAccess["marketplace.purchase"]).toBe("human");
  expect(requiresHumanApproval(["marketplace.purchase"])).toBe(true);
  expect(requiresHumanApproval(["agent.read", "team.shell"])).toBe(true);
  // Everyday work does not ask: generation, Workflow runs and Agent chat.
  for (const capability of [
    "llm.generation",
    "media.generation",
    "workflow.run",
    "agent.send",
    "git.repository",
  ] as const)
    expect(requiresHumanApproval([capability])).toBe(false);
  // Publishing, authority and money always do.
  for (const capability of [
    "workflow.publish",
    "workflow.arm",
    "approvals",
    "agent.manage",
    "computer.create",
    "computer.manage",
  ] as const)
    expect(requiresHumanApproval([capability])).toBe(true);
  expect(requiresHumanApproval(["agent.read", "app.storage"])).toBe(false);
  expect(requiresHumanApproval([])).toBe(false);
});
