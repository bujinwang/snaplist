/** RN Web 0.19 activates Enter on radio Pressables but not Space/arrows. */
export interface RadioKeyboardEvent {
  key: string;
  repeat: boolean;
  currentTarget: HTMLElement;
  preventDefault(): void;
  stopPropagation(): void;
}

/** Only used on web; native Pressable and accessibility actions are unchanged. */
export function radioKeyboard(
  event: RadioKeyboardEvent,
  disabled: boolean,
  select: () => void,
): void {
  if (disabled) return;
  if (event.key === " " || event.key === "Spacebar") {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) select();
    return;
  }
  const direction = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
    : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
  if (!direction) return; // RN Web already handles Enter.
  const group = event.currentTarget.closest('[role="radiogroup"]');
  if (!group) return;
  const choices = Array.from(group.querySelectorAll<HTMLElement>('[role="radio"]'))
    .filter(choice => choice.getAttribute("aria-disabled") !== "true");
  const index = choices.indexOf(event.currentTarget);
  if (index < 0 || !choices.length) return;
  event.preventDefault();
  event.stopPropagation();
  const next = choices[(index + direction + choices.length) % choices.length];
  next?.focus();
  next?.click();
}
