import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface ThemeSnapshot {
  theme: "light" | "dark";
  themeCss: string;
}

const THEME_CSS_VARS = [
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
] as const;

export function readThemeSnapshot(): ThemeSnapshot {
  const styles = getComputedStyle(document.documentElement);
  const entries = THEME_CSS_VARS.map((name) => {
    const val = styles.getPropertyValue(name).trim();
    return val ? `${name}: ${val};` : "";
  }).filter(Boolean);
  const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  return {
    theme,
    themeCss: `:root { color-scheme: ${theme}; ${entries.join(" ")} }`,
  };
}

const WIDGET_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob: https:; font-src data: https:; connect-src 'none'; form-action 'none'; base-uri 'none';";

const MIN_INLINE_HEIGHT = 80;
const MAX_INLINE_HEIGHT = 760;

export function buildWidgetSrcDoc(
  frameId: string,
  bodyHtml: string,
  theme: "light" | "dark",
  themeCss: string,
  autoResize: boolean,
): string {
  const safeFrameId = JSON.stringify(frameId);
  const safeTheme = JSON.stringify(theme);
  const isFullDocument = /<html[\s>]/i.test(bodyHtml);

  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}" />`;
  const themeStyle = `<style id="acode-theme-vars">${themeCss}</style>`;
  const baseStyle = isFullDocument
    ? `<style>html, body { color: var(--text-primary); font-family: var(--font-sans, "Segoe UI Variable Text", "Segoe UI", "Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", sans-serif); }</style>`
    : `
<style>
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--text-primary);
  font-family: var(--font-sans, "Segoe UI Variable Text", "Segoe UI", "Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", sans-serif);
  font-size: 13.5px;
  line-height: 1.55;
}
body {
  padding: 14px 16px;
}
button, input, select, textarea {
  font: inherit;
  color: inherit;
}
</style>`;

  const bridgeScript = `
<script>
(function () {
  var frameId = ${safeFrameId};
  var currentTheme = ${safeTheme};
  var autoResize = ${autoResize ? "true" : "false"};
  var pending = Object.create(null);
  var seq = 0;
  var themeListeners = [];
  var lastReportedHeight = 0;
  var resizeRaf = 0;

  function reportHeight() {
    if (!autoResize) return;
    if (resizeRaf) return;
    resizeRaf = window.requestAnimationFrame(function () {
      resizeRaf = 0;
      var body = document.body;
      var root = document.documentElement;
      if (!body || !root) return;
      var h = Math.ceil(Math.max(body.scrollHeight, body.offsetHeight, root.scrollHeight));
      if (h > 0 && Math.abs(h - lastReportedHeight) >= 2) {
        lastReportedHeight = h;
        window.parent.postMessage({ type: "acode:ui-resize", frameId: frameId, height: h }, "*");
      }
    });
  }

  window.addEventListener("message", function (ev) {
    var d = ev && ev.data;
    if (!d || typeof d !== "object") return;
    if (d.type === "acode:ui-theme" && typeof d.themeCss === "string") {
      var styleEl = document.getElementById("acode-theme-vars");
      if (styleEl) styleEl.textContent = d.themeCss;
      if (d.theme === "dark" || d.theme === "light") {
        currentTheme = d.theme;
        document.documentElement.dataset.theme = d.theme;
        for (var i = 0; i < themeListeners.length; i++) {
          try { themeListeners[i](currentTheme); } catch (_) {}
        }
      }
      return;
    }
    if (d.type === "acode:ui-submit-result" && d.requestId && pending[d.requestId]) {
      var entry = pending[d.requestId];
      delete pending[d.requestId];
      if (d.ok) entry.resolve(d.data);
      else entry.reject(new Error(d.error || "Interactive UI submission failed"));
    }
  });

  window.acodeUI = {
    sendPrompt: function (text) {
      window.parent.postMessage({ type: "acode:ui-prompt", frameId: frameId, text: String(text || "") }, "*");
    },
    runCommand: function (command) {
      window.parent.postMessage({ type: "acode:ui-command", frameId: frameId, command: String(command || "") }, "*");
    },
    submit: function (data, text) {
      var requestId = "ui_req_" + (++seq) + "_" + Date.now();
      return new Promise(function (resolve, reject) {
        pending[requestId] = { resolve: resolve, reject: reject };
        window.parent.postMessage({
          type: "acode:ui-submit",
          frameId: frameId,
          requestId: requestId,
          data: data,
          text: typeof text === "string" ? text : undefined
        }, "*");
      });
    },
    cancel: function () {
      window.parent.postMessage({ type: "acode:ui-cancel", frameId: frameId }, "*");
    },
    getTheme: function () {
      return currentTheme;
    },
    onThemeChange: function (listener) {
      if (typeof listener !== "function") return function () {};
      themeListeners.push(listener);
      return function () {
        var idx = themeListeners.indexOf(listener);
        if (idx >= 0) themeListeners.splice(idx, 1);
      };
    },
    resize: reportHeight
  };

  if (autoResize) {
    function startObserving() {
      reportHeight();
      if (typeof ResizeObserver === "function" && document.body) {
        try {
          var ro = new ResizeObserver(reportHeight);
          ro.observe(document.body);
        } catch (_) {}
      }
      if (typeof MutationObserver === "function" && document.body) {
        try {
          var mo = new MutationObserver(reportHeight);
          mo.observe(document.body, { childList: true, subtree: true, attributes: true });
        } catch (_) {}
      }
    }
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", startObserving, { once: true });
    } else {
      startObserving();
    }
    window.addEventListener("load", reportHeight);
  }
})();
</script>`;

  const headInject = `${cspMeta}${themeStyle}${baseStyle}${bridgeScript}`;

  if (isFullDocument) {
    if (/<head[\s>]/i.test(bodyHtml)) {
      return bodyHtml.replace(/<head([^>]*)>/i, `<head$1>${headInject}`);
    }
    return `${headInject}${bodyHtml}`;
  }

  return `<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8" />${headInject}</head><body>${bodyHtml}</body></html>`;
}

export interface InteractiveFrameProps {
  frameId: string;
  title: string;
  html: string;
  /** When true, dynamically resizes height to match iframe content (used for inline chat cards). */
  autoResize?: boolean;
  /** Initial height in pixels before the first ResizeObserver measurement arrives. */
  initialHeight?: number;
  className?: string;
  isRunning?: boolean;
  onSendText?: (text: string) => void;
  onSubmit?: (payload: { data?: unknown; text?: string }) => Promise<void> | void;
  onCancel?: () => void;
}

export function InteractiveFrame({
  frameId,
  title,
  html,
  autoResize = true,
  initialHeight,
  className,
  isRunning = false,
  onSendText,
  onSubmit,
  onCancel,
}: InteractiveFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const clampedInitial = initialHeight
    ? Math.max(MIN_INLINE_HEIGHT, Math.min(initialHeight, MAX_INLINE_HEIGHT))
    : 220;
  const [measuredHeight, setMeasuredHeight] = useState<number>(clampedInitial);

  const srcDoc = useMemo(() => {
    const { theme, themeCss } = readThemeSnapshot();
    return buildWidgetSrcDoc(frameId, html, theme, themeCss, autoResize);
  }, [frameId, html, autoResize]);

  const syncThemeToIframe = useCallback(() => {
    const iframeWin = iframeRef.current?.contentWindow;
    if (!iframeWin) return;
    const { theme, themeCss } = readThemeSnapshot();
    iframeWin.postMessage({ type: "acode:ui-theme", theme, themeCss }, "*");
  }, []);

  useEffect(() => {
    const observer = new MutationObserver(() => {
      syncThemeToIframe();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    syncThemeToIframe();
    return () => observer.disconnect();
  }, [syncThemeToIframe]);

  useEffect(() => {
    const handleMessage = (ev: MessageEvent) => {
      const iframeWin = iframeRef.current?.contentWindow;
      if (!iframeWin || ev.source !== iframeWin) return;
      const data = ev.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || data.frameId !== frameId) return;

      if (data.type === "acode:ui-resize" && typeof data.height === "number" && autoResize) {
        const next = Math.max(
          MIN_INLINE_HEIGHT,
          Math.min(Math.ceil(data.height), MAX_INLINE_HEIGHT),
        );
        setMeasuredHeight(next);
        return;
      }

      if (data.type === "acode:ui-prompt" && typeof data.text === "string") {
        const text = data.text.trim();
        if (text && !isRunning) {
          onSendText?.(text);
        }
        return;
      }

      if (data.type === "acode:ui-command" && typeof data.command === "string") {
        const cmd = data.command.trim();
        if (cmd.startsWith("/")) {
          onSendText?.(cmd);
        }
        return;
      }

      if (data.type === "acode:ui-cancel") {
        onCancel?.();
        return;
      }

      if (data.type === "acode:ui-submit" && typeof data.requestId === "string") {
        const requestId = data.requestId;
        const text = typeof data.text === "string" ? data.text : undefined;
        if (!onSubmit) {
          iframeWin.postMessage(
            {
              type: "acode:ui-submit-result",
              requestId,
              ok: false,
              error: "This widget is no longer awaiting a submission.",
            },
            "*",
          );
          return;
        }
        void Promise.resolve(onSubmit({ data: data.data, text }))
          .then(() => {
            iframeWin.postMessage(
              { type: "acode:ui-submit-result", requestId, ok: true, data: { submitted: true } },
              "*",
            );
          })
          .catch((err) => {
            iframeWin.postMessage(
              {
                type: "acode:ui-submit-result",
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
  }, [frameId, autoResize, isRunning, onSendText, onSubmit, onCancel]);

  return (
    <iframe
      ref={iframeRef}
      className={className ?? "interactive-ui-iframe"}
      style={autoResize ? { height: `${measuredHeight}px` } : undefined}
      title={title}
      sandbox="allow-scripts"
      srcDoc={srcDoc}
      onLoad={syncThemeToIframe}
    />
  );
}
