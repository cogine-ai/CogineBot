import type { AdapterContext, AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { FakeSandboxProvider, ScriptedAgentRuntime } from "@rakazo/adapters";
import { abortableDelay } from "@rakazo/core";
import { t3SessionScript } from "./t3-session-fixture.js";

const fixturePrompt = "Check the run status fixture and save the export.";
const shellCommand = "echo fixture-command-argument";
const fixturePath = "notes/export.py";
const screenshotPath = "screenshots/fixture-screen.png";

export function runStatusFixture() {
  return { runtime: new RunStatusRuntime(), sandbox: new RunStatusSandbox() };
}

class RunStatusRuntime extends ScriptedAgentRuntime {
  override async *run(
    request: AgentRunRequest,
    context?: Partial<AdapterContext>,
  ): AsyncIterable<AgentRuntimeEvent> {
    const sessionScript = t3SessionScript(request);
    if (sessionScript) {
      yield* super.run({ ...request, script: sessionScript }, context);
      return;
    }
    if (!request.prompt.includes(fixturePrompt)) {
      yield* super.run(request, context);
      return;
    }
    yield* super.run(
      {
        ...request,
        script: [
          {
            toolCalls: [
              { name: "shell", args: { command: shellCommand } },
              { name: "write_file", args: { path: fixturePath, content: "print('fixture')\n" } },
              { name: "browser_screenshot", args: { path: screenshotPath, attach: false } },
            ],
          },
          { assistant: "The fixture check passed and export.py was written.", complete: true },
        ],
      },
      context,
    );
  }
}

class RunStatusSandbox extends FakeSandboxProvider {
  override async *execute(
    ...args: Parameters<FakeSandboxProvider["execute"]>
  ): ReturnType<FakeSandboxProvider["execute"]> {
    if (args[1].argv.includes(shellCommand)) await abortableDelay(2_500, args[2].signal);
    yield* super.execute(...args);
  }

  override async writeFile(
    ...args: Parameters<FakeSandboxProvider["writeFile"]>
  ): ReturnType<FakeSandboxProvider["writeFile"]> {
    if (args[1].path.endsWith(fixturePath) || args[1].path.endsWith(screenshotPath))
      await abortableDelay(2_500, args[2].signal);
    await super.writeFile(...args);
  }
}
