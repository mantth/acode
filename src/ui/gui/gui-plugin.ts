import { pickText } from "../../i18n/index.js";
import type { AgentController, AgentPlugin, FrontendAdapter } from "../../plugins/types.js";
import { GuiServer, type GuiServerOptions } from "./server.js";

export interface GuiPluginOptions extends GuiServerOptions {
  /** Print server startup banner to stdout (default: true) */
  logStartup?: boolean;
}

/**
 * Local Web GUI FrontendAdapter (`acode --frontend gui`).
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
      const locale = controller.getLocale();
      const session = controller.getSessionInfo();
      console.log("");
      console.log(
        pickText(
          locale,
          "  acode — A Simple General-Purpose Agent (GUI)",
          "  acode — 轻量通用智能体 (GUI)",
        ),
      );
      console.log(`  ${pickText(locale, "Local URL :", "本地地址 :")} ${info.url}`);
      console.log(
        `  ${pickText(locale, "Workspace :", "工作区   :")} ${controller.getWorkspaceRoot()}`,
      );
      console.log(
        `  ${pickText(locale, "Model     :", "当前模型 :")} ${session.model} (thinking=${controller.getThinkingLevel()}, mode=${controller.getPermissionMode()})`,
      );
      console.log(
        pickText(locale, "  Press Ctrl+C to stop the GUI server.", "  按 Ctrl+C 停止 GUI 服务。"),
      );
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
    name: "acode-gui",
    version: "0.1.0",
    description: "Cross-platform Antigravity-style Web GUI frontend plugin",
    setup(api) {
      api.registerFrontend(new GuiFrontendAdapter(options));
    },
  };
}

export const defaultGuiPlugin: AgentPlugin = createGuiPlugin();
