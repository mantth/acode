import { useCallback, useEffect, useMemo, useRef } from "react";
import { guiApi } from "../api/client";
import type { GuiMessages } from "../i18n";
import type { Locale, PluginAction, PluginPanel } from "../types";
import { Markdown } from "./Markdown";

interface PluginPanelViewProps {
  panel: PluginPanel;
  locale: Locale;
  messages: GuiMessages;
  isRunning: boolean;
  hideHeader?: boolean;
  onAction: (action: PluginAction) => void;
  onSendText: (text: string) => void;
  onStateRefresh?: () => void;
}

function readThemeSnapshot(): { theme: "light" | "dark"; themeCss: string } {
  const styles = getComputedStyle(document.documentElement);
  const vars = [
    "--bg-canvas",
    "--bg-surface",
    "--bg-sidebar",
    "--bg-subtle",
    "--bg-hover",
    "--text-primary",
    "--text-secondary",
    "--text-muted",
    "--border-hairline",
    "--border-subtle",
    "--border-strong",
    "--accent",
    "--accent-ink",
    "--accent-soft",
    "--success",
    "--success-soft",
    "--warning",
    "--warning-soft",
    "--danger",
    "--danger-soft",
    "--shadow-sm",
    "--font-sans",
    "--font-mono",
  ];
  const entries = vars
    .map((name) => {
      const val = styles.getPropertyValue(name).trim();
      return val ? `${name}: ${val};` : "";
    })
    .filter(Boolean);
  const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  return {
    theme,
    themeCss: `:root { color-scheme: ${theme}; ${entries.join(" ")} }`,
  };
}

function buildSandboxedSrcDoc(
  panelId: string,
  bodyHtml: string,
  theme: "light" | "dark",
  themeCss: string,
): string {
  const safePanelId = JSON.stringify(panelId);
  const bridgeScript = `
<script>
(function () {
  var panelId = ${safePanelId};
  var pending = Object.create(null);
  var seq = 0;
  var hasData = false;
  var latestData = undefined;
  var dataListeners = [];
  window.addEventListener("message", function (ev) {
    var d = ev && ev.data;
    if (!d || typeof d !== "object") return;
    if (d.type === "acode:panel-theme" && typeof d.themeCss === "string") {
      var styleEl = document.getElementById("acode-theme-vars");
      if (styleEl) styleEl.textContent = d.themeCss;
      if (d.theme === "dark" || d.theme === "light") {
        document.documentElement.dataset.theme = d.theme;
      }
      return;
    }
    if (d.type === "acode:panel-data" && d.panelId === panelId) {
      hasData = true;
      latestData = d.data;
      for (var i = 0; i < dataListeners.length; i++) {
        try { dataListeners[i](latestData); } catch (_) {}
      }
      return;
    }
    if (d.type !== "acode:panel-action-result" || !d.requestId) return;
    var entry = pending[d.requestId];
    if (!entry) return;
    delete pending[d.requestId];
    if (d.ok) entry.resolve(d.data);
    else entry.reject(new Error(d.error || "Panel action failed"));
  });
  window.acodePanel = {
    sendPrompt: function (text) {
      window.parent.postMessage({ type: "acode:panel-prompt", panelId: panelId, text: String(text || "") }, "*");
    },
    runCommand: function (command) {
      window.parent.postMessage({ type: "acode:panel-command", panelId: panelId, command: String(command || "") }, "*");
    },
    onData: function (listener) {
      if (typeof listener !== "function") return function () {};
      dataListeners.push(listener);
      if (hasData) {
        try { listener(latestData); } catch (_) {}
      }
      return function () {
        var idx = dataListeners.indexOf(listener);
        if (idx >= 0) dataListeners.splice(idx, 1);
      };
    },
    getData: function () {
      return latestData;
    },
    invoke: function (action, payload) {
      var requestId = "req_" + (++seq) + "_" + Date.now();
      return new Promise(function (resolve, reject) {
        pending[requestId] = { resolve: resolve, reject: reject };
        window.parent.postMessage({
          type: "acode:panel-action",
          panelId: panelId,
          requestId: requestId,
          action: String(action || ""),
          payload: payload && typeof payload === "object" ? payload : undefined
        }, "*");
      });
    }
  };
})();
</script>`;

  const themeStyle = `<style id="acode-theme-vars">${themeCss}</style>`;
  const baseStyle = `
<style>
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg-sidebar, var(--bg-canvas));
  color: var(--text-primary);
  font-family: var(--font-sans, "Segoe UI Variable Text", "Segoe UI", "Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", sans-serif);
  font-size: 13px;
  line-height: 1.5;
}
</style>`;

  if (/<html[\s>]/i.test(bodyHtml)) {
    if (/<head[\s>]/i.test(bodyHtml)) {
      return bodyHtml.replace(/<head([^>]*)>/i, `<head$1>${themeStyle}${baseStyle}${bridgeScript}`);
    }
    return `${themeStyle}${baseStyle}${bridgeScript}${bodyHtml}`;
  }

  return `<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8" />${themeStyle}${baseStyle}${bridgeScript}</head><body>${bodyHtml}</body></html>`;
}

export function PluginPanelView({
  panel,
  locale,
  messages,
  isRunning,
  hideHeader = false,
  onAction,
  onSendText,
  onStateRefresh,
}: PluginPanelViewProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const title = panel.titleI18n?.[locale] ?? panel.title;

  const srcDoc = useMemo(() => {
    if (!panel.html) return "";
    const { theme, themeCss } = readThemeSnapshot();
    return buildSandboxedSrcDoc(panel.id, panel.html, theme, themeCss);
  }, [panel.id, panel.html]);

  const syncThemeToIframe = useCallback(() => {
    const iframeWin = iframeRef.current?.contentWindow;
    if (!iframeWin) return;
    const { theme, themeCss } = readThemeSnapshot();
    iframeWin.postMessage({ type: "acode:panel-theme", theme, themeCss }, "*");
  }, []);

  const syncDataToIframe = useCallback(() => {
    if (panel.data === undefined) return;
    const iframeWin = iframeRef.current?.contentWindow;
    if (!iframeWin) return;
    iframeWin.postMessage({ type: "acode:panel-data", panelId: panel.id, data: panel.data }, "*");
  }, [panel.id, panel.data]);

  // Hot-push structured panel data whenever it changes without reloading iframe.srcDoc
  useEffect(() => {
    if (!panel.html) return;
    syncDataToIframe();
  }, [panel.html, syncDataToIframe]);

  // Keep sandboxed iframe theme CSS variables in sync whenever light/dark/system theme changes
  useEffect(() => {
    if (!panel.html) return;
    const observer = new MutationObserver(() => {
      syncThemeToIframe();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    syncThemeToIframe();
    return () => observer.disconnect();
  }, [panel.html, syncThemeToIframe]);

  useEffect(() => {
    if (!panel.html) return;
    const handleMessage = (ev: MessageEvent) => {
      const iframeWin = iframeRef.current?.contentWindow;
      if (!iframeWin || ev.source !== iframeWin) return;
      const data = ev.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || data.panelId !== panel.id) return;

      if (data.type === "acode:panel-prompt" && typeof data.text === "string") {
        const text = data.text.trim();
        if (text && !isRunning) {
          onSendText(text);
        }
        return;
      }

      if (data.type === "acode:panel-command" && typeof data.command === "string") {
        const cmd = data.command.trim();
        if (cmd.startsWith("/")) {
          onSendText(cmd);
        }
        return;
      }

      if (
        data.type === "acode:panel-action" &&
        typeof data.action === "string" &&
        typeof data.requestId === "string"
      ) {
        const requestId = data.requestId;
        const payload =
          data.payload && typeof data.payload === "object" && !Array.isArray(data.payload)
            ? (data.payload as Record<string, unknown>)
            : undefined;
        void guiApi
          .invokePluginPanelAction(panel.id, data.action, payload)
          .then((res) => {
            iframeWin.postMessage(
              { type: "acode:panel-action-result", requestId, ok: true, data: res.data },
              "*",
            );
            onStateRefresh?.();
          })
          .catch((err) => {
            iframeWin.postMessage(
              {
                type: "acode:panel-action-result",
                requestId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              },
              "*",
            );
          });
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [panel.id, panel.html, isRunning, onSendText, onStateRefresh]);

  return (
    <div className="plugin-panel-view">
      {(!hideHeader || (panel.actions && panel.actions.length > 0)) && (
        <div className={`plugin-panel-header${hideHeader ? " compact" : ""}`}>
          {!hideHeader && (
            <div className="plugin-panel-title-wrap">
              <span className="plugin-panel-title">{title}</span>
              {panel.badge && <span className="pill accent">{panel.badge}</span>}
            </div>
          )}
          {panel.actions && panel.actions.length > 0 && (
            <div className="plugin-panel-actions">
              {panel.actions.map((act) => {
                const label = act.labelI18n?.[locale] ?? act.label;
                const variantClass =
                  act.variant === "primary"
                    ? "btn-primary"
                    : act.variant === "danger"
                      ? "btn-danger"
                      : "";
                return (
                  <button
                    key={act.id}
                    type="button"
                    className={`btn ${variantClass} plugin-toast-btn`}
                    disabled={act.kind === "prompt" && isRunning}
                    onClick={() => onAction(act)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {panel.html ? (
        <iframe
          ref={iframeRef}
          className="plugin-panel-iframe"
          title={title}
          sandbox="allow-scripts"
          srcDoc={srcDoc}
          onLoad={() => {
            syncThemeToIframe();
            syncDataToIframe();
          }}
        />
      ) : panel.markdown ? (
        <div className="plugin-panel-markdown">
          <Markdown
            content={panel.markdown}
            copyLabel={messages.common.copy}
            copiedLabel={messages.common.copied}
          />
        </div>
      ) : null}
    </div>
  );
}
