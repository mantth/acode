import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CheckIcon, ChevronDownIcon } from "./Icons";

export interface FlatSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface FlatSelectProps {
  value: string;
  options: readonly FlatSelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  size?: "sm" | "md" | "lg";
  className?: string;
  menuClassName?: string;
  title?: string;
  ariaLabel?: string;
  disabled?: boolean;
  placement?: "auto" | "top" | "bottom";
}

interface MenuCoords {
  top: number;
  left: number;
  minWidth: number;
  maxHeight: number;
  openUpward: boolean;
}

const VIEWPORT_MARGIN = 8;
const MENU_GAP = 4;
const MAX_MENU_HEIGHT = 260;

export function FlatSelect({
  value,
  options,
  onChange,
  placeholder = "",
  size = "md",
  className = "",
  menuClassName = "",
  title,
  ariaLabel,
  disabled = false,
  placement = "auto",
}: FlatSelectProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();

  const selectedIndex = useMemo(
    () => options.findIndex((opt) => opt.value === value),
    [options, value],
  );
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const displayLabel = selectedOption?.label ?? (value || placeholder);

  const findNextEnabledIndex = useCallback(
    (start: number, delta: 1 | -1): number => {
      if (options.length === 0) return -1;
      for (let step = 0; step < options.length; step++) {
        const idx = (start + delta * step + options.length) % options.length;
        if (!options[idx]?.disabled) return idx;
      }
      return -1;
    },
    [options],
  );

  const computeCoords = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN - MENU_GAP;
    const spaceAbove = rect.top - VIEWPORT_MARGIN - MENU_GAP;
    const estimatedHeight = Math.min(MAX_MENU_HEIGHT, Math.max(36, options.length * 30 + 10));

    let openUpward = false;
    if (placement === "top") {
      openUpward = spaceAbove >= Math.min(estimatedHeight, 120) || spaceAbove > spaceBelow;
    } else if (placement === "bottom") {
      openUpward = false;
    } else {
      openUpward = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
    }

    const availableSpace = Math.max(80, openUpward ? spaceAbove : spaceBelow);
    const maxHeight = Math.min(MAX_MENU_HEIGHT, availableSpace);
    const minWidth = Math.max(rect.width, 88);
    const menuWidth = menuRef.current?.offsetWidth ?? minWidth;
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - menuWidth - VIEWPORT_MARGIN);
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, maxLeft));

    const top = openUpward
      ? Math.max(VIEWPORT_MARGIN, rect.top - MENU_GAP)
      : Math.min(window.innerHeight - VIEWPORT_MARGIN, rect.bottom + MENU_GAP);

    setCoords({
      top,
      left,
      minWidth,
      maxHeight,
      openUpward,
    });
  }, [options.length, placement]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const openMenu = useCallback(() => {
    if (disabled || options.length === 0) return;
    const initialIdx =
      selectedIndex >= 0 && !options[selectedIndex]?.disabled
        ? selectedIndex
        : findNextEnabledIndex(0, 1);
    setHighlightedIndex(initialIdx);
    setOpen(true);
  }, [disabled, findNextEnabledIndex, options, selectedIndex]);

  useLayoutEffect(() => {
    if (!open) return;
    computeCoords();
    const raf = window.requestAnimationFrame(() => {
      computeCoords();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, computeCoords]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      closeMenu(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };

    const handleViewportChange = (event: Event) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      computeCoords();
    };

    document.addEventListener("mousedown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [open, closeMenu, computeCoords]);

  useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    const activeEl = menuRef.current?.querySelector<HTMLElement>(
      `[data-option-index="${highlightedIndex}"]`,
    );
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [open, highlightedIndex]);

  const handleSelectOption = (opt: FlatSelectOption) => {
    if (opt.disabled) return;
    if (opt.value !== value) {
      onChange(opt.value);
    }
    closeMenu(true);
  };

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (!open) {
      if (
        event.key === "ArrowDown" ||
        event.key === "ArrowUp" ||
        event.key === "Enter" ||
        event.key === " "
      ) {
        event.preventDefault();
        openMenu();
      }
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHighlightedIndex((prev) => findNextEnabledIndex(prev < 0 ? 0 : prev + 1, 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlightedIndex((prev) =>
        findNextEnabledIndex(prev < 0 ? options.length - 1 : prev - 1, -1),
      );
    } else if (event.key === "Home") {
      event.preventDefault();
      setHighlightedIndex(findNextEnabledIndex(0, 1));
    } else if (event.key === "End") {
      event.preventDefault();
      setHighlightedIndex(findNextEnabledIndex(options.length - 1, -1));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const target = options[highlightedIndex];
      if (target) handleSelectOption(target);
    } else if (event.key === "Tab") {
      closeMenu(false);
    }
  };

  const triggerClasses = [
    "flat-select-trigger",
    `flat-select-${size}`,
    open ? "open" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        title={title ?? displayLabel}
        disabled={disabled}
        className={triggerClasses}
        onClick={() => {
          if (open) closeMenu(false);
          else openMenu();
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className={`flat-select-value${!selectedOption && placeholder ? " placeholder" : ""}`}>
          {displayLabel}
        </span>
        <ChevronDownIcon size={size === "sm" ? 11 : 12} className="flat-select-chevron" />
      </button>

      {open &&
        coords &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            className={[
              "flat-select-menu",
              `flat-select-menu-${size}`,
              coords.openUpward ? "open-upward" : "",
              menuClassName,
            ]
              .filter(Boolean)
              .join(" ")}
            style={{
              top: `${coords.top}px`,
              left: `${coords.left}px`,
              minWidth: `${coords.minWidth}px`,
              maxHeight: `${coords.maxHeight}px`,
            }}
          >
            {options.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isHighlighted = idx === highlightedIndex;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={opt.disabled}
                  data-option-index={idx}
                  className={[
                    "flat-select-option",
                    isSelected ? "selected" : "",
                    isHighlighted ? "highlighted" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  onMouseEnter={() => {
                    if (!opt.disabled) setHighlightedIndex(idx);
                  }}
                  onMouseDown={(e) => {
                    // Prevent blur/focus flicker before click commits selection.
                    e.preventDefault();
                  }}
                  onClick={() => handleSelectOption(opt)}
                >
                  <span className="flat-select-option-label">{opt.label}</span>
                  {isSelected && <CheckIcon size={12} className="flat-select-check" />}
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}
