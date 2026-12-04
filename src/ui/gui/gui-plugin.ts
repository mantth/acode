import type { AgentController, AgentPlugin, FrontendAdapter } from "../../plugins/types.js";
import { GuiServer, type GuiServerOptions } from "./server.js";

export interface GuiPluginOptions extends GuiServerOptions {
  /** Print server startup banner to stdout (default: true) */
  logStartup?: boolean;
}

/**
 * Local Web GUI FrontendAdapter (`ateam --frontend gui`).
 * Serves the cross-platform Antigravity-style React workbench over local HTTP + SSE.
 */
export class GuiFrontendAdapter implements FrontendAdapter {
  readonly name = "gui";
  readonly description = "Cross-platform local Web GUI workbench (HTTP + SSE)";

  private server: GuiServer | null = null;
  private stopResolver: (() => void) | null = null;
  private signalCleanup: (() => void) | null = null;

  constructor(private readonly options: GuiPluginOptions = {}) {}

  get activeServer(): GuiServer | null {
    return this.server;
  }

  async start(controller: AgentController): Promise<void> {
    const server = new GuiServer(controller, this.options);
    this.server = server;
    const info = await server.start();

    if (this.options.logStartup !== false) {
      const session = controller.getSessionInfo();
      console.log("");
      console.log("  ateam — A Simple General-Purpose Agent (GUI)");
      console.log(`  Local URL : ${info.url}`);
      console.log(`  Workspace : ${controller.getWorkspaceRoot()}`);
      console.log(
        `  Model     : ${session.provider}/${session.model} (thinking=${controller.getThinkingLevel()})`,
      );
      console.log("  Press Ctrl+C to stop the GUI server.");
      console.log("");
    }

    await new Promise<void>((resolveStop) => {
      this.stopResolver = resolveStop;

      const onSignal = () => {
        void this.stop();
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      this.signalCleanup = () => {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      };
    });
  }

  async stop(): Promise<void> {
    if (this.signalCleanup) {
      this.signalCleanup();
      this.signalCleanup = null;
    }

    const server = this.server;
    this.server = null;
    if (server) {
      await server.stop();
    }

    if (this.stopResolver) {
      const resolveStop = this.stopResolver;
      this.stopResolver = null;
      resolveStop();
    }
  }
}

export function createGuiPlugin(options?: GuiPluginOptions): AgentPlugin {
  return {
    name: "ateam-gui",
    version: "0.1.0",
    description: "Cross-platform Antigravity-style Web GUI frontend plugin",
    setup(api) {
      api.registerFrontend(new GuiFrontendAdapter(options));
    },
  };
}

export const defaultGuiPlugin: AgentPlugin = createGuiPlugin();
